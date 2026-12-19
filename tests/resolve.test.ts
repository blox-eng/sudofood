import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadLibrary } from "../scripts/gen-library.ts";
import { fit, type Kitchen, needs } from "../src/domain/fit.ts";
import { resolve } from "../src/domain/resolve.ts";
import { MalformedRecipe } from "../src/domain/version.ts";
import { ServingsError } from "../src/domain/scale.ts";
import { check } from "../src/domain/safety.ts";
import { take } from "./fixtures/takes.ts";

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
          const own = body.steps[n]!;
          const relies =
            needsOf(step.technique).includes("core-reading") ||
            (own.target !== undefined && own.equipment_ids.some((e) => capabilitiesOf(e).includes("core-reading")));
          if (!relies) return;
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
        { id: "carbonara", title: recipe("carbonara").title, total_minutes: 25 },
        { id: "calamari", title: recipe("calamari").title, total_minutes: 30 },
      ],
    });
  });

  it("puts a recipe with the same main ingredient first", () => {
    const pork = structuredClone(recipe("porchetta"));
    pork.main = recipe("salmon").main;
    const result = resolve(pork, home, 8, catalog);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.alternatives.map((a) => a.id)).toEqual(["salmon", "carbonara"]);
  });

  it("refuses the porchetta in an empty kitchen with what it lacks, and offers only what the basics cook", () => {
    const result = resolve(recipe("porchetta"), kitchen([]), 8, catalog);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.missing).toContainEqual({ capability: "core-reading", ask: "a meat thermometer" });
    expect(result.alternatives).toEqual([{ id: "calamari", title: recipe("calamari").title, total_minutes: 30 }]);
  });

  it("swaps the salmon's grill for the cast-iron pan, saying why", () => {
    const result = resolve(recipe("salmon"), home, 2, catalog);
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(result.cook.swaps).toEqual([
      { step: 5, from: ["grill"], to: ["cast-iron-pan"], reason: expect.stringContaining("high-direct-heat") },
    ]);
    expect(result.cook.steps[5]?.equipment_ids).toEqual(["cast-iron-pan"]);
  });

  it("cooks the carbonara for 8 with exactly twice the weights for 4", () => {
    const grams = (servings: number) => {
      const result = resolve(recipe("carbonara"), home, servings, catalog);
      if (!result.ok) throw new Error(JSON.stringify(result));
      return result.cook.ingredients.map((i) => i.grams);
    };
    expect(recipe("carbonara").base_servings).toBe(4);
    expect(grams(8)).toEqual(grams(4).map((g) => (g === undefined ? undefined : g * 2)));
    expect(grams(4)).toEqual(recipe("carbonara").ingredients.map((i) => i.grams));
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
    const result = resolve(recipe("carbonara"), { ...home, avoided_technique_ids: ["pan-fry"] }, 2, catalog);
    expect(result).toMatchObject({ ok: false, missing: [{ technique: "pan-fry", reason: "uses a technique you avoid: Pan-fry" }] });
  });

  it("cooks the carbonara as written without a saved kitchen", () => {
    const result = resolve(recipe("carbonara"), null, 2, catalog);
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(result.cook.notes).toEqual(["No kitchen saved: cooking as written."]);
    expect(result.cook.swaps).toEqual([]);
    expect(result.cook.steps).toEqual(recipe("carbonara").steps);
  });

  it("names the core reading a step relies on among the needs, without a kitchen", () => {
    const carbonara = structuredClone(recipe("carbonara"));
    expect(needs(carbonara, catalog)).not.toContainEqual({ capability: "core-reading", ask: "a meat thermometer" });
    carbonara.steps[carbonara.steps.findIndex((s) => s.target !== undefined)]!.equipment_ids.push("meat-thermometer");
    expect(needs(carbonara, catalog)).toContainEqual({ capability: "core-reading", ask: "a meat thermometer" });
  });

  it("refuses the doner, whose roasting stack is read with a thermometer, in a kitchen without one", () => {
    const doner = recipe("doner");
    const sear = doner.steps.findIndex((s) => s.target !== undefined);
    expect(doner.steps[sear]?.equipment_ids).toContain("meat-thermometer");
    expect(doner.verify_fields).toContain(`/steps/${sear}/target`);
    const thermometer = [{ capability: "core-reading", ask: "a meat thermometer" }];
    expect(resolve(doner, home, 6, catalog)).toMatchObject({ ok: false, missing: thermometer });
    expect(fit(doner, home, catalog)).toEqual({ fit: "missing", missing: thermometer });

    const equipped = kitchen(["oven", "cast-iron-pan", "meat-thermometer"]);
    const result = resolve(doner, equipped, 6, catalog);
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(result.cook.steps[sear]?.equipment_ids).toContain("meat-thermometer");
    expect(() => check(doner, result.cook, home, catalog)).toThrow(new RegExp(`Step ${sear + 1} needs core-reading`));
  });

  // The take: its deep-fry step lists an oven it does not need; the authentic calamari lists none.
  it("drops the calamari's oven from its deep-fry step in a kitchen without one, with a note", () => {
    const calamari = take("calamari");
    const noOven = kitchen(library.equipment.map((e) => e.id).filter((id) => id !== "oven"));
    const result = resolve(calamari, noOven, 2, catalog);
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(result.cook.steps[5]?.equipment_ids).toEqual(["deep-pan", "wire-rack"]);
    expect(result.cook.steps[5]?.notes).toEqual(["Not in your kitchen, and not needed: Oven."]);
    expect(result.cook.swaps).toEqual([]);
  });

  it("holds the basics every kitchen has without listing them", () => {
    expect(library.equipment.filter((e) => e.basic).map((e) => e.id)).toEqual(["bowl", "freezer", "fridge", "knife", "pot"]);

    const carbonara = resolve(recipe("carbonara"), home, 2, catalog);
    if (!carbonara.ok) throw new Error(JSON.stringify(carbonara));
    const boil = recipe("carbonara").steps.findIndex((s) => s.technique === "boil");
    expect(carbonara.cook.steps[boil]?.equipment_ids).toEqual(["pot"]);
    expect(carbonara.cook.steps[boil]?.notes).toBeUndefined();
    // The grater gives nothing a kitchen must have, so the cut step keeps it beside the basic knife.
    const cut = recipe("carbonara").steps.findIndex((s) => s.technique === "cut");
    expect(carbonara.cook.steps[cut]?.equipment_ids).toEqual(["knife", "grater"]);
    expect(carbonara.cook.steps[cut]?.notes).toBeUndefined();

    // The take fries in a deep pan, and a basic pot stands in for it; the authentic calamari fries in a pot.
    const deepFry = { from: ["deep-pan"], to: ["pot"], reason: expect.stringContaining("deep-oil") };
    for (const where of [home, kitchen([])]) {
      expect(fit(take("calamari"), where, catalog)).toEqual({ fit: "swaps", swaps: [{ step: 5, ...deepFry }, { step: 7, ...deepFry }] });
    }

    const basicThermometer = { ...catalog, equipment: catalog.equipment.map((e) => (e.id === "meat-thermometer" ? { ...e, basic: true } : e)) };
    const porchetta = resolve(recipe("porchetta"), home, 8, basicThermometer);
    if (!porchetta.ok) throw new Error(JSON.stringify(porchetta));
    expect(() => check(recipe("porchetta"), porchetta.cook, home, basicThermometer)).not.toThrow();
  });

  it("sorts the recipes into fits, swaps and missing", () => {
    expect(fit(recipe("porchetta"), home, catalog)).toEqual({
      fit: "missing",
      missing: [{ capability: "core-reading", ask: "a meat thermometer" }],
    });
    expect(fit(recipe("salmon"), home, catalog)).toMatchObject({ fit: "swaps", swaps: [{ step: 5, from: ["grill"], to: ["cast-iron-pan"] }] });
    expect(fit(recipe("calamari"), home, catalog)).toEqual({ fit: "fits" });
  });
});

