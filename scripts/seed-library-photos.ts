// Uploads the starter library's photos (library/photos/<recipe id>/*.jpg) as attachments that belong
// to no user, through the API's own confirm, which checks each file and removes its metadata, and
// links them to their recipe, the cover first. A photo's attachment id comes from its path and its
// bytes, so a second run uploads and links nothing, and a changed photo uploads as a new file that
// replaces the old one on its recipe. A file a killed run left confirming is confirmed again. The
// library names no step for a photo. LIBRARY_PHOTOS names another folder of photos (tests).
//
// `pnpm seed:photos` runs it after the migrations: wrangler.jsonc's vars for CLOUDFLARE_ENV (none is
// the local stack), and SUPABASE_SECRET_KEY, SUPABASE_S3_ACCESS_KEY_ID and SUPABASE_S3_SECRET_ACCESS_KEY
// from the environment. esbuild bundles it first, as the Worker's TypeScript is more than Node strips.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { unstable_readConfig } from "wrangler";
// Before attachment.ts: catalog.ts and attachment.ts import each other, and load as in the Worker only this way.
import { confirmUpload } from "../src/api/routes/attachments.ts";
import { columns, type Row } from "../src/api/attachment.ts";
import { storageFetch, uploadKey } from "../src/storage.ts";
import { privileged } from "../src/store/privileged.ts";
import { photosReady } from "../src/config.ts";

const photos = process.env.LIBRARY_PHOTOS ?? join("library", "photos");
const secrets = ["SUPABASE_SECRET_KEY", "SUPABASE_S3_ACCESS_KEY_ID", "SUPABASE_S3_SECRET_ACCESS_KEY"];

const vars = unstable_readConfig({ config: "wrangler.jsonc", env: process.env.CLOUDFLARE_ENV }).vars as Record<string, string>;
const env = { ...vars, ...Object.fromEntries(secrets.map((name) => [name, process.env[name]])) } as unknown as Env;
// The Worker's own check: a deploy before photos are switched on warns and goes on.
if (!photosReady(env)) {
  console.log("::warning::Photos aren't switched on: the Storage S3 key or its region is not set, so the library's photos wait. See docs/runbooks/go-live.md, Switch photos on.");
  process.exit(0);
}
const missing = secrets.filter((name) => !process.env[name]);
if (missing.length > 0) throw new Error(`Set ${missing.join(", ")} to upload the library's photos.`);

// A UUID (version 5 layout) from the photo's place in the library and its bytes.
function idOf(place: string, bytes: Buffer): string {
  const hex = createHash("sha256").update(place).update("\0").update(bytes).digest("hex");
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function rows<T>(path: string, init: RequestInit = {}): Promise<T[]> {
  const res = await privileged(env, path, {
    ...init,
    headers: { "content-type": "application/json", prefer: "return=representation" },
  });
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path} answered ${res.status}: ${await res.text()}`);
  return (await res.json()) as T[];
}

async function upload(recipe: string, file: string): Promise<string> {
  const path = join(photos, recipe, file);
  const bytes = readFileSync(path);
  const id = idOf(`${recipe}/${file}`, bytes);
  let [row] = await rows<Row>(`/attachments?select=${columns}&id=eq.${id}&user_id=is.null`);
  row ??= (await rows<Row>(`/attachments?select=${columns}`, { method: "POST", body: JSON.stringify({ id, content_type: "image/jpeg", bytes: bytes.length }) }))[0]!;
  if (row.status === "uploaded") return id;
  // Only a seed confirms the library's files, and deploys run one at a time: a confirming file is a killed run's.
  if (row.status === "confirming") {
    [row] = await rows<Row>(`/attachments?id=eq.${id}&user_id=is.null&status=eq.confirming&select=${columns}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "pending" }),
    });
    if (row === undefined) throw new Error(`${path}: another run confirmed this photo meanwhile.`);
  }
  const sent = await storageFetch(env, "PUT", uploadKey(id), { headers: { "content-type": "image/jpeg" }, body: bytes });
  if (!sent.ok) throw new Error(`${path}: Storage answered ${sent.status}: ${await sent.text()}`);
  await confirmUpload(env, row, null);
  return id;
}

const coverFirst = (a: string, b: string) => Number(b === "cover.jpg") - Number(a === "cover.jpg") || a.localeCompare(b, "en", { numeric: true });

for (const recipe of readdirSync(photos).sort()) {
  const ids: string[] = [];
  for (const file of readdirSync(join(photos, recipe)).sort(coverFirst)) ids.push(await upload(recipe, file));

  const [linked] = await rows<{ attachment_ids: string[] }>(`/recipes?select=attachment_ids&id=eq.${recipe}`);
  if (linked === undefined) throw new Error(`${join(photos, recipe)}: the library has no recipe '${recipe}'.`);
  // The library's files linked now that no photo of this run names: a changed photo's old file.
  const others = linked.attachment_ids.filter((id) => !ids.includes(id));
  const replaced = others.length === 0 ? [] : await rows<{ id: string }>(`/attachments?select=id&user_id=is.null&id=in.(${others.join(",")})`);
  const kept = others.filter((id) => !replaced.some((file) => file.id === id));
  const added = ids.filter((id) => !linked.attachment_ids.includes(id));
  if (added.length > 0 || replaced.length > 0) {
    await rows(`/recipes?id=eq.${recipe}&select=id`, { method: "PATCH", body: JSON.stringify({ attachment_ids: [...ids, ...kept] }) });
  }
  // The hourly cron removes their stored files once no attachment names them.
  for (const { id } of replaced) await rows(`/attachments?id=eq.${id}&user_id=is.null&select=id`, { method: "DELETE" });
  console.log(`${recipe}: ${ids.length} photos, ${added.length} newly linked, ${replaced.length} replaced`);
}
