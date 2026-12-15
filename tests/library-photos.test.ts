// scripts/seed-library-photos.ts, as the deploy runs it after the migrations: twice, so a second
// deploy adds no file and no link.
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedEnv, seedLibraryPhotos, stack } from "./auth-setup.ts";
import { jpeg, progressiveJpeg } from "./fixtures/images.ts";

const photos = join("library", "photos");
const library = readdirSync(join("library", "recipes")).map((file) => file.replace(/\.json$/, ""));
const photoCount = (recipe: string) => readdirSync(join(photos, recipe)).length;

const local = stack();
const env = seedEnv(local);
const service = { apikey: env.SUPABASE_SECRET_KEY, authorization: `Bearer ${env.SUPABASE_SECRET_KEY}` };

async function rows<T>(path: string, init: RequestInit = {}): Promise<T[]> {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    ...init,
    headers: { ...service, "content-type": "application/json", prefer: "return=representation" },
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as T[];
}

const linkedTo = async (recipe: string) => (await rows<{ attachment_ids: string[] }>(`/recipes?select=attachment_ids&id=eq.${recipe}`))[0]!.attachment_ids;

describe("the library's photos", () => {
  beforeAll(() => {
    seedLibraryPhotos(env);
    seedLibraryPhotos(env);
  }, 120_000);

  it("link each photo once to its published recipe, and none to a recipe without photos", async () => {
    // The library's published recipes, by their ids: other test files may publish recipes of their own.
    const recipes = await rows<{ id: string; attachment_ids: string[] }>(`/recipes?select=id,attachment_ids&status=eq.published&id=in.(${[...library].join(",")})&order=id`);
    expect(recipes.map((recipe) => recipe.id)).toEqual([...library].sort());
    const withPhotos = new Set(readdirSync(photos));
    for (const { id, attachment_ids } of recipes) {
      expect(new Set(attachment_ids).size, id).toBe(attachment_ids.length);
      expect(attachment_ids.length, id).toBe(withPhotos.has(id) ? photoCount(id) : 0);
    }
  });

  it("store each photo as one uploaded file that belongs to no user", async () => {
    const files = await rows<{ status: string; content_type: string; bytes: number; storage_key: string }>(
      `/attachments?select=status,content_type,bytes,storage_key&user_id=is.null`,
    );
    const total = readdirSync(photos).reduce((sum, recipe) => sum + photoCount(recipe), 0);
    expect(files).toHaveLength(total);
    for (const file of files) {
      expect(file).toMatchObject({ status: "uploaded", content_type: "image/jpeg", storage_key: expect.stringMatching(/^files\//) });
      expect(file.bytes).toBeGreaterThan(0);
    }
  });
});

describe("a seed run after a photo changed or a seed was killed", () => {
  it("uploads a changed photo at the same path as a new file, which replaces the old one's link", async () => {
    seedLibraryPhotos(env);
    const before = await linkedTo("doner");
    expect(before).toHaveLength(1);

    const changed = mkdtempSync(join(tmpdir(), "sudofood-photos-"));
    cpSync(join(photos, "doner"), join(changed, "doner"), { recursive: true });
    writeFileSync(join(changed, "doner", "cover.jpg"), jpeg);
    try {
      seedLibraryPhotos({ ...env, LIBRARY_PHOTOS: changed });
      const after = await linkedTo("doner");
      expect(after).toHaveLength(1);
      expect(after[0]).not.toBe(before[0]);
      const [file] = await rows<{ status: string; bytes: number }>(`/attachments?select=status,bytes&id=eq.${after[0]}`);
      expect(file).toMatchObject({ status: "uploaded", bytes: expect.any(Number) });
      expect(await rows(`/attachments?select=id&id=eq.${before[0]}`)).toEqual([]);
    } finally {
      seedLibraryPhotos(env);
    }
    expect(await linkedTo("doner")).toEqual(before);
  });

  it("reclaims a photo a killed seed left confirming", async () => {
    const [cover] = await linkedTo("calamari");
    await rows(`/attachments?id=eq.${cover}&select=id`, { method: "PATCH", body: JSON.stringify({ status: "confirming" }) });
    seedLibraryPhotos(env);
    expect(await rows(`/attachments?select=status&id=eq.${cover}`)).toEqual([{ status: "uploaded" }]);
    expect(await linkedTo("calamari")).toEqual([cover]);
  });
});

describe("a library recipe's numbered photos", () => {
  // A recipe of the test's own, so the library's recipes keep the versions they have, and a second run starts as clean as the first.
  const slug = `photo-fixture-${Date.now()}`;
  const sql = (input: string) => execFileSync("psql", [local.DB_URL, "-v", "ON_ERROR_STOP=1", "-q"], { input, stdio: ["pipe", "ignore", "inherit"] });
  const send = async (table: string, row: unknown) => {
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${table}`, {
      method: "POST",
      headers: { ...service, "content-type": "application/json" },
      body: JSON.stringify(row),
    });
    expect(res.status, await res.clone().text()).toBe(201);
  };

  beforeAll(async () => {
    const [{ body }] = (await rows<{ body: { title: string } }>(`/recipe_versions?select=body&recipe_id=eq.porchetta&status=eq.published&order=version.desc&limit=1`)) as [{ body: { title: string } }];
    const title = `${body.title} ${slug}`;
    await send("recipes", { id: slug, title });
    await send("recipe_versions", { recipe_id: slug, version: 1, body: { ...body, title } });
    // Publishing runs only inside private.publish_version, which the stack's database user reaches.
    sql(`select private.publish_version('${slug}', 1,
      private.content_sha256(jsonb_build_object('title', r.title, 'attachment_ids', r.attachment_ids, 'body', v.body)), '${slug}')
      from public.recipes r join public.recipe_versions v on v.recipe_id = r.id where r.id = '${slug}' and v.version = 1;`);
  });

  afterAll(() => {
    // A published version is removed only with its triggers off. Its library files go with it, as the library's own count of files holds.
    sql(`begin; set local session_replication_role = replica;
      delete from public.attachments where user_id is null and id in (select unnest(attachment_ids) from public.recipes where id = '${slug}');
      delete from public.recipe_versions where recipe_id = '${slug}';
      delete from public.recipes where id = '${slug}'; commit;`);
  });

  type Step = { attachment_ids?: string[] };
  const current = async (recipe: string) => {
    const [{ current_version }] = (await rows<{ current_version: number }>(`/recipes?select=current_version&id=eq.${recipe}`)) as [{ current_version: number }];
    const [{ body }] = (await rows<{ body: { steps: Step[] } }>(`/recipe_versions?select=body&recipe_id=eq.${recipe}&version=eq.${current_version}`)) as [{ body: { steps: Step[] } }];
    return { version: current_version, steps: body.steps };
  };
  const folderOf = (image: Uint8Array, ...numbered: string[]) => {
    const root = mkdtempSync(join(tmpdir(), "sudofood-steps-"));
    mkdirSync(join(root, slug));
    copyFileSync(join(photos, "doner", "cover.jpg"), join(root, slug, "cover.jpg"));
    for (const file of numbered) writeFileSync(join(root, slug, file), image);
    return root;
  };
  const folder = (...numbered: string[]) => folderOf(jpeg, ...numbered);
  const versionBody = async (recipe: string, version: number) =>
    (await rows<{ body: { steps: Step[] } }>(`/recipe_versions?select=body&recipe_id=eq.${recipe}&version=eq.${version}`))[0]!.body;
  const readable = async (id: string) => expect(await rows(`/attachments?select=id,status&id=eq.${id}`)).toEqual([{ id, status: "uploaded" }]);

  it("go on their steps through a new published version, once", async () => {
    // Step 1 first, so step 2 below is a change however many runs came before.
    seedLibraryPhotos({ ...env, LIBRARY_PHOTOS: folder("1.jpg") });
    const before = await current(slug);
    const two = folder("2.jpg");
    seedLibraryPhotos({ ...env, LIBRARY_PHOTOS: two });
    const after = await current(slug);
    expect(after.version).toBe(before.version + 1);
    expect(after.steps[0]!.attachment_ids ?? []).toEqual([]);
    expect(after.steps[1]!.attachment_ids).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/)]);
    expect(await linkedTo(slug)).toContain(after.steps[1]!.attachment_ids![0]);

    seedLibraryPhotos({ ...env, LIBRARY_PHOTOS: two });
    expect((await current(slug)).version).toBe(after.version);
  }, 120_000);

  it("keep a replaced photo readable on the older version that shows it", async () => {
    seedLibraryPhotos({ ...env, LIBRARY_PHOTOS: folder("1.jpg") });
    const older = await current(slug);
    const [first] = older.steps[0]!.attachment_ids!;
    seedLibraryPhotos({ ...env, LIBRARY_PHOTOS: folderOf(progressiveJpeg, "1.jpg") });
    const newer = await current(slug);
    expect(newer.version).toBe(older.version + 1);
    expect(newer.steps[0]!.attachment_ids![0]).not.toBe(first);
    expect((await versionBody(slug, older.version)).steps[0]!.attachment_ids).toEqual([first]);
    await readable(first!);
    expect(await linkedTo(slug)).toContain(first);
  }, 120_000);

  it("keep the current version's step photos when every numbered file is removed", async () => {
    seedLibraryPhotos({ ...env, LIBRARY_PHOTOS: folder("1.jpg") });
    const before = await current(slug);
    const [shown] = before.steps[0]!.attachment_ids!;
    seedLibraryPhotos({ ...env, LIBRARY_PHOTOS: folder() });
    const after = await current(slug);
    expect(after.version).toBe(before.version);
    expect(after.steps[0]!.attachment_ids).toEqual([shown]);
    await readable(shown!);
    expect(await linkedTo(slug)).toContain(shown);
  }, 120_000);

  it("leave step photos for the next run while a draft waits for the recipe", async () => {
    seedLibraryPhotos({ ...env, LIBRARY_PHOTOS: folder("2.jpg") });
    const before = await current(slug);
    const [{ body }] = (await rows<{ body: unknown }>(`/recipe_versions?select=body&recipe_id=eq.${slug}&version=eq.${before.version}`)) as [{ body: unknown }];
    const draft = before.version + 1;
    await send("recipe_versions", { recipe_id: slug, version: draft, body });
    try {
      const out = execFileSync("pnpm", ["-s", "seed:photos"], { env: { ...process.env, ...env, LIBRARY_PHOTOS: folder("1.jpg") }, encoding: "utf8" });
      expect(out).toContain(`${slug}: a draft waits; step photos left for the next run`);
      expect((await current(slug)).version).toBe(before.version);
      expect(await rows(`/recipe_versions?select=version,status&recipe_id=eq.${slug}&version=gt.${before.version}`)).toEqual([{ version: draft, status: "draft" }]);
    } finally {
      await rows(`/recipe_versions?recipe_id=eq.${slug}&version=eq.${draft}&status=eq.draft&select=version`, { method: "DELETE" });
    }
  }, 120_000);

  it("fail the run for a step the recipe does not have", () => {
    const outcome = () =>
      execFileSync("pnpm", ["-s", "seed:photos"], { env: { ...process.env, ...env, LIBRARY_PHOTOS: folder("99.jpg") }, stdio: "pipe" });
    expect(outcome).toThrow(new RegExp(`${slug}[\\\\/]99\\.jpg: the recipe has no step 99\\.`));
  }, 120_000);
});
