// Uploads the starter library's photos (library/photos/<recipe id>/*.jpg) as attachments that belong
// to no user, through the API's own confirm, which checks each file and removes its metadata, and
// links them to their recipe, the cover first. A photo's attachment id comes from its path and its
// bytes, so a second run uploads and links nothing, and a changed photo uploads as a new file that
// replaces the old one on its recipe. A file a killed run left confirming is confirmed again. The
// library names no step for a photo, except a file named <n>.jpg: it goes on step n of the recipe's
// current version through a new published version (the old one never changes), unless that version
// already holds exactly those photos or a draft waits for the recipe (then the photos wait too).
// A library file whose photo left the folder, or whose recipe's whole folder went, leaves its recipe
// the same way: off its step through a new version, and off the recipe's photos; its file stays while
// a published version's step names it. Only a recipe with no author is the library's: a recipe a
// cook or the owner wrote is never touched, nor a cook's file.
// LIBRARY_PHOTOS names another folder of photos (tests).
//
// `pnpm seed:photos` runs it after the migrations: wrangler.jsonc's vars for CLOUDFLARE_ENV (none is
// the local stack), and SUPABASE_SECRET_KEY, SUPABASE_S3_ACCESS_KEY_ID and SUPABASE_S3_SECRET_ACCESS_KEY
// from the environment. esbuild bundles it first, as the Worker's TypeScript is more than Node strips.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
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

type Step = { attachment_ids?: string[] };
type Body = { steps: Step[] };
const stepNumber = (file: string) => (/^\d+\.jpg$/.test(file) ? parseInt(file, 10) : undefined);

// The library's files among these ids: the files that belong to no user.
async function libraryFiles(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  return new Set((await rows<{ id: string }>(`/attachments?select=id&user_id=is.null&id=in.(${ids.join(",")})`)).map(({ id }) => id));
}

// Publishes the current body with each step's library photo set from the map, as /admin publishes a
// draft; a step's other photos stay. Returns the version the recipe is at.
async function photographSteps(recipe: string, current: number, body: Body, library: Set<string>, photographs: Map<number, string>): Promise<number> {
  const photosOf = (step: Step, i: number) => [
    ...(step.attachment_ids ?? []).filter((id) => !library.has(id.toLowerCase())),
    ...(photographs.has(i + 1) ? [photographs.get(i + 1)!] : []),
  ];
  const unchanged = body.steps.every((step, i) => (step.attachment_ids ?? []).join() === photosOf(step, i).join());
  if (unchanged) return current;
  const [newest] = await rows<{ version: number }>(`/recipe_versions?select=version&recipe_id=eq.${recipe}&order=version.desc&limit=1`);
  const version = newest!.version + 1;
  const steps = body.steps.map(({ attachment_ids: _, ...step }, i) => {
    const ids = photosOf(body.steps[i]!, i);
    return ids.length > 0 ? { ...step, attachment_ids: ids } : step;
  });
  await rows("/recipe_versions?select=version", { method: "POST", body: JSON.stringify({ recipe_id: recipe, version, body: { ...body, steps } }) });
  const drafts = await rows<{ kind: string; id: string; version: number; sha256: string }>("/rpc/admin_drafts", { method: "POST", body: "{}" });
  const draft = drafts.find((d) => d.kind === "recipe" && d.id === recipe && d.version === version);
  if (draft === undefined) throw new Error(`${recipe}: the new version ${version} is not among the drafts.`);
  const args = { recipe_id: recipe, version, expected_sha256: draft.sha256, slug: recipe };
  await rows("/rpc/admin_publish_version", { method: "POST", body: JSON.stringify(args) });
  return version;
}

// Every file a step of a published version names, of the steps given or all: those versions never
// change, so these files stay.
async function stepPhotosOfPublished(recipe: string, steps?: Set<number>): Promise<Set<string>> {
  const versions = await rows<{ body: Body }>(`/recipe_versions?select=body&recipe_id=eq.${recipe}&status=eq.published`);
  const shown = versions.flatMap(({ body }) => body.steps.flatMap((step, i) => (steps === undefined || steps.has(i + 1) ? (step.attachment_ids ?? []) : [])));
  return new Set(shown.map((id) => id.toLowerCase()));
}

const coverFirst = (a: string, b: string) => Number(b === "cover.jpg") - Number(a === "cover.jpg") || a.localeCompare(b, "en", { numeric: true });

