// Who the owner is, as Cloudflare Access vouches for them on /admin. The Worker checks Access's token
// itself, so /admin stays shut even when no Access rule covers it.
import { createRemoteJWKSet, jwtVerify } from "jose";
import { asciiLower, readAccessConfig } from "../../config.ts";
import { writeRefusal } from "../../limits.ts";
import { type Ingredient, problems, swapGradeProblems, type Version, versionSchema } from "../../domain/version.ts";
import { privileged } from "../../store/privileged.ts";
import { ApiError, clip, unavailable } from "../errors.ts";
import { draftTechniqueSchema, readRows } from "./catalog.ts";
import { draftTargetProblems, freeSlug, slugFromTitle } from "./recipes.ts";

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

// --- what the owner reviews and does on /admin, through the service key ---

export type Draft = {
  kind: "recipe" | "technique" | "equipment";
  id: string;
  version: number | null;
  content: Record<string, unknown>;
  sha256: string;
  created_at: string;
};

export type Report = {
  id: string;
  cook_id: string | null;
  reason: string;
  created_at: string;
  cooks: { handle: string; status: string; hidden: boolean; title: string } | null;
};

// The draft's title, or a technique's or a piece of equipment's name.
export const draftTitle = (draft: Draft) =>
  String((draft.content.body as { title?: string } | undefined)?.title ?? draft.content.title ?? draft.content.name ?? "");

// A slug the owner starts from: the draft's title or name in lowercase words.
export const suggestedSlug = (draft: Draft) =>
  draft.id.startsWith("draft-") ? slugFromTitle(draftTitle(draft)) : draft.id;

async function checked(res: Response, what: string): Promise<Response> {
  if (!res.ok) {
    console.error(`admin: the database answered ${what}`, res.status, await res.text());
    throw unavailable();
  }
  return res;
}

const rows = async <Row>(res: Response, what: string) => (await (await checked(res, what)).json()) as Row[];

// Every draft waiting, with the content a publish checks and its SHA-256, oldest first.
export async function drafts(env: Env): Promise<Draft[]> {
  return rows(await privileged(env, "/rpc/admin_drafts", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), "the drafts");
}

// The newest reports, a deleted cook's too (cook_id and cooks are null then).
export async function reports(env: Env): Promise<Report[]> {
  const select = "id,cook_id,reason,created_at,cooks(handle,status,hidden,title:body->>title)";
  return rows(await privileged(env, `/reports?select=${select}&order=created_at.desc&limit=200`), "the reports");
}

type Named = { kind: Draft["kind"]; id: string; version: number; sha256: string };

// What the API checks of a draft, checked again here: an author may write one straight through
// PostgREST, which checks only what the database reads.
async function unpublishable(env: Env, shown: Draft): Promise<string | undefined> {
  if (shown.kind === "equipment") return undefined;
  const invalid = (found: string[]) => (found.length > 0 ? `The draft is not valid: ${found.slice(0, 5).map(clip).join("; ")}.` : undefined);
  if (shown.kind === "technique") return invalid(problems(draftTechniqueSchema, shown.content));
  const { body } = shown.content as { body: unknown };
  const found = invalid(problems(versionSchema, body));
  if (found !== undefined) return found;
  const read = (path: string) => privileged(env, path);
  const unsafe = await draftTargetProblems(read, body as Version);
  if (unsafe.length > 0) return `The draft is not safe: ${unsafe.join(" ")}`;
  // A cook may write a draft's body past the Worker's checks, straight to the database: check again here.
  return invalid([...swapGradeProblems(body as Version, await readRows<Ingredient>(read, "/ingredients?select=id,name,tags,grade_scale")), ...(await unknownLinks(read, body as Version))]);
}

// Each pointer to link_ids that names a row public.links does not hold.
async function unknownLinks(read: (path: string) => Promise<Response>, body: Version): Promise<string[]> {
  const held = body.ingredients.flatMap((line, i) => [
    { at: `/ingredients/${i}/link_ids`, ids: line.link_ids ?? [] },
    ...(line.swaps ?? []).map((swap, j) => ({ at: `/ingredients/${i}/swaps/${j}/link_ids`, ids: swap.link_ids ?? [] })),
  ]);
  const ids = [...new Set(held.flatMap((one) => one.ids))];
  if (ids.length === 0) return [];
  const known = new Set((await readRows<{ id: string }>(read, `/links?select=id&id=in.(${ids.join(",")})`)).map((row) => row.id));
  return held.filter((one) => one.ids.some((id) => !known.has(id))).map((one) => `${one.at} names a link sudo.food does not have`);
}

