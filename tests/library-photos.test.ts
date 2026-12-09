// scripts/seed-library-photos.ts, as the deploy runs it after the migrations: twice, so a second
// deploy adds no file and no link.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { seedEnv, seedLibraryPhotos } from "./auth-setup.ts";

const photos = join("library", "photos");
const library = readdirSync(join("library", "recipes")).map((file) => file.replace(/\.json$/, ""));
const photoCount = (recipe: string) => readdirSync(join(photos, recipe)).length;

const env = seedEnv();
const service = { apikey: env.SUPABASE_SECRET_KEY, authorization: `Bearer ${env.SUPABASE_SECRET_KEY}` };

async function rows<T>(path: string): Promise<T[]> {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1${path}`, { headers: service });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as T[];
}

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
