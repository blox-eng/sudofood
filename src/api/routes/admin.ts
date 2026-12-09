// The owner's moderation: who the owner is (Cloudflare Access), and the hide, show and delete behind /admin.
// The Worker checks Access's token itself, so /admin stays shut even when no Access rule covers it.
import { createRemoteJWKSet, jwtVerify } from "jose";
import { asciiLower, readAccessConfig } from "../../config.ts";
import { forgetPhoto } from "../../photos/cache.ts";
import { privileged, privilegedStorage } from "../../store/privileged.ts";
import { ApiError, unavailable } from "../errors.ts";

// One cached key set per team, for the isolate's life; jose refetches on an unknown key id.
const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

// A token Access signed for this application, for the owner's email. Any failure is a refusal.
export async function isOwner(env: Env, request: Request): Promise<boolean> {
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) return false;
  try {
    const config = readAccessConfig(env);
    let keys = keySets.get(config.certsUrl);
    if (!keys) {
      keys = createRemoteJWKSet(new URL(config.certsUrl));
      keySets.set(config.certsUrl, keys);
    }
    const { payload } = await jwtVerify(token, keys, {
      issuer: config.issuer,
      audience: config.audience,
      algorithms: ["RS256"],
      requiredClaims: ["exp"],
    });
    return typeof payload.email === "string" && asciiLower(payload.email) === config.ownerEmail;
  } catch (err) {
    console.error("admin: refused an Access token", err instanceof Error ? err.message : err);
    return false;
  }
}

type QueuedLog = {
  id: string;
  handle: string;
  recipe_id: string;
  rating: number;
  notes: string;
  changes: string;
  hidden: boolean;
  created_at: string;
  report_count: number;
  reasons: string[];
};

// The most reported and the newest logs; the rest wait until those are dealt with.
const queueRows = 200;

async function rpc(env: Env, name: string, body: unknown): Promise<Response> {
  try {
    const res = await privileged(env, `/rpc/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      console.error(`admin: ${name} answered`, res.status, await res.text());
      throw unavailable();
    }
    return res;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.error(`admin: ${name} got no answer`, err);
    throw unavailable();
  }
}

export async function moderationQueue(env: Env): Promise<QueuedLog[]> {
  return (await (await rpc(env, "moderation_queue", { max_rows: queueRows })).json()) as QueuedLog[];
}

// Whether the log was there. Hidden logs leave every public list; the owner still sees them and can
// show them again. Only `hidden` changes, so no limit or write-ledger trigger runs.
export async function setHidden(env: Env, id: string, hidden: boolean): Promise<boolean> {
  let res: Response;
  try {
    res = await privileged(env, `/cook_logs?id=eq.${id}&deleted_at=is.null&select=photo_key`, {
      method: "PATCH",
      headers: { "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify({ hidden }),
    });
  } catch (err) {
    console.error("admin: hide or show got no answer", err);
    throw unavailable();
  }
  if (!res.ok) {
    console.error("admin: hide or show answered", res.status, await res.text());
    throw unavailable();
  }
  const rows = (await res.json()) as { photo_key: string | null }[];
  // A cached copy goes either way: hidden, it must not be served; shown, the next view stores it again.
  if (rows[0]?.photo_key) await forgetPhoto(env, rows[0].photo_key);
  return rows.length > 0;
}

async function removePhoto(env: Env, key: string): Promise<boolean> {
  try {
    const res = await privilegedStorage(env, `/object/photos/${key}`, { method: "DELETE" });
    await res.body?.cancel();
    if (res.ok || res.status === 404) {
      await forgetPhoto(env, key);
      return true;
    }
    console.error("admin: storage answered", res.status, "for", key);
  } catch (err) {
    console.error("admin: storage did not answer for", key, err);
  }
  return false;
}

// The photo goes first, so a failure keeps the log and the owner can try again; "photo kept" says so.
export async function deleteLog(env: Env, id: string): Promise<"deleted" | "gone" | "photo kept"> {
  let rows: { photo_key: string | null }[];
  try {
    const res = await privileged(env, `/cook_logs?id=eq.${id}&select=photo_key`);
    if (!res.ok) throw new Error(`the database answered ${res.status}: ${await res.text()}`);
    rows = (await res.json()) as { photo_key: string | null }[];
  } catch (err) {
    console.error("admin: could not read the log to delete", err);
    throw unavailable();
  }
  if (rows.length === 0) return "gone";
  const key = rows[0]!.photo_key;
  if (key !== null && !(await removePhoto(env, key))) return "photo kept";

  const deleted = (await (await rpc(env, "delete_log", { log: id })).json()) as { photo_key: string | null }[];
  if (deleted.length === 0) return "gone";
  // A photo added between the read and the delete.
  const late = deleted[0]!.photo_key;
  if (late !== null && late !== key) await removePhoto(env, late);
  return "deleted";
}