// Why a technique or equipment draft gets no id from its name: recipes name those by id, so it takes no
// random ending. The words the database refuses its slug with (check_slug), for an owner who sent none.
function unnamed(kind: Draft["kind"], status: 404 | 409 | 422, message: string): string {
  if (status === 409 && message.startsWith("The slug ")) return `A ${kind === "equipment" ? "piece of equipment" : kind} with this id exists. Rename the draft, then publish it.`;
  if (status === 422 && message.startsWith("A slug ")) return "This name makes no id: it needs two letters a to z or digits. Rename the draft, then publish it.";
  return message;
}

// Publishes the draft whose content had the hash the owner saw, under the slug the owner chose or, with
// none, one from its title or name. Its id once published, else the reason and the status that answers it.
export async function publish(
  env: Env,
  draft: Named & { slug?: string },
): Promise<{ id: string } | { status: 404 | 409 | 422; message: string }> {
  // The content the owner saw, by its hash; a draft that changed since or is gone is the database's to answer.
  const shown = (await drafts(env)).find(
    (d) => d.kind === draft.kind && d.id === draft.id && (d.version ?? 0) === draft.version && d.sha256 === draft.sha256,
  );
  const refused = shown && (await unpublishable(env, shown));
  if (refused !== undefined) return { status: 422, message: refused };
  const fromName = async () => {
    if (shown === undefined) return draft.id;
    return shown.kind === "recipe" && shown.id.startsWith("draft-") ? freeSlug(env, draftTitle(shown)) : suggestedSlug(shown);
  };
  const slug = draft.slug ?? (await fromName());
  const [fn, args] =
    draft.kind === "recipe"
      ? ["admin_publish_version", { recipe_id: draft.id, version: draft.version, expected_sha256: draft.sha256, slug }]
      : [`admin_publish_${draft.kind}`, { id: draft.id, expected_sha256: draft.sha256, slug }];
  const res = await privileged(env, `/rpc/${fn}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) });
  if (res.ok) return { id: (await res.json()) as string };
  const { code, message } = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
  const status = ({ PT404: 404, PT409: 409, PT422: 422 } as const)[code ?? ""];
  if (status === undefined || !message) {
    console.error("admin: the database answered a publish", res.status, code, message);
    throw unavailable();
  }
  return { status, message: draft.slug === undefined && draft.kind !== "recipe" ? unnamed(draft.kind, status, message) : message };
}

const tables = { recipe: "recipe_versions", technique: "techniques", equipment: "equipment" };

// A rejected draft leaves /admin. A recipe that never had a published version is rejected with it,
// so it takes no new version; a published recipe keeps its published versions.
export async function reject(env: Env, draft: { kind: Draft["kind"]; id: string; version: number }) {
  const which = draft.kind === "recipe" ? `recipe_id=eq.${draft.id}&version=eq.${draft.version}` : `id=eq.${draft.id}`;
  const rejected = { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "rejected" }) };
  await checked(await privileged(env, `/${tables[draft.kind]}?${which}&status=eq.draft`, rejected), "a rejection");
  if (draft.kind === "recipe") await checked(await privileged(env, `/recipes?id=eq.${draft.id}&status=eq.draft`, rejected), "a rejection");
}

export const noSuchCook = "No cook has that id.";

// Each answers whether a cook had that id: a typo or a report's id changes no row.
export async function hideCook(env: Env, id: string): Promise<boolean> {
  const hidden = { method: "PATCH", headers: { "content-type": "application/json", prefer: "return=representation" }, body: JSON.stringify({ hidden: true }) };
  return (await rows(await privileged(env, `/cooks?id=eq.${id}&select=id`, hidden), "a hide")).length > 0;
}

export async function deleteCook(env: Env, id: string): Promise<boolean> {
  const deleted = { method: "DELETE", headers: { prefer: "return=representation" } };
  return (await rows(await privileged(env, `/cooks?id=eq.${id}&select=id`, deleted), "a delete")).length > 0;
}

// A report from the web form, which has no account behind it: the shared daily pool counts it.
export async function fileReport(env: Env, cookId: string, reason: string): Promise<ApiError | undefined> {
  const res = await privileged(env, "/reports", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cook_id: cookId, reason }) });
  if (res.ok) return undefined;
  const refused = await writeRefusal(res);
  if (refused) return refused;
  const { code, message } = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
  if (code === "PT404") return new ApiError(404, "not-found", "No public cook here to report.");
  console.error("admin: the database answered a report", res.status, code, message);
  throw unavailable();
}
