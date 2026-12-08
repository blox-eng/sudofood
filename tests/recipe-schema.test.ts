import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { genCatalog } from "../scripts/gen-catalog.ts";
import { createCatalog } from "../src/domain/catalog.ts";
import { parseRecipe } from "../src/domain/recipe.ts";

const root = join(import.meta.dirname, "..");
const fixtures = join(root, "recipes", "fixtures");
const tempDirs: string[] = [];

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(join(fixtures, `${name}.json`), "utf8"));
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sudofood-catalog-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("names the ingredient with no grams", () => {
  expect(parseRecipe("bad-1", fixture("bad-1"))).toEqual({
    ok: false,
    errors: ["bad-1: ingredients[2].grams is required"],
  });
});

it("names a main ingredient that is not in the list", () => {
  expect(parseRecipe("bad-2", fixture("bad-2"))).toEqual({
    ok: false,
    errors: ["bad-2: main 'loin' is not an ingredient"],
  });
});

it("accepts a draft with no grams and no steps", () => {
  expect(parseRecipe("draft-1", fixture("draft-1")).ok).toBe(true);
});

it("accepts a complete published recipe", () => {
  expect(parseRecipe("good-1", fixture("good-1")).ok).toBe(true);
});

it("names a wrong level and an unknown field", () => {
  const recipe = fixture("good-1") as Record<string, any>;
  recipe.level = "tricky";
  recipe.ingredients[0].pct = 100;
  expect(parseRecipe("good-1", recipe)).toEqual({
    ok: false,
    errors: [
      "good-1: level must be one of easy, medium, hard",
      "good-1: ingredients[0] has an unknown field 'pct'",
    ],
  });
});

it("names a step that uses an unknown ingredient and a failure mode on a missing step", () => {
  const recipe = fixture("good-1") as Record<string, any>;
  recipe.steps[1].uses = ["bread", "jam"];
  recipe.failure_modes[0].step = 3;
  expect(parseRecipe("good-1", recipe)).toEqual({
    ok: false,
    errors: ["good-1: steps[1].uses 'jam' is not an ingredient", "good-1: failure_modes[0].step 3 is not a step"],
  });
});

it("refuses a recipe whose id is not its file name", () => {
  expect(parseRecipe("good-2", fixture("good-1"))).toEqual({
    ok: false,
    errors: ["good-2: id 'good-1' does not match the file name"],
  });
});

it("fails with zero recipes", () => {
  expect(() => genCatalog(tempDir(), join(tempDir(), "recipes.ts"))).toThrow(/^No recipes in /);
});

it("fails on the fixtures, naming each broken field", () => {
  expect(() => genCatalog(fixtures, join(tempDir(), "recipes.ts"))).toThrow(
    "bad-1: ingredients[2].grams is required\nbad-2: main 'loin' is not an ingredient",
  );
});

it("writes a module that the catalog reads", async () => {
  const dir = tempDir();
  for (const name of ["good-1", "draft-1"]) copyFileSync(join(fixtures, `${name}.json`), join(dir, `${name}.json`));
  const out = join(tempDir(), "recipes.ts");

  genCatalog(dir, out);

  const generated = await import(pathToFileURL(out).href);
  const catalog = createCatalog(generated.recipes);
  expect(catalog.all.map((recipe) => recipe.id)).toEqual(["draft-1", "good-1"]);
  expect(catalog.get("good-1")?.title).toBe("Buttered toast");
});

it("leaves the fixtures out of the real catalog", async () => {
  const out = join(tempDir(), "recipes.ts");

  genCatalog(join(root, "recipes"), out);

  const generated = await import(pathToFileURL(out).href);
  expect(generated.recipes.map((recipe: { id: string }) => recipe.id)).not.toContain("good-1");
});

function errorsFor(change: (recipe: Record<string, any>) => void): string[] {
  const recipe = fixture("good-1") as Record<string, any>;
  change(recipe);
  const result = parseRecipe("good-1", recipe);
  return result.ok ? [] : result.errors;
}

it("needs 'yes' among a checkpoint's answers", () => {
  expect(errorsFor((r) => (r.steps[1].checkpoint.answers = ["partly", "no"]))).toEqual([
    "good-1: steps[1].checkpoint.answers must include 'yes'",
  ]);
});