describe("an id the published catalog does not hold", () => {
  const home = kitchen(["oven", "cast-iron-pan"]);
  const broken = structuredClone(recipe("carbonara"));
  broken.steps[0]!.technique = "draft-0b7f6c1e-8d1a-4c5e-9a43-2f1d5e6b7c80";
  broken.steps[1]!.equipment_ids.push("no-such-pan");
  const unknown = [
    { technique: "draft-0b7f6c1e-8d1a-4c5e-9a43-2f1d5e6b7c80", reason: "names a technique sudo.food does not publish: draft-0b7f6c1e-8d1a-4c5e-9a43-2f1d5e6b7c80" },
    { equipment: "no-such-pan", reason: "names equipment sudo.food does not publish: no-such-pan" },
  ];

  it("makes that recipe missing it, in a kitchen and without one, and never throws", () => {
    expect(fit(broken, home, catalog)).toEqual({ fit: "missing", missing: unknown });
    expect(resolve(broken, home, 2, catalog)).toMatchObject({ ok: false, missing: unknown });
    expect(resolve(broken, null, 2, catalog)).toEqual({ ok: false, missing: unknown, alternatives: [] });
    expect(() => needs(broken, catalog)).not.toThrow();
  });

  it("leaves every other recipe's cook as it was", () => {
    const withBroken = { ...catalog, recipes: [...catalog.recipes, { id: "broken", status: "published" as const, body: broken }] };
    expect(resolve(recipe("porchetta"), home, 8, withBroken)).toEqual(resolve(recipe("porchetta"), home, 8, catalog));
    expect(resolve(recipe("carbonara"), home, 2, withBroken).ok).toBe(true);
  });
});