// No folder at all is a library without photos: every library photo leaves its recipe.
const folders = existsSync(photos) ? readdirSync(photos).sort() : [];
// The library's recipes with photos but no folder: their library files leave them below.
const unfoldered = (await rows<{ id: string; attachment_ids: string[] }>("/recipes?select=id,attachment_ids&author_id=is.null&current_version=not.is.null&order=id"))
  .filter(({ id, attachment_ids }) => attachment_ids.length > 0 && !folders.includes(id))
  .map(({ id }) => id);

for (const recipe of [...folders, ...unfoldered]) {
  const files = folders.includes(recipe) ? readdirSync(join(photos, recipe)).sort(coverFirst) : [];
  const [linked] = await rows<{ attachment_ids: string[]; current_version: number; author_id: string | null }>(
    `/recipes?select=attachment_ids,current_version,author_id&id=eq.${recipe}`,
  );
  if (linked === undefined) throw new Error(`${join(photos, recipe)}: the library has no recipe '${recipe}'.`);
  if (linked.author_id !== null) {
    console.log(`${recipe}: has an author, so its photos are theirs; left as it is`);
    continue;
  }
  const [{ body }] = (await rows<{ body: Body }>(`/recipe_versions?select=body&recipe_id=eq.${recipe}&version=eq.${linked.current_version}`)) as [{ body: Body }];
  for (const file of files) {
    const n = stepNumber(file);
    if (n !== undefined && (n < 1 || n > body.steps.length)) throw new Error(`${join(photos, recipe, file)}: the recipe has no step ${n}.`);
  }
  const ids: string[] = [];
  const photographs = new Map<number, string>();
  for (const file of files) {
    const id = await upload(recipe, file);
    ids.push(id);
    const n = stepNumber(file);
    if (n !== undefined) photographs.set(n, id);
  }

  // Publishing writes a version, which links the current version's step photos to the recipe again: first, so the cleanup below has the last word.
  // A draft waiting for the recipe would never become current under a version published above it, so the photos wait.
  const library = await libraryFiles([...new Set(body.steps.flatMap((step) => step.attachment_ids ?? []).map((id) => id.toLowerCase()))]);
  const [draft] = photographs.size === 0 && library.size === 0 ? [] : await rows<{ version: number }>(`/recipe_versions?select=version&recipe_id=eq.${recipe}&status=eq.draft&limit=1`);
  if (draft !== undefined) console.log(`${recipe}: a draft waits; step photos left for the next run`);
  else if (photographs.size > 0 || library.size > 0) {
    const version = await photographSteps(recipe, linked.current_version, body, library, photographs);
    if (version !== linked.current_version) console.log(`${recipe}: steps ${[...photographs.keys()].sort((a, b) => a - b).join(",")} photographed, version ${version}`);
  }

  // The library's files linked now that no photo of this run names: a changed photo's old file, unless a published version still shows it at a step that
  // still has a photo, and a photo whose file left the folder. While a draft waits, every file a published version shows stays.
  const [{ attachment_ids: held }] = (await rows<{ attachment_ids: string[] }>(`/recipes?select=attachment_ids&id=eq.${recipe}`)) as [{ attachment_ids: string[] }];
  const others = held.filter((id) => !ids.includes(id));
  const found = others.length === 0 ? [] : await rows<{ id: string; user_id: string | null }>(`/attachments?select=id,user_id&id=in.(${others.join(",")})`);
  const shown = found.length === 0 ? new Set<string>() : await stepPhotosOfPublished(recipe, draft === undefined ? new Set(photographs.keys()) : undefined);
  const gone = found.filter((file) => file.user_id === null && !shown.has(file.id));
  const kept = found.filter((file) => !gone.includes(file)).map((file) => file.id);
  const added = ids.filter((id) => !held.includes(id));
  if (added.length > 0 || others.length > kept.length) {
    await rows(`/recipes?id=eq.${recipe}&select=id`, { method: "PATCH", body: JSON.stringify({ attachment_ids: [...ids, ...kept] }) });
  }
  // A file off the recipe that any published version's step or another recipe still names stays; the hourly cron removes the others'
  // stored files once no attachment names them.
  const everShown = gone.length === 0 ? new Set<string>() : await stepPhotosOfPublished(recipe);
  const elsewhere =
    gone.length === 0 ? [] : (await rows<{ attachment_ids: string[] }>(`/recipes?select=attachment_ids&attachment_ids=ov.{${gone.map(({ id }) => id).join(",")}}`)).flatMap((r) => r.attachment_ids);
  for (const { id } of gone) if (!everShown.has(id) && !elsewhere.includes(id)) await rows(`/attachments?id=eq.${id}&user_id=is.null&select=id`, { method: "DELETE" });
  console.log(`${recipe}: ${ids.length} photos, ${added.length} newly linked, ${gone.length} gone`);
}
