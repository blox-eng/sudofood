import { join } from "node:path";
import { expect, it } from "vitest";
import { loadLibrary } from "../scripts/gen-library.ts";
import { scale } from "../src/domain/scale.ts";
import type { Version } from "../src/domain/version.ts";

const found = loadLibrary(join(import.meta.dirname, "..", "library")).recipes.find((r) => r.id === "porchetta");
if (!found) throw new Error("no porchetta in the library");
const recipe: Version = found.body;

function ingredient(serves: number, id: string) {
  const found = scale(recipe, serves).ingredients.find((item) => item.id === id);
  if (!found) throw new Error(`no ingredient '${id}'`);
  return found;
}

it("halves every exact weight, swaps included, at half the servings", () => {
  const full = scale(recipe, 8);
  const half = scale(recipe, 4);
  expect(half.serves).toBe(4);
  expect(half.ingredients.map((item) => item.grams_exact)).toEqual(full.ingredients.map((item) => item.grams_exact! / 2));
  expect(half.ingredients.flatMap((item) => item.swaps.map((swap) => swap.grams_exact))).toEqual(
    full.ingredients.flatMap((item) => item.swaps.map((swap) => swap.grams_exact! / 2)),
  );
});

it("rounds once for display: whole grams from 10 g, one decimal below", () => {
  expect(ingredient(4, "pork-belly")).toMatchObject({ grams_exact: 875, grams: 875 });
  expect(ingredient(4, "black-pepper")).toMatchObject({ grams_exact: 1.25, grams: 1.3 });
  expect(ingredient(3, "pork-belly")).toMatchObject({ grams_exact: 656.25, grams: 656 });
  expect(ingredient(4, "black-pepper").swaps).toEqual([]);
  expect(ingredient(4, "pork-belly").swaps).toEqual([{ id: "pork-back", grams_exact: 875, grams: 875 }]);
});

// The recipe cut to its main and one other ingredient, with these weights.
function withWeights(base_servings: number, main: number, other: number): Version {
  const own = recipe.ingredients.find((item) => item.id === recipe.main)!;
  const pepper = recipe.ingredients.find((item) => item.id === "black-pepper")!;
  return { ...recipe, base_servings, ingredients: [{ ...own, grams: main }, { ...pepper, grams: other }] };
}

function shown(base: number, grams: number, serves: number) {
  return scale(withWeights(base, 1750, grams), serves).ingredients[1];
}

it.each([
  [9.6, 9.6],
  [9.96, 10],
  [10, 10],
])("shows exact %s g as %s", (grams, display) => {
  expect(shown(8, grams, 8)?.grams).toBe(display);
});

it("rounds the scaled weight, not the recipe's weight", () => {
  expect(shown(8, 2.25, 4)).toMatchObject({ grams_exact: 1.125, grams: 1.1 });
});

it("rounds halves up despite floating-point error", () => {
  expect(shown(2, 0.3, 9)?.grams).toBe(1.4);
  expect(shown(1, 2.3, 25)?.grams).toBe(58);
});

it("never shows a trace amount as 0", () => {
  expect(shown(8, 0.08, 4)).toMatchObject({ grams_exact: 0.04, grams: 0.04 });
  expect(shown(8, 0.008, 1)?.grams).toBe(0.01);
  expect(scale(withWeights(8, 1000, 0.5), 8).ingredients[1]?.pct).toBe(0.05);
  expect(scale(withWeights(8, 1750, 0.08), 8).ingredients[1]?.pct).toBe(0.01);
});

it("computes pct from the recipe's weights, not the rounded scaled ones", () => {
  expect(scale(withWeights(8, 15, 2.25), 1).ingredients.map((item) => item.pct)).toEqual([100, 15]);
});

it("keeps pct the same at every serving count", () => {
  const pcts = (serves: number) => scale(recipe, serves).ingredients.map((item) => item.pct);
  expect(ingredient(8, recipe.main).pct).toBe(100);
  expect(ingredient(8, "black-pepper").pct).toBe(0.1);
  for (const serves of [1, 3, 4, 7, 100]) expect(pcts(serves)).toEqual(pcts(8));
});

it("leaves an ingredient without grams without grams", () => {
  const { grams: _, ...bread } = recipe.ingredients[0]!;
  const draft: Version = { ...recipe, ingredients: [{ ...bread, swaps: undefined }] };
  expect(scale(draft, 4).ingredients).toEqual([{ id: bread.id, grams_exact: null, grams: null, pct: null, swaps: [] }]);
});

it.each([0, -1, 101, 2.5, Number.NaN])("refuses %s servings", (serves) => {
  expect(() => scale(recipe, serves)).toThrow("Servings must be between 1 and 100.");
});