it("refuses a repeated checkpoint answer", () => {
  expect(errorsFor((r) => (r.steps[1].checkpoint.answers = ["yes", "yes"]))).toEqual([
    "good-1: steps[1].checkpoint.answers has 'yes' twice",
  ]);
});

it("needs at least one step in a published recipe", () => {
  expect(errorsFor((r) => ((r.steps = []), (r.failure_modes = [])))).toEqual(["good-1: steps must have at least 1"]);
});

it("needs a checkpoint fix", () => {
  expect(errorsFor((r) => delete r.steps[1].checkpoint.fix)).toEqual(["good-1: steps[1].checkpoint.fix is required"]);
});

it("needs a wait's min, no more than its max", () => {
  expect(errorsFor((r) => (r.steps[0].wait_hours = { max: 48 }))).toEqual(["good-1: steps[0].wait_hours.min is required"]);
  expect(errorsFor((r) => (r.steps[0].wait_hours = { min: 48, max: 24 }))).toEqual([
    "good-1: steps[0].wait_hours min must not be more than max",
  ]);
});

it("needs a failure mode's symptom, cause and fix", () => {
  expect(
    errorsFor((r) => {
      r.failure_modes[0].symptoms = [];
      delete r.failure_modes[0].cause;
      delete r.failure_modes[0].fix;
    }),
  ).toEqual([
    "good-1: failure_modes[0].symptoms must have at least 1",
    "good-1: failure_modes[0].cause is required",
    "good-1: failure_modes[0].fix is required",
  ]);
});

it("needs a step label", () => {
  expect(errorsFor((r) => delete r.steps[0].label)).toEqual(["good-1: steps[0].label is required"]);
});

it("accepts only the four estimate fields in verify_fields", () => {
  expect(errorsFor((r) => (r.verify_fields = ["title"]))).toEqual([
    "good-1: verify_fields[0] must be one of base_servings, main, level, times",
  ]);
});

it("refuses unknown fields on the recipe and on equipment", () => {
  expect(errorsFor((r) => ((r.serves = 2), (r.equipment[0].colour = "red")))).toEqual([
    "good-1: equipment[0] has an unknown field 'colour'",
    "good-1: recipe has an unknown field 'serves'",
  ]);
});

it("needs main to be an id", () => {
  expect(errorsFor((r) => (r.main = "Sourdough Bread"))).toContain("good-1: main must be lowercase words joined by '-'");
});

it("reads a missing verify flag as not yet verified", () => {
  const result = parseRecipe("good-1", fixture("good-1"));
  if (!result.ok) throw new Error(result.errors.join("\n"));
  const { ingredients, equipment, steps } = result.recipe;
  expect([ingredients[0]?.verify, equipment[0]?.verify, steps[0]?.verify]).toEqual([true, true, true]);
});

it("refuses repeated ids among ingredients, equipment and swaps", () => {
  expect(
    errorsFor((r) => {
      r.ingredients.push({ ...r.ingredients[0] });
      r.equipment.push({ ...r.equipment[0] });
      r.ingredients[1].swaps.push({ ...r.ingredients[1].swaps[0] });
    }),
  ).toEqual([
    "good-1: ingredients[2].id 'bread' is used twice",
    "good-1: ingredients[1].swaps[1].id 'olive-oil' is used twice",
    "good-1: equipment[1].id 'toaster' is used twice",
  ]);
});

it("needs active time within total time", () => {
  expect(errorsFor((r) => (r.active_minutes = 7))).toEqual(["good-1: active_minutes must not be more than total_minutes"]);
});

it("says a missing status is required", () => {
  expect(errorsFor((r) => delete r.status)).toEqual(["good-1: status is required"]);
});

it("refuses markup characters in names, labels and the title", () => {
  const recipe = fixture("good-1") as any;
  recipe.title = "Carbonara</title><script>alert(1)</script>";
  recipe.ingredients[0].name = '"><img src=x onerror=alert(1)>';
  recipe.ingredients[0].part = "<main>";
  recipe.steps[0].label = "Boil > simmer";
  expect(parseRecipe("good-1", recipe)).toEqual({
    ok: false,
    errors: [
      "good-1: title must not contain < or >",
      "good-1: ingredients[0].name must not contain < or >",
      "good-1: ingredients[0].part must not contain < or >",
      "good-1: steps[0].label must not contain < or >",
    ],
  });
});
