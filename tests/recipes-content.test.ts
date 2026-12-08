import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { genCatalog } from "../scripts/gen-catalog.ts";
import type { Recipe } from "../src/domain/recipe.ts";

const root = join(import.meta.dirname, "..");
const published = ["calamari", "carbonara", "doner", "porchetta", "salmon"];
let out: string;
let recipes: Recipe[];

beforeAll(async () => {
  out = mkdtempSync(join(tmpdir(), "sudofood-content-"));
  genCatalog(join(root, "recipes"), join(out, "recipes.ts"));
  recipes = (await import(pathToFileURL(join(out, "recipes.ts")).href)).recipes;
});

afterAll(() => rmSync(out, { recursive: true, force: true }));

const byId = (id: string): Recipe => {
  const recipe = recipes.find((r) => r.id === id);
  if (!recipe) throw new Error(`no recipe '${id}'`);
  return recipe;
};

it("has five published recipes and the smash burger as a draft", () => {
  expect(recipes.filter((r) => r.status === "published").map((r) => r.id)).toEqual(published);
  expect(recipes.filter((r) => r.status === "draft").map((r) => r.id)).toEqual(["smash-burger"]);
});

describe.each(published)("%s", (id) => {
  it("has base servings, a main ingredient, both step groups and a failure mode", () => {
    const recipe = byId(id);
    expect(recipe.base_servings).toBeGreaterThan(0);
    expect(recipe.ingredients.map((i) => i.id)).toContain(recipe.main);
    expect(new Set(recipe.steps.map((s) => s.group))).toEqual(new Set(["preparation", "integration"]));
    expect(recipe.failure_modes.length).toBeGreaterThan(0);
  });
});

it("gives porchetta a 24–48 hour dry-salt step whose failure mode is chewy skin", () => {
  const porchetta = byId("porchetta");
  const drySalt = porchetta.steps.findIndex((s) => s.wait_hours !== undefined);
  expect(porchetta.steps[drySalt]?.wait_hours).toEqual({ min: 24, max: 48 });
  expect(porchetta.steps[drySalt]?.label).toMatch(/dry-salt/i);
  const chewy = porchetta.failure_modes.find((m) => m.symptoms.includes("skin") && m.symptoms.includes("chewy"));
  expect(chewy?.step).toBe(drySalt + 1);
});

it("splits porchetta into the loin as main, a sauce and a side", () => {
  const porchetta = byId("porchetta");
  expect(porchetta.main).toBe("pork-loin");
  expect(new Set(porchetta.ingredients.map((i) => i.part))).toEqual(new Set(["main", "sauce", "side"]));
});

it("lets carbonara be found by pasta and eggs within 40 minutes", () => {
  const carbonara = byId("carbonara");
  const tags = carbonara.ingredients.flatMap((i) => i.tags);
  expect(tags).toEqual(expect.arrayContaining(["pasta", "eggs"]));
  expect(carbonara.total_minutes).toBeLessThanOrEqual(40);
});

it("flags every figure the builder wrote as not yet verified", () => {
  for (const recipe of recipes) {
    const flags = [
      ...recipe.ingredients.flatMap((i) => [i.verify, ...i.swaps.map((s) => s.verify)]),
      ...recipe.equipment.map((e) => e.verify),
      ...recipe.steps.map((s) => s.verify),
      ...recipe.failure_modes.map((m) => m.verify),
    ];
    expect(flags.every(Boolean), recipe.id).toBe(true);
    expect(recipe.verify_fields, recipe.id).toEqual(expect.arrayContaining(["base_servings", "main", "level", "times"]));
  }
});

it("gives salmon and carbonara no cover, and every named photo exists", () => {
  expect(byId("salmon").cover).toBeUndefined();
  expect(byId("carbonara").cover).toBeUndefined();
  const photos = recipes.flatMap((r) => [r.cover, ...r.steps.map((s) => s.photo)]).filter((p) => p !== undefined);
  expect(photos.length).toBeGreaterThan(0);
  for (const photo of photos) expect(existsSync(join(root, photo)), photo).toBe(true);
});