describe("a malformed published body", () => {
  const home = kitchen(["oven", "cast-iron-pan"]);
  const malformed = structuredClone(recipe("carbonara")) as unknown as { steps: Record<string, unknown>[] };
  for (const step of malformed.steps) delete step.ingredient_ids;
  const body = malformed as unknown as ReturnType<typeof recipe>;

  it("refuses that recipe with a reason, never a TypeError, in resolve and in the safety check", () => {
    for (const run of [() => resolve(body, home, 2, catalog), () => resolve(body, null, 2, catalog)]) {
      expect(run).toThrow(MalformedRecipe);
      expect(run).toThrow(/ingredient_ids/);
    }
    expect(() => check(body, body as never, null, catalog)).toThrow(MalformedRecipe);
  });

  it("leaves every other recipe's cook and alternatives as they were", () => {
    const withMalformed = { ...catalog, recipes: [...catalog.recipes, { id: "malformed", status: "published" as const, body }] };
    expect(resolve(recipe("porchetta"), home, 8, withMalformed)).toEqual(resolve(recipe("porchetta"), home, 8, catalog));
    expect(resolve(recipe("carbonara"), home, 2, withMalformed).ok).toBe(true);
  });
});

describe("a cook's target may rise for a hotter food, never fall", () => {
  const carbonara = recipe("carbonara");
  const everything = library.equipment.map((e) => e.id);
  const cooked = () => {
    const result = resolve(carbonara, kitchen(everything), 2, catalog);
    if (!result.ok) throw new Error("the carbonara does not resolve");
    return structuredClone(result.cook);
  };
  const withStep2 = (change: (target: Record<string, unknown>) => void) => {
    const cook = cooked();
    change(cook.steps[2]!.target as unknown as Record<string, unknown>);
    return cook;
  };

  it("passes a raised target", () => {
    expect(() => check(carbonara, withStep2((target) => (target.core_c = 74)), kitchen(everything), catalog)).not.toThrow();
  });

  it("refuses a lowered target, a changed note or rest, and a changed technique", () => {
    expect(() => check(carbonara, withStep2((target) => (target.core_c = 60)), kitchen(everything), catalog)).toThrow("Step 3 lowered its target.");
    expect(() => check(carbonara, withStep2((target) => (target.note = "pink")), kitchen(everything), catalog)).toThrow("Step 3 changed its target.");
    const porchetta = recipe("porchetta");
    const roast = resolve(porchetta, kitchen(everything), 8, catalog);
    if (!roast.ok) throw new Error("the porchetta does not resolve");
    const noted = structuredClone(roast.cook);
    const roasting = porchetta.steps.findIndex((s) => s.technique === "roast");
    delete (noted.steps[roasting]!.target as { note?: string }).note;
    expect(() => check(porchetta, noted, kitchen(everything), catalog)).toThrow(`Step ${roasting + 1} changed its target.`);
    noted.steps[roasting]!.target!.core_c = 74;
    expect(() => check(porchetta, noted, kitchen(everything), catalog)).not.toThrow();
    expect(() => check(carbonara, withStep2((target) => (target.rest_minutes = 0)), kitchen(everything), catalog)).toThrow("Step 3 changed its target.");
    const dropped = cooked();
    delete (dropped.steps[2] as { target?: unknown }).target;
    expect(() => check(carbonara, dropped, kitchen(everything), catalog)).toThrow("Step 3 changed its target.");
    const swapped = cooked();
    swapped.steps[2]!.technique = "boil";
    expect(() => check(carbonara, swapped, kitchen(everything), catalog)).toThrow("Step 3 changed its technique.");
  });
});
