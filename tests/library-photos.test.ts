// scripts/seed-library-photos.ts, as the deploy runs it after the migrations: twice, so a second
// deploy adds no file and no link.
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { seedEnv, seedLibraryPhotos } from "./auth-setup.ts";
import { jpeg, progressiveJpeg } from "./fixtures/images.ts";

const photos = join("library", "photos");
const library = readdirSync(join("library", "recipes")).map((file) => file.replace(/\.json$/, ""));
const photoCount = (recipe: string) => readdirSync(join(photos, recipe)).length;

const env = seedEnv();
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
    const recipes = await rows<{ id: string; attachment_ids: string[] }>(`/recipes?select=id,attachment_ids&status=eq.published&order=id`);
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
  type Step = { attachment_ids?: string[] };
  const current = async (recipe: string) => {
    const [{ current_version }] = (await rows<{ current_version: number }>(`/recipes?select=current_version&id=eq.${recipe}`)) as [{ current_version: number }];
    const [{ body }] = (await rows<{ body: { steps: Step[] } }>(`/recipe_versions?select=body&recipe_id=eq.${recipe}&version=eq.${current_version}`)) as [{ body: { steps: Step[] } }];
    return { version: current_version, steps: body.steps };
  };
  const folderOf = (image: Uint8Array, ...numbered: string[]) => {
    const root = mkdtempSync(join(tmpdir(), "sudofood-steps-"));
    mkdirSync(join(root, "doner"));
    copyFileSync(join(photos, "doner", "cover.jpg"), join(root, "doner", "cover.jpg"));
    for (const file of numbered) writeFileSync(join(root, "doner", file), image);
    return root;
  };
  const folder = (...numbered: string[]) => folderOf(jpeg, ...numbered);
  const versionBody = async (recipe: string, version: number) =>
    (await rows<{ body: { steps: Step[] } }>(`/recipe_versions?select=body&recipe_id=eq.${recipe}&version=eq.${version}`))[0]!.body;
  const readable = async (id: string) => expect(await rows(`/attachments?select=id,status&id=eq.${id}`)).toEqual([{ id, status: "uploaded" }]);

  it("go on their steps through a new published version, once", async () => {
    // Step 1 first, so step 2 below is a change however many runs came before.
    seedLibraryPhotos({ ...env, LIBRARY_PHOTOS: folder("1.jpg") });
    const before = await current("doner");
    const two = folder("2.jpg");
    try {
      seedLibraryPhotos({ ...env, LIBRARY_PHOTOS: two });
      const after = await current("doner");
      expect(after.version).toBe(before.version + 1);
      expect(after.steps[0]!.attachment_ids ?? []).toEqual([]);
      expect(after.steps[1]!.attachment_ids).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/)]);
      expect(await linkedTo("doner")).toContain(after.steps[1]!.attachment_ids![0]);

      seedLibraryPhotos({ ...env, LIBRARY_PHOTOS: two });
      expect((await current("doner")).version).toBe(after.version);
    } finally {
      seedLibraryPhotos(env);
    }
  }, 120_000);

  it("keep a replaced photo readable on the older version that shows it", async () => {
    seedLibraryPhotos({ ...env, LIBRARY_PHOTOS: folder("1.jpg") });
    const older = await current("doner");
    const [first] = older.steps[0]!.attachment_ids!;
    try {
      seedLibraryPhotos({ ...env, LIBRARY_PHOTOS: folderOf(progressiveJpeg, "1.jpg") });
      const newer = await current("doner");
      expect(newer.version).toBe(older.version + 1);
      expect(newer.steps[0]!.attachment_ids![0]).not.toBe(first);
      expect((await versionBody("doner", older.version)).steps[0]!.attachment_ids).toEqual([first]);
      await readable(first!);
      expect(await linkedTo("doner")).toContain(first);
    } finally {
      seedLibraryPhotos(env);
    }
  }, 120_000);

  it("keep the current version's step photos when every numbered file is removed", async () => {
    seedLibraryPhotos({ ...env, LIBRARY_PHOTOS: folder("1.jpg") });
    const before = await current("doner");
    const [shown] = before.steps[0]!.attachment_ids!;
    seedLibraryPhotos(env);
    const after = await current("doner");
    expect(after.version).toBe(before.version);
    expect(after.steps[0]!.attachment_ids).toEqual([shown]);
    await readable(shown!);
    expect(await linkedTo("doner")).toContain(shown);
  }, 120_000);

  it("leave step photos for the next run while a draft waits for the recipe", async () => {
    seedLibraryPhotos({ ...env, LIBRARY_PHOTOS: folder("2.jpg") });
    const before = await current("doner");
    const [{ body }] = (await rows<{ body: unknown }>(`/recipe_versions?select=body&recipe_id=eq.doner&version=eq.${before.version}`)) as [{ body: unknown }];
    const draft = before.version + 1;
    const written = await fetch(`${env.SUPABASE_URL}/rest/v1/recipe_versions`, {
      method: "POST",
      headers: { ...service, "content-type": "application/json" },
      body: JSON.stringify({ recipe_id: "doner", version: draft, body }),
    });
    expect(written.status, await written.clone().text()).toBe(201);
    try {
      const out = execFileSync("pnpm", ["-s", "seed:photos"], { env: { ...process.env, ...env, LIBRARY_PHOTOS: folder("1.jpg") }, encoding: "utf8" });
      expect(out).toContain("doner: a draft waits; step photos left for the next run");
      expect((await current("doner")).version).toBe(before.version);
      expect(await rows(`/recipe_versions?select=version,status&recipe_id=eq.doner&version=gt.${before.version}`)).toEqual([{ version: draft, status: "draft" }]);
    } finally {
      await rows(`/recipe_versions?recipe_id=eq.doner&version=eq.${draft}&status=eq.draft&select=version`, { method: "DELETE" });
      seedLibraryPhotos(env);
    }
  }, 120_000);

  it("fail the run for a step the recipe does not have", () => {
    const outcome = () =>
      execFileSync("pnpm", ["-s", "seed:photos"], { env: { ...process.env, ...env, LIBRARY_PHOTOS: folder("99.jpg") }, stdio: "pipe" });
    expect(outcome).toThrow(/doner[\\/]99\.jpg: the recipe has no step 99\./);
  }, 120_000);
});
