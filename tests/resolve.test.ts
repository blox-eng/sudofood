import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadLibrary } from "../scripts/gen-library.ts";
import { fit, type Kitchen } from "../src/domain/fit.ts";
import { resolve } from "../src/domain/resolve.ts";
import { ServingsError } from "../src/domain/scale.ts";
import { check } from "../src/domain/safety.ts";

const library = loadLibrary(join(import.meta.dirname, "..", "library"));
const catalog = { ...library, recipes: library.recipes.filter((r) => r.status === "published") };
const recipe = (id: string) => {
  const found = library.recipes.find((r) => r.id === id);
  if (!found) throw new Error(`no recipe ${id}`);
  return found.body;
};
const kitchen = (equipment_ids: string[], pantry: Kitchen["pantry"] = []): Kitchen => ({
  equipment_ids,
  pantry,
  avoided_technique_ids: [],
});
const capabilitiesOf = (id: string) => library.equipment.find((e) => e.id === id)?.capability_ids ?? [];
const needsOf = (techniqueId: string) => library.techniques.find((t) => t.id === techniqueId)?.needs ?? [];

describe("a swap never makes a cook less safe", () => {
  const everything = library.equipment.map((e) => e.id);
  const lacking = library.capabilities.map((c) => ({
    capability: c.id,
    kitchen: kitchen(everything.filter((id) => !capabilitiesOf(id).includes(c.id))),
  }));
  // The published recipes, and the draft loaded on purpose: a draft resolves the same way.
  const recipes = [...catalog.recipes, ...library.recipes.filter((r) => r.id === "smash-burger")];

  it.each(lacking)("keeps every target and core reading in a kitchen without $capability", ({ kitchen }) => {
    for (const { id, body } of recipes) {
      for (const servings of [1, body.base_servings, 7]) {
        const result = resolve(body, kitchen, servings, catalog);
        if (!result.ok) continue;
        result.cook.steps.forEach((step, n) => {
          const where = `${id} for ${servings}, step ${n + 1}`;
          expect(step.target, where).toEqual(body.steps[n]?.target);
          if (!needsOf(step.technique).includes("core-reading")) return;
          const readers = step.equipment_ids.filter((e) => capabilitiesOf(e).includes("core-reading"));
          expect(readers.filter((e) => kitchen.equipment_ids.includes(e)), where).not.toEqual([]);
        });
      }
    }
  });

  it("refuses a cook whose swap lowers a target", () => {
    const salmon = recipe("salmon");
    const result = resolve(salmon, kitchen(["oven", "cast-iron-pan"]), 2, catalog);
    if (!result.ok) throw new Error("the salmon should resolve");
    const grill = salmon.steps.findIndex((s) => s.technique === "grill");
    const lowered = structuredClone(result.cook);
    lowered.steps[grill]!.target = { core_c: 50, rest_minutes: 0 };
    expect(() => check(salmon, lowered, kitchen(["oven", "cast-iron-pan"]), catalog)).toThrow(/Step 6/);
  });

  it("refuses a cook whose swap drops the core reading", () => {
    const porchetta = recipe("porchetta");
    const result = resolve(porchetta, kitchen(everything), 8, catalog);
    if (!result.ok) throw new Error("the porchetta should resolve in a kitchen with everything");
    const roast = porchetta.steps.findIndex((s) => s.technique === "roast");
    const blind = structuredClone(result.cook);
    blind.steps[roast]!.equipment_ids = ["oven"];
    expect(() => check(porchetta, blind, kitchen(everything), catalog)).toThrow(/core-reading/);
  });

  it("refuses a cook whose core reading uses a thermometer the kitchen does not hold", () => {
    const porchetta = recipe("porchetta");
    const result = resolve(porchetta, kitchen(everything), 8, catalog);
    if (!result.ok) throw new Error("the porchetta should resolve in a kitchen with everything");
    const without = kitchen(everything.filter((id) => !capabilitiesOf(id).includes("core-reading")));
    expect(() => check(porchetta, result.cook, without, catalog)).toThrow(/core-reading/);
    expect(() => check(porchetta, result.cook, null, catalog)).not.toThrow();
  });

  it("refuses a cook whose step lost one of its ingredients", () => {
    const salmon = recipe("salmon");
    const result = resolve(salmon, kitchen(everything), 2, catalog);
    if (!result.ok) throw new Error("the salmon should resolve in a kitchen with everything");
    const n = salmon.steps.findIndex((s) => s.ingredient_ids.length > 0);
    const emptied = structuredClone(result.cook);
    emptied.steps[n]!.ingredient_ids = [];
    expect(() => check(salmon, emptied, kitchen(everything), catalog)).toThrow(new RegExp(`Step ${n + 1}`));
  });

  it("checks the servings before it refuses for the kitchen", () => {
    expect(() => resolve(recipe("porchetta"), kitchen(["oven"]), 0, catalog)).toThrow(ServingsError);
  });
});

