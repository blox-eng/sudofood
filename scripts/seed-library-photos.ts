// Uploads the starter library's photos (library/photos/<recipe id>/*.jpg) as attachments that belong
// to no user, through the API's own confirm, which checks each file and removes its metadata, and
// links them to their recipe, the cover first. A photo's attachment id comes from its path, so a
// second run uploads and links nothing. The library names no step for a photo.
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

const photos = join("library", "photos");
const secrets = ["SUPABASE_SECRET_KEY", "SUPABASE_S3_ACCESS_KEY_ID", "SUPABASE_S3_SECRET_ACCESS_KEY"];

const vars = unstable_readConfig({ config: "wrangler.jsonc", env: process.env.CLOUDFLARE_ENV }).vars as Record<string, string>;
const missing = secrets.filter((name) => !process.env[name]);
if (missing.length > 0) throw new Error(`Set ${missing.join(", ")} to upload the library's photos.`);
const env = { ...vars, ...Object.fromEntries(secrets.map((name) => [name, process.env[name]])) } as unknown as Env;

// A UUID (version 5 layout) from the photo's path in the repository.
function idOf(path: string): string {
  const hex = createHash("sha256").update(path).digest("hex");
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

async function upload(path: string): Promise<string> {
  const id = idOf(path);
  let [row] = await rows<Row>(`/attachments?select=${columns}&id=eq.${id}&user_id=is.null`);
  row ??= (await rows<Row>(`/attachments?select=${columns}`, { method: "POST", body: JSON.stringify({ id, content_type: "image/jpeg" }) }))[0]!;
  if (row.status === "uploaded") return id;
  const sent = await storageFetch(env, "PUT", uploadKey(id), { headers: { "content-type": "image/jpeg" }, body: readFileSync(path) });
  if (!sent.ok) throw new Error(`${path}: Storage answered ${sent.status}: ${await sent.text()}`);
  await confirmUpload(env, row, null);
  return id;
}

const coverFirst = (a: string, b: string) => Number(b === "cover.jpg") - Number(a === "cover.jpg") || a.localeCompare(b, "en", { numeric: true });

for (const recipe of readdirSync(photos).sort()) {
  const ids: string[] = [];
  for (const file of readdirSync(join(photos, recipe)).sort(coverFirst)) ids.push(await upload(join(photos, recipe, file)));

  const [linked] = await rows<{ attachment_ids: string[] }>(`/recipes?select=attachment_ids&id=eq.${recipe}`);
  if (linked === undefined) throw new Error(`${join(photos, recipe)}: the library has no recipe '${recipe}'.`);
  const added = ids.filter((id) => !linked.attachment_ids.includes(id));
  if (added.length > 0) {
    await rows(`/recipes?id=eq.${recipe}&select=id`, { method: "PATCH", body: JSON.stringify({ attachment_ids: [...linked.attachment_ids, ...added] }) });
  }
  console.log(`${recipe}: ${ids.length} photos, ${added.length} newly linked`);
}
