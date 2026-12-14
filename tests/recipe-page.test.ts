import { env } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";
import { readRecipePage } from "../src/web/recipe.ts";
// After the recipe module: the API's modules import each other in a ring that only loads from the web side first.
import { contentUrl } from "../src/api/attachment.ts";

const fixture = inject("auth");

async function service(path: string, init: RequestInit) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    ...init,
    headers: { apikey: fixture.secretKey, "content-type": "application/json", prefer: "return=representation" },
  });
  expect(res.ok, await res.clone().text()).toBe(true);
  return res;
}

function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (value && typeof value === "object") return Object.entries(value).flatMap(([key, inner]) => [key, ...keysOf(inner)]);
  return [];
}

describe("readRecipePage", () => {
  it("gives a published recipe as the page shows it", async () => {
    const page = (await readRecipePage(env, "carbonara"))!;

    expect(page).toMatchObject({ slug: "carbonara", title: expect.any(String), level: expect.stringMatching(/^(easy|medium|hard)$/) });
    expect(Number.isInteger(page.totalMinutes) && Number.isInteger(page.servings)).toBe(true);
    expect(page.ingredients.length).toBeGreaterThan(0);
    expect(page.ingredients[0]).toEqual({ name: expect.any(String), grams: expect.any(Number), estimated: expect.any(Boolean) });
    expect(page.steps[0]).toEqual({ label: expect.any(String), text: expect.any(String) });
    expect(page.rating.count).toBeGreaterThanOrEqual(0);
    expect(page.rating.average === null).toBe(page.rating.count === 0);
    expect(page.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("has no image for a recipe with no photo", async () => {
    expect((await readRecipePage(env, "carbonara"))!.image).toBeUndefined();
  });

  it("gives the cover photo's address for a recipe with one", async () => {
    const rows = (await (await service("/recipes?id=eq.calamari&select=attachment_ids", { method: "GET" })).json()) as { attachment_ids: string[] }[];
    const attachment_ids = rows[0]!.attachment_ids;
    expect(attachment_ids.length).toBeGreaterThan(0);

    expect((await readRecipePage(env, "calamari"))!.image).toBe(contentUrl(env, attachment_ids[0]!));
  });

  it("gives no image while photos are not switched on", async () => {
    expect((await readRecipePage({ ...env, SUPABASE_S3_REGION: "GO-LIVE" }, "calamari"))!.image).toBeUndefined();
  });

  it("marks a figure estimated when verify_fields holds its pointer", async () => {
    const salmon = (await readRecipePage(env, "salmon"))!;

    expect(salmon.ingredients.every((ingredient) => ingredient.estimated)).toBe(true);
    expect(salmon.estimatedTotalMinutes).toBe(true);
    expect(salmon.estimatedServings).toBe(true);
  });

  it("answers undefined for a draft, a rejected recipe and an unknown slug", async () => {
    const created = await service("/recipes", { method: "POST", body: JSON.stringify({ title: "Rejected" }) });
    const { id } = ((await created.json()) as { id: string }[])[0]!;
    try {
      await service(`/recipes?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ status: "rejected" }) });
      for (const slug of ["smash-burger", id, "no-such-recipe"]) expect(await readRecipePage(env, slug), slug).toBeUndefined();
    } finally {
      await service(`/recipes?id=eq.${id}`, { method: "DELETE" });
    }
  });

  it("gives the published current version, not a newer draft", async () => {
    const before = (await readRecipePage(env, "salmon"))!;
    const v1 = (await (await service("/recipe_versions?recipe_id=eq.salmon&version=eq.1&select=body", { method: "GET" })).json()) as { body: object }[];
    await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: "salmon", version: 2, body: { ...v1[0]!.body, title: "A draft title" } }) });
    try {
      expect({ ...(await readRecipePage(env, "salmon")), updatedAt: before.updatedAt }).toEqual(before);
      expect(before.title).not.toBe("A draft title");
    } finally {
      await service("/recipe_versions?recipe_id=eq.salmon&version=eq.2", { method: "DELETE" });
    }
  });

  it("carries no cook's notes, handle or observations, at any depth", async () => {
    for (const slug of ["carbonara", "calamari", "salmon"]) {
      const keys = keysOf(await readRecipePage(env, slug));
      for (const forbidden of ["notes", "handle", "observations"]) expect(keys, `${slug} ${forbidden}`).not.toContain(forbidden);
    }
  });
});