describe("the test kitchen: an oven and a cast-iron pan, no grill, no thermometer", () => {
  const home = kitchen(["oven", "cast-iron-pan"]);

  it("refuses the porchetta for the thermometer, and offers two recipes that fit, quickest first", () => {
    const result = resolve(recipe("porchetta"), home, 8, catalog);
    expect(result).toEqual({
      ok: false,
      missing: [{ capability: "core-reading", ask: "a meat thermometer" }],
      alternatives: [
        { id: "carbonara", title: recipe("carbonara").title, total_minutes: 35 },
        { id: "salmon", title: recipe("salmon").title, total_minutes: 55 },
      ],
    });
  });

  it("puts a recipe with the same main ingredient first", () => {
    const pork = structuredClone(recipe("porchetta"));
    pork.main = recipe("doner").main;
    const result = resolve(pork, home, 8, catalog);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.alternatives.map((a) => a.id)).toEqual(["doner", "carbonara"]);
  });

  it("refuses the porchetta in an empty kitchen with what it lacks and nothing to offer", () => {
    const result = resolve(recipe("porchetta"), kitchen([]), 8, catalog);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.missing).toContainEqual({ capability: "core-reading", ask: "a meat thermometer" });
    expect(result.alternatives).toEqual([]);
  });

  it("swaps the salmon's grill for the cast-iron pan, saying why", () => {
    const result = resolve(recipe("salmon"), home, 2, catalog);
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(result.cook.swaps).toEqual([
      { step: 5, from: ["grill"], to: ["cast-iron-pan"], reason: expect.stringContaining("high-direct-heat") },
    ]);
    expect(result.cook.steps[5]?.equipment_ids).toEqual(["cast-iron-pan"]);
  });

  it("cooks the carbonara for 4 with exactly twice the weights for 2", () => {
    const grams = (servings: number) => {
      const result = resolve(recipe("carbonara"), home, servings, catalog);
      if (!result.ok) throw new Error(JSON.stringify(result));
      return result.cook.ingredients.map((i) => i.grams);
    };
    expect(grams(4)).toEqual(grams(2).map((g) => (g === undefined ? undefined : g * 2)));
    expect(grams(2)).toEqual(recipe("carbonara").ingredients.map((i) => i.grams));
  });

  it("adds the technique's grade hint when the pantry's eggs are below the recipe's grade", () => {
    const hint = library.techniques.find((t) => t.id === "emulsify")?.grade_hints.egg;
    const notes = (grade: string) => {
      const result = resolve(recipe("carbonara"), kitchen(["oven", "cast-iron-pan"], [{ ingredient_id: "egg", grade }]), 2, catalog);
      if (!result.ok) throw new Error(JSON.stringify(result));
      return result.cook.notes;
    };
    expect(notes("supermarket")).toEqual([hint]);
    expect(notes("free-range")).toEqual([]);
    expect(notes("pasture-raised")).toEqual([]);
  });

  it("refuses a recipe that uses a technique the cook avoids", () => {
    const result = resolve(recipe("carbonara"), { ...home, avoided_technique_ids: ["sear"] }, 2, catalog);
    expect(result).toMatchObject({ ok: false, missing: [{ technique: "sear", reason: "uses a technique you avoid: Sear" }] });
  });

  it("cooks the carbonara as written without a saved kitchen", () => {
    const result = resolve(recipe("carbonara"), null, 2, catalog);
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(result.cook.notes).toEqual(["No kitchen saved: cooking as written."]);
    expect(result.cook.swaps).toEqual([]);
    expect(result.cook.steps).toEqual(recipe("carbonara").steps);
  });

  it("sorts the recipes into fits, swaps and missing", () => {
    expect(fit(recipe("porchetta"), home, catalog)).toEqual({
      fit: "missing",
      missing: [{ capability: "core-reading", ask: "a meat thermometer" }],
    });
    expect(fit(recipe("salmon"), home, catalog)).toMatchObject({ fit: "swaps", swaps: [{ step: 5, from: ["grill"], to: ["cast-iron-pan"] }] });
    expect(fit(recipe("carbonara"), home, catalog)).toEqual({ fit: "fits" });
  });
});
