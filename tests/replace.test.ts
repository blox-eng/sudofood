import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadLibrary } from "../scripts/gen-library.ts";
import type { Kitchen } from "../src/domain/fit.ts";
import { heatedLater, neverHeated, pantryMatches, recipeFromCook, type Replacement, replacementsFor, variationFromCook, withReplacements } from "../src/domain/replace.ts";
import { type Cook, resolve } from "../src/domain/resolve.ts";
import { check } from "../src/domain/safety.ts";
import { problems, type Version, versionSchema } from "../src/domain/version.ts";
import { codeKind, offCredit } from "../src/domain/links.ts";
import { hottestFor, targetProblems } from "../src/domain/standards.ts";
import { sandwichBread } from "./fixtures/bread.ts";
import { beefTartare } from "./fixtures/tartare.ts";
import { take } from "./fixtures/takes.ts";

describe("links: codeKind", () => {
  it("knows a category and a barcode", () => {
    expect(codeKind("en:eggs")).toBe("category");
    expect(codeKind("en:free-range")).toBe("category");
    expect(codeKind("3017620422003")).toBe("product");
    expect(codeKind("12345678")).toBe("product");
  });

  it("refuses anything else", () => {
    for (const code of ["en:Eggs", "x", "123456789012345", "1234567", "en:eggs' or 1=1", "en:", "en:eggs--x", ""]) expect(codeKind(code), code).toBeNull();
  });

  it("credits Open Food Facts under ODbL", () => {
    expect(offCredit).toBe("Open Food Facts codes © Open Food Facts contributors, ODbL");
  });
});

describe("standards: hottestFor", () => {
  it("finds the hottest standard of a food's tags and name", () => {
    expect(hottestFor(["chicken"], "chicken thigh")).toMatchObject({ core_c: 74, authority: "USDA" });
    expect(hottestFor(["pork"], "Pork")).toMatchObject({ core_c: 63 });
  });

  it("finds none for a thing made with a food, or a food with no standard", () => {
    expect(hottestFor(["stock"], "chicken stock")).toBeNull();
    expect(hottestFor(["tofu"], "tofu")).toBeNull();
  });
});

const library = loadLibrary(join(import.meta.dirname, "..", "library"));
const catalog = { ...library, recipes: library.recipes.filter((r) => r.status === "published") };
const heats = (technique: string) => library.techniques.find((t) => t.id === technique)?.heats ?? true;
// The takes, not the library's authentic dishes: these tests need their pancetta, pink beef, graded swaps and crackle step.
const body = (id: "carbonara" | "porchetta" | "calamari") => take(id);
const everything: Kitchen = { equipment_ids: library.equipment.map((e) => e.id), pantry: [], avoided_technique_ids: [] };
const cookOf = (id: "carbonara" | "porchetta" | "calamari", servings = body(id).base_servings) => {
  const result = resolve(body(id), everything, servings, catalog);
  if (!result.ok) throw new Error(`${id} does not resolve`);
  return result.cook;
};
const pantry = (...items: Kitchen["pantry"]) => items;
const own = (name: string, tags: string[], grams: number): Replacement => ({ from: "own", id: name.toLowerCase().replaceAll(" ", "-"), name, tags, grams });
const replaced = (cook: Cook, lineId: string, replacement: Replacement | undefined): Cook => ({
  ...cook,
  ingredients: cook.ingredients.map((line) => {
    if (line.id !== lineId) return line;
    const { replacement: _, ...rest } = line as typeof line & { replacement?: Replacement };
    return replacement === undefined ? rest : { ...rest, replacement };
  }),
});
const started = (version: Version, servings = version.base_servings): Cook => {
  const result = resolve(version, everything, servings, catalog);
  if (!result.ok) throw new Error(`${version.title} does not resolve`);
  return result.cook;
};
const amount = (cook: Cook, lineId: string, grams: number) => {
  const { id, name, tags } = cook.ingredients.find((line) => line.id === lineId)!;
  return replaced(cook, lineId, { from: "amount", id, name, tags, grams });
};
const leftOut = (cook: Cook, lineId: string): Cook => ({ ...cook, ingredients: cook.ingredients.map((line) => (line.id === lineId ? { ...line, left_out: true } : line)) });
const adding = (cook: Cook, line: { id: string; name: string; tags?: string[]; grams: number; step?: number }): Cook => {
  const { step, ...rest } = line;
  return { ...cook, ingredients: [...cook.ingredients, { tags: [], part: "added", role: "seasoning", ...rest, added: step === undefined ? {} : { step } }] };
};
const chickenThigh = { id: "added-chicken-thigh", name: "chicken thigh", tags: ["chicken"], grams: 200 };
// The library's salmon, whose recipe says why its grill step (6) stops under the standard.
const notedSalmon = (core_c: number): Version => {
  const version = structuredClone(library.recipes.find((r) => r.id === "salmon")!.body);
  version.steps[5]!.target = { core_c, rest_minutes: 0, note: `the salmon stays moist at about ${core_c} °C` };
  return version;
};

describe("pantryMatches", () => {
  it("says you have a line whose id is the kind's, and that the kind can replace a line it only tags", () => {
    const matches = pantryMatches(body("carbonara"), pantry({ ingredient_id: "egg" }), catalog);
    expect(matches.egg).toEqual({ match: "have" });
    expect(matches["egg-yolks"]).toEqual({ match: "can-replace", ingredient_id: "egg" });
  });

  it("never says you have pancetta when you have pork", () => {
    expect(pantryMatches(body("carbonara"), pantry({ ingredient_id: "pork" }), catalog).pancetta).toEqual({ match: "can-replace", ingredient_id: "pork" });
  });

  it("names a swap of the kind and grade held (rule 1)", () => {
    expect(pantryMatches(body("calamari"), pantry({ ingredient_id: "squid", grade: "frozen" }), catalog).calamari).toEqual({ match: "swap", swap_id: "frozen-calamari" });
  });

  it("names a swap with no grade before saying the kind can replace the line (rules 3 and 4)", () => {
    expect(pantryMatches(body("porchetta"), pantry({ ingredient_id: "pork", grade: "supermarket" }), catalog)["pork-belly"]).toEqual({ match: "swap", swap_id: "pork-back" });
  });

  it("says nothing for an empty pantry", () => {
    expect(pantryMatches(body("carbonara"), [], catalog)).toEqual({});
  });
});

describe("replacementsFor", () => {
  it("offers the pantry's kinds that the line tags, and nothing else", () => {
    expect(replacementsFor(body("carbonara"), "pancetta", pantry({ ingredient_id: "pork" }, { ingredient_id: "egg" }), catalog)).toEqual([
      { from: "pantry", id: "pork", name: "Pork", tags: ["pork", "meat"], grams: 70 },
    ]);
  });

  it("offers a pantry item that shares a link with the line, though the line does not tag its kind", () => {
    const linked = structuredClone(body("carbonara"));
    linked.ingredients.find((line) => line.id === "pancetta")!.link_ids = ["11111111-1111-4111-8111-111111111111"];
    const offers = replacementsFor(linked, "pancetta", pantry({ ingredient_id: "beef", link_ids: ["11111111-1111-4111-8111-111111111111"] }), catalog);
    expect(offers.map((offer) => offer.id)).toEqual(["beef"]);
  });

  it("offers the recipe's own swap first, with its grams", () => {
    expect(replacementsFor(body("calamari"), "calamari", [], catalog)).toEqual([
      { from: "swap", id: "frozen-calamari", name: "Frozen calamari tubes, thawed", tags: ["calamari", "squid", "seafood"], grade: "frozen", grams: 700 },
    ]);
  });

  it("never carries a pantry item's codes into the offer", () => {
    const [offer] = replacementsFor(body("carbonara"), "pancetta", pantry({ ingredient_id: "pork", link_ids: ["22222222-2222-4222-8222-222222222222"] }), catalog);
    expect(offer).not.toHaveProperty("link_ids");
  });
});

describe("neverHeated", () => {
  const bread = sandwichBread();
  // The bread with its butter in no step that heats.
  const spread: Version = { ...bread, steps: bread.steps.map((step) => ({ ...step, ingredient_ids: step.ingredient_ids.filter((id) => id !== "butter" || step.technique !== "bake") })) };
  const chicken = own("chicken thigh", ["chicken"], 100);

  it("finds an added food with a safe temperature in a step with no heat, or in none", () => {
    expect(neverHeated(adding(started(bread), { ...chickenThigh, step: 2 }), heats)).toBe(true);
    expect(neverHeated(adding(started(bread), chickenThigh), heats)).toBe(true);
    // Known by its name alone, with no tags sent.
    expect(neverHeated(adding(started(bread), { ...chickenThigh, tags: [], step: 2 }), heats)).toBe(true);
    const cook = adding(started(bread), { ...chickenThigh, step: 6 });
    expect(neverHeated(withReplacements(bread, cook, heats), heats)).toBe(false);
    expect(neverHeated(adding(started(bread), { id: "added-honey", name: "honey", grams: 10, step: 2 }), heats)).toBe(false);
  });

  it("finds one that replaces a food with none, in the cook's words or from the pantry", () => {
    expect(neverHeated(replaced(started(spread), "butter", chicken), heats)).toBe(true);
    expect(neverHeated(replaced(started(spread), "butter", { from: "pantry", id: "pork", name: "Pork", tags: ["pork"], grams: 40 }), heats)).toBe(true);
    expect(neverHeated(replaced(started(bread), "butter", chicken), heats)).toBe(false);
    expect(neverHeated(leftOut(replaced(started(spread), "butter", chicken), "butter"), heats)).toBe(false);
  });

  // The cook replayed, two times the same, still safe by the cook's check, and the variation by the draft's.
  const replayed = (version: Version, marked: Cook) => {
    const cook = withReplacements(version, marked, heats);
    expect(withReplacements(version, cook, heats)).toEqual(cook);
    expect(() => check(version, cook, everything, catalog)).not.toThrow();
    const variation = variationFromCook(version, cook, [], {}).body;
    expect(problems(versionSchema, variation)).toEqual([]);
    expect(targetProblems(variation, heats)).toEqual([]);
    return { cook, variation, raw: neverHeated(cook, heats) };
  };
  const egg = { id: "added-egg", name: "egg", tags: ["egg"], grams: 50 };

  it("raw chicken for raw beef that no step heats never goes live", () => {
    const tartare = beefTartare();
    const { cook, raw } = replayed(tartare, replaced(started(tartare), "beef", chicken));
    expect(raw).toBe(true);
    expect(cook.steps[0]!.replacement_notes).toContain("chicken thigh is not heated in this step. It must reach 74 °C before you serve.");
    expect(replayed(tartare, replaced(started(tartare), "beef", { from: "pantry", id: "chicken", name: "Chicken", tags: ["chicken"], grams: 300 })).raw).toBe(true);
    // No hotter than what the recipe serves raw: its author's choice stands.
    expect(replayed(tartare, replaced(started(tartare), "beef", own("veal", ["veal"], 300))).raw).toBe(false);
  });

  it("a later step that does not hold what the food was mixed into does not count", () => {
    const carbonara = library.recipes.find((r) => r.id === "carbonara")!.body;
    const cream = carbonara.steps.findIndex((step) => step.label === "Whisk the egg cream");
    const listing = structuredClone(carbonara);
    listing.steps[cream]!.ingredient_ids = [listing.ingredients.find((line) => line.tags.includes("egg"))!.id];
    const tartare = beefTartare();
    for (const [version, step] of [[carbonara, cream + 1], [listing, cream + 1], [tartare, 1]] as const) {
      const { cook, raw } = replayed(version, adding(started(version), { ...egg, step }));
      expect(raw, version.title).toBe(true);
      expect(cook.steps.flatMap((one, n) => (one.ingredient_ids.includes("added-egg") ? [n + 1] : []))).toEqual([step]);
      expect(cook.steps.map((one) => one.target)).toEqual(version.steps.map((one) => one.target));
    }
    // A food alone in its step was mixed into nothing the recipe names.
    const alone = { ...bread, steps: bread.steps.map((step, n) => (n === 0 ? { ...step, ingredient_ids: ["milk"] } : { ...step, ingredient_ids: step.ingredient_ids.filter((id) => id !== "milk") })) };
    expect(replayed(alone, replaced(started(alone), "milk", chicken)).raw).toBe(true);
    // One of its steps comes after the heat.
    const topped = { ...spread, steps: spread.steps.map((step, n) => (n === 7 ? { ...step, ingredient_ids: ["butter", "flour"] } : step)) };
    expect(replayed(topped, replaced(started(topped), "butter", chicken)).raw).toBe(true);
  });

  it("a later step with a cooler target does not count as heating it", () => {
    const cooler: Version = { ...bread, steps: bread.steps.map((step, n) => (n === 5 ? { ...step, target: { core_c: 60, rest_minutes: 0, note: "soft at 60 °C" } } : step)) };
    const { cook, raw } = replayed(cooler, adding(started(cooler), { ...egg, step: 1 }));
    expect(raw).toBe(true);
    expect(cook.steps[5]).toEqual(started(cooler).steps[5]);
    // Nor when another food of the cook's raised it: that is not the recipe's word for this one.
    const both = replayed(cooler, adding(adding(started(cooler), { ...egg, step: 1 }), { ...chickenThigh, step: 6 }));
    expect(both.raw).toBe(true);
    expect(both.cook.steps[5]!.target!.core_c).toBe(74);
  });

  it("an egg added to the dough takes its target in the baking step", () => {
    const { cook, variation, raw } = replayed(bread, adding(started(bread), { ...egg, step: 1 }));
    expect(raw).toBe(false);
    expect(heatedLater(bread, cook)).toEqual([{ steps: [1], later: 6 }]);
    expect(heatedLater(bread, withReplacements(bread, adding(started(bread), { ...egg, step: 6 }), heats))).toEqual([]);
    expect(cook.steps[0]!.replacement_notes).toEqual(["Add 50 g egg.", "egg must reach 72 °C in step 6."]);
    expect(cook.steps[5]).toMatchObject({ target: { core_c: 72, rest_minutes: 0 }, replacement_notes: ["a target of 72 °C for egg"] });
    expect(cook.steps[5]!.ingredient_ids).toContain("added-egg");
    expect(variation.steps[0]!.ingredient_ids).toContain("egg");
    expect(variation.steps[5]).toMatchObject({ ingredient_ids: [...bread.steps[5]!.ingredient_ids, "egg"], target: { core_c: 72, rest_minutes: 0 } });
    expect(variation.verify_fields).toContain("/steps/5/target");
    // A cooler reading never goes live.
    const read = [{ step: 6, actual: { core_c: 60 }, created_at: "2026-12-16T10:00:00Z" }];
    expect(variationFromCook(bread, cook, read, {}).body.steps[5]!.target!.core_c).toBe(72);
    // Taken out again, the cook is as it was.
    expect(withReplacements(bread, { ...cook, ingredients: started(bread).ingredients }, heats)).toEqual(started(bread));
  });

  it("the hottest food in the dough sets the target, in either order, and a hotter one of the recipe's stays", () => {
    const inDough = { ...chickenThigh, step: 1 };
    for (const marked of [adding(adding(started(bread), { ...egg, step: 1 }), inDough), adding(adding(started(bread), inDough), { ...egg, step: 1 })]) {
      const { cook, raw } = replayed(bread, marked);
      expect(raw).toBe(false);
      expect(cook.steps[5]!.target).toEqual({ core_c: 74, rest_minutes: 0 });
    }
    const hot: Version = { ...bread, steps: bread.steps.map((step, n) => (n === 5 ? { ...step, target: { core_c: 88, rest_minutes: 5, note: "set at 88 °C" } } : step)) };
    const { cook, variation, raw } = replayed(hot, adding(started(hot), { ...egg, step: 1 }));
    expect(raw).toBe(false);
    expect(cook.steps[5]!.target).toEqual(hot.steps[5]!.target);
    expect(variation.steps[5]!.target).toEqual(hot.steps[5]!.target);
    expect(variation.steps[5]!.ingredient_ids).toContain("egg");
  });

  it("a food swapped into the dough takes its target in the baking step too", () => {
    const { cook, variation, raw } = replayed(spread, replaced(started(spread), "butter", chicken));
    // Butter stands alone in its two steps, so nothing says what it was mixed into.
    expect(raw).toBe(true);
    expect(cook.steps[5]).not.toHaveProperty("target");
    expect(variation.steps[5]!.ingredient_ids).not.toContain("chicken-thigh");

    const mixed: Version = { ...bread, steps: bread.steps.map((step) => ({ ...step, ingredient_ids: step.technique === "bake" ? step.ingredient_ids.filter((id) => id !== "milk") : step.ingredient_ids })) };
    const swapped = replayed(mixed, replaced(started(mixed), "milk", own("beaten egg", ["egg"], 300)));
    expect(swapped.raw).toBe(false);
    expect(heatedLater(mixed, swapped.cook)).toEqual([{ steps: [1], later: 6 }]);
    expect(swapped.cook.steps[5]!.target).toEqual({ core_c: 72, rest_minutes: 0 });
    expect(swapped.variation.steps[5]!.ingredient_ids).toContain("beaten-egg");
    expect(swapped.variation.steps[5]!.ingredient_ids).not.toContain("milk");
  });

  it("leaves the recipe's own raw foods and swaps to its author", () => {
    const tartare: Version = { ...spread, ingredients: spread.ingredients.map((line) => (line.id === "butter" ? { ...line, name: "beef", tags: ["beef"] } : line)) };
    expect(neverHeated(started(tartare), heats)).toBe(false);
    expect(neverHeated(amount(started(tartare), "butter", 20), heats)).toBe(false);
    expect(neverHeated(replaced(started(spread), "butter", { ...chicken, from: "swap" }), heats)).toBe(false);
  });
});

describe("withReplacements", () => {
  const carbonara = body("carbonara");
  const pork: Replacement = { from: "pantry", id: "pork", name: "Pork", tags: ["pork", "meat"], grams: 70 };

  it("adds the use note to every step of the line, and keeps the targets of a food no hotter", () => {
    const cook = withReplacements(carbonara, replaced(cookOf("carbonara"), "pancetta", pork), heats);
    for (const step of cook.steps.filter((s) => s.ingredient_ids.includes("pancetta"))) expect(step.replacement_notes).toContain("Use Pork in place of Pancetta, 70 g.");
    expect(cook.steps[2]!.target).toEqual(carbonara.steps[2]!.target);
    expect(() => check(carbonara, cook, everything, catalog)).not.toThrow();
  });

  it("raises the target for a hotter food, and says so", () => {
    const cook = withReplacements(carbonara, replaced(cookOf("carbonara"), "pancetta", own("chicken thigh", ["chicken"], 70)), heats);
    expect(cook.steps[2]!.target).toEqual({ ...carbonara.steps[2]!.target, core_c: 74 });
    expect(cook.steps[2]!.replacement_notes).toContain("raised from 63 °C for chicken thigh");
    expect(() => check(carbonara, cook, everything, catalog)).not.toThrow();
  });

  it("changes only the step that holds the target: the porchetta's crackle step gets the use note alone", () => {
    const porchetta = body("porchetta");
    const cook = withReplacements(porchetta, replaced(cookOf("porchetta"), "pork-belly", own("chicken", ["chicken"], 1750)), heats);
    expect(cook.steps[6]!.target!.core_c).toBe(74);
    expect(cook.steps[6]!.target).not.toHaveProperty("note");
    expect(recipeFromCook(porchetta, cook).steps[6]!.target).toEqual({ core_c: 74, rest_minutes: 20 });
    expect(cook.steps[5]!.replacement_notes).toEqual(["Use chicken in place of Pork belly with skin, 1750 g."]);
    expect(cook.steps[5]).not.toHaveProperty("target");
    expect(() => check(porchetta, cook, everything, catalog)).not.toThrow();
  });

  it("warns when a food with no known standard replaces one with a standard, and only then", () => {
    const tofu = withReplacements(carbonara, replaced(cookOf("carbonara"), "pancetta", own("tofu", ["tofu"], 70)), heats);
    expect(tofu.steps[2]!.replacement_notes).toContain("sudo.food has no safe temperature for tofu; check it before you serve.");
    const greens = withReplacements(carbonara, replaced(cookOf("carbonara"), "asparagus", own("tofu", ["tofu"], 120)), heats);
    expect(JSON.stringify(greens.steps)).not.toContain("no safe temperature");
    expect(() => check(carbonara, tofu, everything, catalog)).not.toThrow();
  });

  it("puts a step back as it was when its replacement is cleared, and keeps another line's notes", () => {
    const start = cookOf("carbonara");
    const both = withReplacements(carbonara, replaced(replaced(start, "pancetta", own("chicken thigh", ["chicken"], 70)), "asparagus", own("peas", ["peas"], 120)), heats);
    const cleared = withReplacements(carbonara, replaced(both, "pancetta", undefined), heats);
    expect(cleared.steps[2]).toEqual(start.steps[2]);
    expect(cleared.steps[3]!.replacement_notes).toEqual(["Use peas in place of Frozen asparagus spears, thawed, 120 g."]);
    expect(() => check(carbonara, cleared, everything, catalog)).not.toThrow();
  });

  it("an added chicken raises the step it goes in to its safe temperature", () => {
    const salmon = notedSalmon(60);
    const cook = withReplacements(salmon, adding(started(salmon), { ...chickenThigh, step: 6 }), heats);
    expect(cook.steps[5]!.target).toEqual({ core_c: 74, rest_minutes: 0 });
    expect(cook.steps[5]!.replacement_notes).toEqual(["Add 200 g chicken thigh.", "raised from 60 °C for chicken thigh"]);
    expect(() => check(salmon, cook, everything, catalog)).not.toThrow();
  });

  it("an added chicken in a step that does not heat says it must be cooked", () => {
    const bread = sandwichBread();
    const cook = withReplacements(bread, adding(started(bread), { ...chickenThigh, step: 3 }), heats);
    expect(cook.steps[2]!.replacement_notes).toContain("chicken thigh is not heated in this step. It must reach 74 °C before you serve.");
    expect(cook.steps[2]).not.toHaveProperty("target");
  });

  it("an added chicken gives a heating step with no target one, by its name alone", () => {
    const bread = sandwichBread();
    const cook = withReplacements(bread, adding(started(bread), { ...chickenThigh, tags: [], step: 6 }), heats);
    expect(cook.steps[5]!.target).toEqual({ core_c: 74, rest_minutes: 0 });
    expect(cook.steps[5]!.replacement_notes).toContain("a target of 74 °C for chicken thigh");
  });

  it("the hottest of two foods wins in a step the recipe gives no target, in either order", () => {
    const bread = sandwichBread();
    const pork = { id: "added-pork", name: "pork", tags: ["pork"], grams: 100, step: 6 };
    const chicken = { ...chickenThigh, step: 6 };
    const porkFirst = withReplacements(bread, adding(adding(started(bread), pork), chicken), heats);
    expect(porkFirst.steps[5]!.target!.core_c).toBe(74);
    expect(porkFirst.steps[5]!.replacement_notes).toContain("raised from 63 °C for chicken thigh");
    expect(withReplacements(bread, adding(adding(started(bread), chicken), pork), heats).steps[5]!.target!.core_c).toBe(74);
  });

  it("says the new amount", () => {
    const bread = sandwichBread();
    const cook = withReplacements(bread, amount(started(bread), "sugar", 40), heats);
    for (const n of [0, 5]) expect(cook.steps[n]!.replacement_notes).toEqual(["Use 40 g sugar, not 60 g."]);
    const small = withReplacements(bread, amount(started(bread), "yeast", 3.5), heats);
    expect(small.steps[0]!.replacement_notes).toEqual(["Use 3.5 g yeast, not 7 g."]);
  });

  it("says what to add, in its step only", () => {
    const bread = sandwichBread();
    const start = started(bread);
    const cook = withReplacements(bread, adding(start, { id: "honey", name: "honey", grams: 10, step: 2 }), heats);
    expect(cook.steps[1]!.replacement_notes).toEqual(["Add 10 g honey."]);
    expect(cook.steps[1]!.ingredient_ids).toEqual(["butter", "honey"]);
    expect(cook.steps.filter((_, n) => n !== 1)).toEqual(start.steps.filter((_, n) => n !== 1));
    expect(withReplacements(bread, start, heats).steps).toEqual(start.steps);
    expect(withReplacements(bread, { ...cook, ingredients: start.ingredients }, heats)).toEqual(start);
  });

  it("says left out, and keeps the line for the safety check", () => {
    const bread = sandwichBread();
    const cook = withReplacements(bread, leftOut(started(bread), "butter"), heats);
    for (const n of [1, 4, 5]) {
      expect(cook.steps[n]!.replacement_notes).toEqual(["left out: butter"]);
      expect(cook.steps[n]!.ingredient_ids).toContain("butter");
    }
    expect(() => check(bread, cook, null, catalog)).not.toThrow();
  });

  it("a new amount never moves a target", () => {
    const salmon = notedSalmon(45);
    const cook = withReplacements(salmon, amount(started(salmon), "salmon", 816), heats);
    expect(cook.steps[5]!.target).toEqual(salmon.steps[5]!.target);
    expect(cook.steps[5]!.replacement_notes).toEqual(["Use 816 g Salmon fillets, not 680 g."]);
  });

  it("applied two times gives the same cook", () => {
    const salmon = notedSalmon(45);
    const marked = leftOut(amount(adding(started(salmon), { ...chickenThigh, step: 6 }), "milk", 30), "butter");
    const once = withReplacements(salmon, marked, heats);
    expect(once.steps[5]!.target!.core_c).toBe(74);
    expect(withReplacements(salmon, once, heats)).toEqual(once);
  });
});

describe("a version body's note", () => {
  const carbonara = body("carbonara");
  // The validator also reports the object that holds the bad property, at "/".
  const atNote = (found: string[]) => found.filter((one) => one.startsWith("/note:"));

  it("takes a note of 1 to 4000 characters", () => {
    expect(problems(versionSchema, { ...carbonara, note: "Seared a minute longer; gouda melts better." })).toEqual([]);
  });

  it.each([
    ["an empty note", "", "/note: String is too short (0 < 1)."],
    ["a note of 4001 characters", "a".repeat(4001), "/note: String is too long (4001 > 4000)."],
  ])("refuses %s at /note", (_, note, problem) => {
    expect(atNote(problems(versionSchema, { ...carbonara, note }))).toEqual([problem]);
  });

  it("refuses a note that is not text", () => {
    expect(atNote(problems(versionSchema, { ...carbonara, note: 5 }))).toEqual(['/note: Instance type "number" is invalid. Expected "string".']);
  });
});

describe("recipeFromCook", () => {
  const carbonara = body("carbonara");
  const chicken = (cook = cookOf("carbonara"), grams = 70) => withReplacements(carbonara, replaced(cook, "pancetta", own("chicken thigh", ["chicken"], grams)), heats);

  it("writes the replacement in place of the line, with the raised target and the steps' ids", () => {
    const recipe = recipeFromCook(carbonara, chicken());
    const line = recipe.ingredients.find((one) => one.id === "chicken-thigh")!;
    const pancetta = carbonara.ingredients.find((one) => one.id === "pancetta")!;
    expect(line).toEqual({ id: "chicken-thigh", name: "chicken thigh", tags: ["chicken"], grams: 70, part: pancetta.part, role: pancetta.role });
    expect(recipe.ingredients.some((one) => one.id === "pancetta")).toBe(false);
    expect(recipe.steps[2]!.ingredient_ids).toContain("chicken-thigh");
    expect(recipe.steps[2]!.target!.core_c).toBe(74);
    expect(recipe.title).toBe("Tagliatelle Carbonara with Beef Sirloin and Asparagus with chicken thigh");
    expect(recipe).not.toHaveProperty("attachment_ids");
    expect(problems(versionSchema, recipe)).toEqual([]);
  });

  it("adds a raised target's path to verify_fields", () => {
    const bare = { ...carbonara, verify_fields: [] };
    const cook = withReplacements(bare, replaced(cookOf("carbonara"), "pancetta", own("chicken thigh", ["chicken"], 70)), heats);
    expect(recipeFromCook(bare, cook).verify_fields).toEqual(["/steps/2/target"]);
  });

  it("numbers a replacement whose id another line holds", () => {
    const egg: Replacement = { from: "pantry", id: "egg", name: "Egg", tags: ["egg", "eggs"], grams: 36 };
    const pantryEgg = recipeFromCook(carbonara, withReplacements(carbonara, replaced(cookOf("carbonara"), "egg-yolks", egg), heats));
    expect(pantryEgg.ingredients.map((one) => one.id)).toEqual(expect.arrayContaining(["egg", "egg-2"]));
    const ownEgg = recipeFromCook(carbonara, withReplacements(carbonara, replaced(cookOf("carbonara"), "egg-yolks", own("Egg", ["egg"], 36)), heats));
    expect(ownEgg.ingredients.map((one) => one.id)).toContain("egg-2");
  });

  it("a swap for an unweighed line has no weight, nor one stored as 0 g", () => {
    const plain: Version = { ...carbonara, ingredients: carbonara.ingredients.map(({ grams, ...line }) => (line.id === "pancetta" ? line : { ...line, ...(grams !== undefined && { grams }) })) };
    const { grams: _, ...bacon } = own("bacon", ["bacon"], 0);
    expect(replacementsFor(plain, "pancetta", pantry({ ingredient_id: "pork" }), catalog)[0]).not.toHaveProperty("grams");
    for (const replacement of [bacon, { ...bacon, grams: 0 }]) {
      const recipe = recipeFromCook(plain, withReplacements(plain, replaced(started(plain), "pancetta", replacement), heats));
      expect(problems(versionSchema, recipe)).toEqual([]);
      expect(recipe.ingredients.find((line) => line.id === "bacon")).not.toHaveProperty("grams");
    }
  });

  it("scales the grams back to the recipe's servings", () => {
    const recipe = recipeFromCook(carbonara, chicken(cookOf("carbonara", 4), 140));
    expect(recipe.ingredients.find((one) => one.id === "chicken-thigh")!.grams).toBe(70);
  });

  it("names two replacements with and, and cuts a long title at a word", () => {
    const two = withReplacements(carbonara, replaced(replaced(cookOf("carbonara"), "pancetta", own("chicken thigh", ["chicken"], 70)), "asparagus", own("peas", ["peas"], 120)), heats);
    expect(recipeFromCook(carbonara, two).title).toMatch(/ with chicken thigh and peas$/);
    const long = withReplacements(carbonara, replaced(cookOf("carbonara"), "pancetta", own("smoked ".repeat(30).trim(), ["chicken"], 70)), heats);
    const title = recipeFromCook(carbonara, long).title;
    expect(title.length).toBeLessThanOrEqual(200);
    expect(title.endsWith("smoked")).toBe(true);
  });

  it("takes the title the cook gives", () => {
    expect(recipeFromCook(carbonara, chicken(), "Chicken carbonara").title).toBe("Chicken carbonara");
  });
});

describe("a replacement hotter than the line it replaces", () => {
  const carbonara = body("carbonara");

  it("gives the last heating step of a line with no standard a target for poultry, and the recipe from it passes the publish rule", () => {
    const cook = withReplacements(carbonara, replaced(cookOf("carbonara"), "asparagus", own("chicken thigh", ["chicken"], 120)), heats);
    expect(cook.steps[3]!.target).toMatchObject({ core_c: 74 });
    expect(cook.steps[3]!.replacement_notes).toContain("a target of 74 °C for chicken thigh");
    expect(() => check(carbonara, cook, everything, catalog)).not.toThrow();
    const recipe = recipeFromCook(carbonara, cook);
    expect(targetProblems(recipe, heats)).toEqual([]);
    expect(recipe.verify_fields).toContain("/steps/3/target");
  });

  it("the step of an added ingredient says to add it", () => {
    const bread = sandwichBread();
    const honey = { id: "added-honey", name: "honey", grams: 10, step: 2 };
    const text = (cook: Cook, version = bread) => recipeFromCook(version, withReplacements(version, cook, heats)).steps.map((step) => step.text);
    const own = bread.steps.map((step) => step.text);
    const said = (words: string) => own.map((one, n) => (n === 1 ? `${one} ${words}` : one));
    expect(text(adding(started(bread), honey))).toEqual(said("Add honey."));
    expect(text(adding(adding(started(bread), honey), { id: "added-salt", name: "salt", grams: 5, step: 2 }))).toEqual(said("Add honey and salt."));
    expect(text(adding(started(bread), { ...honey, name: "a spoon of honey" }))).toEqual(said("Add a spoon of honey."));
    expect(text(adding(started(bread), { ...honey, name: "Salt." }))).toEqual(said("Add Salt."));
    // In no step, or heated by a later one: no other step says to add it.
    expect(text(adding(started(bread), { ...honey, step: undefined }))).toEqual(own);
    expect(text(adding(started(bread), { id: "added-egg", name: "egg", tags: ["egg"], grams: 50, step: 2 }))).toEqual(said("Add egg."));
    const bare = { ...bread, steps: bread.steps.map((step, n) => (n === 1 ? { ...step, text: "Work in the butter" } : step)) };
    expect(text(adding(started(bare), honey), bare)[1]).toBe("Work in the butter. Add honey.");
  });

  it("raises the frying step's target when chicken replaces the frying oil", () => {
    const calamari = body("calamari");
    const cook = withReplacements(calamari, replaced(cookOf("calamari"), "sunflower-oil", own("chicken", ["chicken"], 1000)), heats);
    expect(cook.steps[7]!.target!.core_c).toBe(74);
  });

  it("raises every target of the line, the last heating step's too", () => {
    const porchetta = structuredClone(body("porchetta"));
    porchetta.steps[5]!.target = { core_c: 70, rest_minutes: 0 };
    const start = resolve(porchetta, everything, 8, catalog);
    if (!start.ok) throw new Error("porchetta does not resolve");
    const cook = withReplacements(porchetta, replaced(start.cook, "pork-belly", own("chicken", ["chicken"], 1750)), heats);
    expect([cook.steps[5]!.target!.core_c, cook.steps[6]!.target!.core_c]).toEqual([74, 74]);
    expect(() => check(porchetta, cook, everything, catalog)).not.toThrow();
  });
});

describe("variationFromCook", () => {
  const carbonara = body("carbonara");
  const at = (step: number, actual: Record<string, number> | null, created_at = "2026-12-16T10:00:00Z") => ({ step, actual, created_at });
  const vary = (observations: ReturnType<typeof at>[], wanted: { title?: string; note?: string } = {}, version = carbonara, cook = cookOf("carbonara")) => {
    const result = variationFromCook(version, cook, observations, wanted);
    expect(problems(versionSchema, result.body)).toEqual([]);
    expect(targetProblems(result.body, () => true)).toEqual([]);
    return result;
  };

  it("never publishes a pork reading under the safe core temperature: 50 °C on the pancetta keeps 63", () => {
    const { body: variation, kept } = vary([at(3, { core_c: 50 })]);
    expect(variation.steps[2]!.target).toEqual({ core_c: 63, rest_minutes: 3 });
    expect(kept).toEqual(["Kept 63 °C at step 3: sudo.food does not publish below the safe core temperature."]);
  });

  it("keeps a beef target its note lowers, and the note, under a 50 °C reading", () => {
    const { body: variation, kept } = vary([at(5, { core_c: 50 })]);
    expect(variation.steps[4]!.target).toEqual(carbonara.steps[4]!.target);
    expect(variation.steps[4]!.target).toEqual({ core_c: 55, rest_minutes: 0, note: "the beef stays pink at about 55 °C" });
    expect(kept).toEqual(["Kept 55 °C at step 5: sudo.food does not publish below the safe core temperature."]);
  });

  it("leaves out a reading outside 0 to 300 °C, with no kept line", () => {
    const { body: variation, kept } = vary([at(3, { core_c: 9999 }), at(5, { core_c: -4 })]);
    expect(variation.steps[2]!.target).toEqual(carbonara.steps[2]!.target);
    expect(variation.steps[4]!.target).toEqual(carbonara.steps[4]!.target);
    expect(kept).toEqual([]);
    expect(variation.verify_fields).toEqual(carbonara.verify_fields);
  });

  it("never gives a target to a step the recipe states none for", () => {
    const { body: variation, kept } = vary([at(2, { core_c: 40 })]);
    expect(variation.steps[1]).toEqual(carbonara.steps[1]);
    expect(variation.steps[1]).not.toHaveProperty("target");
    expect(kept).toEqual([]);
  });

  it("carries the cook's whole minutes, at least 1", () => {
    const { body: variation } = vary([at(6, { minutes: 3 })]);
    expect(variation.steps[5]!.minutes).toBe(3);
    expect(variation.verify_fields).toContain("/steps/5/minutes");
    expect(vary([at(6, { minutes: 0 })]).body.steps[5]!.minutes).toBe(2);
    expect(vary([at(4, { minutes: 2.4 })]).body.steps[3]!.minutes).toBe(2);
  });

  it("raises a target to a hotter reading, with its rest and no note", () => {
    const { body: variation, kept } = vary([at(3, { core_c: 70 })]);
    expect(variation.steps[2]!.target).toEqual({ core_c: 70, rest_minutes: 3 });
    expect(variation.verify_fields).toContain("/steps/2/target");
    expect(kept).toEqual([]);
  });

  it("keeps the note of a target raised but still under the standard", () => {
    const { body: variation } = vary([at(5, { core_c: 60 })]);
    expect(variation.steps[4]!.target).toEqual({ core_c: 60, rest_minutes: 0, note: "the beef stays pink at about 55 °C" });
    expect(variation.verify_fields).toContain("/steps/4/target");
  });

  it("carries a numeric parameter, and nothing else", () => {
    const porchetta = body("porchetta");
    const { body: variation } = vary([at(7, { heat_c: 160, grams: 40, colour: 2 }), at(11, { heat: 3 })], {}, porchetta, cookOf("porchetta"));
    expect(variation.steps[6]!.parameters!.heat_c).toBe(160);
    expect(variation.verify_fields).toContain("/steps/6/parameters/heat_c");
    expect(variation.steps[10]!.parameters).toEqual({ heat: "medium" });
    expect(variation.steps[6]!.parameters).toEqual({ heat_c: 160 });
    expect(variation.steps[6]).not.toHaveProperty("grams");
    expect(variation.steps[6]).not.toHaveProperty("colour");
  });

  it("takes the latest reading of a step", () => {
    const later = vary([at(6, { minutes: 4 }, "2026-12-16T10:05:00Z"), at(6, { minutes: 3 }, "2026-12-16T10:01:00Z")]);
    expect(later.body.steps[5]!.minutes).toBe(4);
  });

  it("changes nothing for the recipe's own figures, and ignores a step outside the recipe and an empty reading", () => {
    const bare = { ...carbonara, verify_fields: [] };
    const { body: variation, kept } = vary([at(6, { minutes: 2 }), at(3, { core_c: 63 }), at(0, { minutes: 9 }), at(9, { minutes: 9 }), at(4, null)], {}, bare);
    expect(variation.steps).toEqual(bare.steps);
    expect(variation.verify_fields).toEqual([]);
    expect(kept).toEqual([]);
  });

  it("names a variation without the cook's handle, unless a replacement or a title names it", () => {
    expect(vary([]).body.title).toBe("Tagliatelle Carbonara with Beef Sirloin and Asparagus, a cook's way");
    const chicken = withReplacements(carbonara, replaced(cookOf("carbonara"), "pancetta", own("chicken thigh", ["chicken"], 70)), heats);
    expect(vary([], {}, carbonara, chicken).body.title).toBe(recipeFromCook(carbonara, chicken).title);
    expect(vary([], { title: "Alice's carbonara" }).body.title).toBe("Alice's carbonara");
  });

  it("copies the note when sent", () => {
    expect(vary([], { note: "Less pepper." }).body.note).toBe("Less pepper.");
    expect(vary([]).body).not.toHaveProperty("note");
  });

  it("carries a pantry replacement's kind without its grade or codes, and an own replacement's links", () => {
    const pork: Replacement = { from: "pantry", id: "pork", name: "Pork", tags: ["pork"], grams: 70, grade: "supermarket", link_ids: ["7c1f4e1a-1d3b-4c55-9a7e-2f1b6d0c8a11"] };
    const pantryCook = withReplacements(carbonara, replaced(cookOf("carbonara"), "pancetta", pork), heats);
    const line = vary([], {}, carbonara, pantryCook).body.ingredients.find((one) => one.id === "pork")!;
    expect(line).not.toHaveProperty("grade");
    expect(line).not.toHaveProperty("link_ids");
    const guanciale: Replacement = { ...own("Guanciale", ["pork"], 70), link_ids: ["0b8e5d2c-6a4f-4e71-8c3d-9e2a1f7b5c42"] };
    const ownCook = withReplacements(carbonara, replaced(cookOf("carbonara"), "pancetta", guanciale), heats);
    expect(vary([], {}, carbonara, ownCook).body.ingredients.find((one) => one.id === "guanciale")!.link_ids).toEqual(["0b8e5d2c-6a4f-4e71-8c3d-9e2a1f7b5c42"]);
  });

  it("keeps the floor of a replacement hotter than the line: chicken read at 70 °C keeps 74", () => {
    const chicken = withReplacements(carbonara, replaced(cookOf("carbonara"), "pancetta", own("chicken thigh", ["chicken"], 70)), heats);
    const { body: variation, kept } = vary([at(3, { core_c: 70 })], {}, carbonara, chicken);
    expect(variation.steps[2]!.target!.core_c).toBe(74);
    expect(kept).toEqual(["Kept 74 °C at step 3: sudo.food does not publish below the safe core temperature."]);
  });

  it("leaves the version it is given as it was", () => {
    const version = structuredClone(carbonara);
    const before = structuredClone(version);
    vary([at(3, { core_c: 70 }), at(5, { core_c: 60 }), at(6, { minutes: 3 })], { note: "x" }, version);
    expect(version).toEqual(before);
  });

  it("keeps the floor of the food a step held when an own replacement names no food: bacon bits read at 10 °C keep 63", () => {
    const bits = withReplacements(carbonara, replaced(cookOf("carbonara"), "pancetta", own("bacon bits", [], 70)), heats);
    const { body: variation, kept } = vary([at(3, { core_c: 10 })], {}, carbonara, bits);
    expect(variation.steps[2]!.target).toEqual({ core_c: 63, rest_minutes: 3 });
    expect(kept).toEqual(["Kept 63 °C at step 3: sudo.food does not publish below the safe core temperature."]);
  });

  it("keeps the beef's standard under an own replacement with no tags: chiken read at 20 °C keeps 63", () => {
    const chiken = withReplacements(carbonara, replaced(cookOf("carbonara"), "beef-sirloin", own("chiken", [], 150)), heats);
    const { body: variation, kept } = vary([at(5, { core_c: 20 })], {}, carbonara, chiken);
    expect(variation.steps[4]!.target).toEqual({ core_c: 63, rest_minutes: 0 });
    expect(variation.verify_fields).toContain("/steps/4/target");
    expect(kept).toEqual(["Kept 63 °C at step 5: sudo.food does not publish below the safe core temperature."]);
  });

  it("lowers the floor to the recipe's noted target only while the step's lines are the recipe's: chicken for the beef read at 60 °C keeps 74", () => {
    const raw = replaced(cookOf("carbonara"), "beef-sirloin", own("chicken thigh", ["chicken"], 150));
    const { body: variation, kept } = vary([at(5, { core_c: 60 })], {}, carbonara, raw);
    expect(variation.steps[4]!.target).toEqual({ core_c: 74, rest_minutes: 0 });
    expect(kept).toEqual(["Kept 74 °C at step 5: sudo.food does not publish below the safe core temperature."]);
  });

  it("never lowers the floor to a target the recipe gives no reason for", () => {
    const quiet = structuredClone(carbonara);
    quiet.steps[2]!.target = { core_c: 60, rest_minutes: 3 };
    const start = resolve(quiet, everything, quiet.base_servings, catalog);
    if (!start.ok) throw new Error("carbonara does not resolve");
    const { body: variation, kept } = variationFromCook(quiet, start.cook, [at(3, { core_c: 61 })], {});
    expect(variation.steps[2]!.target).toEqual({ core_c: 63, rest_minutes: 3 });
    expect(kept).toEqual(["Kept 63 °C at step 3: sudo.food does not publish below the safe core temperature."]);
  });

  it("folds readings by their time, not their text", () => {
    const { body: variation } = vary([at(6, { minutes: 4 }, "2026-12-16T10:00:00.500Z"), at(6, { minutes: 3 }, "2026-12-16T10:00:00Z")]);
    expect(variation.steps[5]!.minutes).toBe(4);
  });

  it("carries minutes only as a number from 1 to a week", () => {
    expect(vary([at(6, { minutes: "5" as unknown as number })]).body.steps[5]!.minutes).toBe(2);
    expect(vary([at(6, { minutes: 1e9 })]).body.steps[5]!.minutes).toBe(2);
    expect(vary([at(6, { minutes: Number.POSITIVE_INFINITY })]).body.steps[5]!.minutes).toBe(2);
    expect(vary([at(6, { minutes: 10080 })]).body.steps[5]!.minutes).toBe(10080);
  });

  it("raises a target under the step's floor with no reading: chiken for the beef publishes 63, not the pink beef's 55", () => {
    const chiken = withReplacements(carbonara, replaced(cookOf("carbonara"), "beef-sirloin", own("chiken", [], 150)), heats);
    const { body: variation, kept } = vary([], {}, carbonara, chiken);
    expect(variation.steps[4]!.target).toEqual({ core_c: 63, rest_minutes: 0 });
    expect(variation.verify_fields).toContain("/steps/4/target");
    expect(kept).toEqual(["Kept 63 °C at step 5: sudo.food does not publish below the safe core temperature."]);
  });

  it("publishes an unchanged recipe's noted targets as they are, with no reading", () => {
    const { body: variation, kept } = vary([]);
    expect(variation.steps[4]!.target).toEqual({ core_c: 55, rest_minutes: 0, note: "the beef stays pink at about 55 °C" });
    expect(variation.steps[2]!.target).toEqual({ core_c: 63, rest_minutes: 3 });
    expect(kept).toEqual([]);
  });

  it("holds a noted target above the standard as the floor: the rolled porchetta read at 65 °C keeps 70 and its note", () => {
    const porchetta = body("porchetta");
    const { body: variation, kept } = vary([at(7, { core_c: 65 })], {}, porchetta, cookOf("porchetta"));
    expect(variation.steps[6]!.target).toEqual(porchetta.steps[6]!.target);
    expect(variation.steps[6]!.target!.core_c).toBe(70);
    expect(kept).toEqual(["Kept 70 °C at step 7: sudo.food does not publish below the safe core temperature."]);
    expect(variation.verify_fields).toEqual(porchetta.verify_fields);
  });

  it("carries a reading above a noted target: the rolled porchetta read at 75 °C publishes 75", () => {
    const porchetta = body("porchetta");
    const { body: variation, kept } = vary([at(7, { core_c: 75 })], {}, porchetta, cookOf("porchetta"));
    expect(variation.steps[6]!.target).toEqual({ core_c: 75, rest_minutes: 20 });
    expect(variation.verify_fields).toContain("/steps/6/target");
    expect(kept).toEqual([]);
  });

  it("lowers a target with no note down to the standard: 74 on the pancetta read at 70 °C publishes 70", () => {
    const hot = structuredClone(carbonara);
    hot.steps[2]!.target = { core_c: 74, rest_minutes: 3 };
    const start = resolve(hot, everything, hot.base_servings, catalog);
    if (!start.ok) throw new Error("carbonara does not resolve");
    const { body: variation, kept } = variationFromCook(hot, start.cook, [at(3, { core_c: 70 })], {});
    expect(variation.steps[2]!.target).toEqual({ core_c: 70, rest_minutes: 3 });
    expect(kept).toEqual([]);
  });

  it("carries a parameter reading only when it is finite and in range", () => {
    const porchetta = body("porchetta");
    const { body: variation } = vary([at(7, { heat_c: 1e300 }), at(6, { heat_c: -500 })], {}, porchetta, cookOf("porchetta"));
    expect(variation.steps[6]!.parameters).toEqual({ heat_c: 150 });
    expect(variation.steps[5]!.parameters).toEqual({ heat_c: 260 });
    expect(variation.verify_fields).toEqual(porchetta.verify_fields);
    expect(vary([at(7, { heat_c: 300 }), at(6, { heat_c: 0 })], {}, porchetta, cookOf("porchetta")).body.steps[6]!.parameters).toEqual({ heat_c: 300 });
  });

  it("keeps the pancetta's 63 under bacon bits with no reading", () => {
    const bits = withReplacements(carbonara, replaced(cookOf("carbonara"), "pancetta", own("bacon bits", [], 70)), heats);
    const { body: variation } = vary([], {}, carbonara, bits);
    expect(variation.steps[2]!.target).toEqual({ core_c: 63, rest_minutes: 3 });
  });

  it("never goes live below the safe temperature of an added food", () => {
    const salmon = notedSalmon(45);
    const cook = withReplacements(salmon, adding(started(salmon), { ...chickenThigh, step: 6 }), heats);
    const { body: variation, kept } = vary([at(6, { core_c: 45 })], {}, salmon, cook);
    expect(variation.steps[5]!.target).toEqual({ core_c: 74, rest_minutes: 0 });
    expect(variation.verify_fields).toContain("/steps/5/target");
    expect(kept).toEqual(["Kept 74 °C at step 6: sudo.food does not publish below the safe core temperature."]);
  });

  it("raises the recipe's noted target for an added food though the cook's steps were never replayed", () => {
    const salmon = notedSalmon(45);
    const raw = adding(started(salmon), { ...chickenThigh, tags: [], step: 6 });
    expect(vary([], {}, salmon, raw).body.steps[5]!.target).toEqual({ core_c: 74, rest_minutes: 0 });
  });

  it("an added food never lowers a noted target above the standard: pork added to the rolled porchetta read at 65 °C keeps 70", () => {
    const porchetta = body("porchetta");
    const cook = withReplacements(porchetta, adding(cookOf("porchetta"), { id: "added-pork", name: "pork", tags: ["pork"], grams: 200, step: 7 }), heats);
    const { body: variation, kept } = vary([at(7, { core_c: 65 })], {}, porchetta, cook);
    expect(variation.steps[6]!.target!.core_c).toBe(70);
    expect(kept).toEqual(["Kept 70 °C at step 7: sudo.food does not publish below the safe core temperature."]);
  });

  it("holds the pancetta's 63 when it was only left out or re-weighed, under a 50 °C reading", () => {
    for (const marked of [leftOut(cookOf("carbonara"), "pancetta"), amount(cookOf("carbonara"), "pancetta", 90)]) {
      const { body: variation } = vary([at(3, { core_c: 50 })], {}, carbonara, withReplacements(carbonara, marked, heats));
      expect(variation.steps[2]!.target).toEqual({ core_c: 63, rest_minutes: 3 });
    }
  });

  it("keeps the recipe's noted target when an ingredient was only left out or re-weighed", () => {
    const salmon = notedSalmon(45);
    const target = salmon.steps[5]!.target;
    salmon.steps[5]!.ingredient_ids.push("olive-oil");
    for (const marked of [amount(started(salmon), "salmon", 816), leftOut(started(salmon), "olive-oil"), adding(started(salmon), { id: "honey", name: "honey", grams: 10, step: 6 })]) {
      const { body: variation, kept } = vary([], {}, salmon, withReplacements(salmon, marked, heats));
      expect(variation.steps[5]!.target).toEqual(target);
      expect(kept).toEqual([]);
    }
  });

  const bread = sandwichBread();
  const breadCook = (mark: (cook: Cook) => Cook, servings = 2) => withReplacements(bread, mark(started(bread, servings)), heats);

  it("carries an amount, an added line and a left-out line", () => {
    const cook = breadCook((start) => leftOut(adding(amount(start, "sugar", 80), { id: "added-honey", name: "honey", grams: 20, step: 2 }), "butter"), 4);
    const { body: variation } = vary([], {}, bread, cook);
    const sugar = bread.ingredients.find((line) => line.id === "sugar")!;
    expect(variation.ingredients.find((line) => line.id === "sugar")).toEqual({ ...sugar, grams: 40 });
    expect(variation.ingredients.at(-1)).toEqual({ id: "honey", name: "honey", tags: [], grams: 10, part: "added", role: "seasoning" });
    expect(variation.ingredients.map((line) => line.id)).toEqual(["flour", "milk", "sugar", "yeast", "honey"]);
    expect(variation.steps[1]!.ingredient_ids).toEqual(["honey"]);
    expect(JSON.stringify(variation.steps.map((step) => step.ingredient_ids))).not.toContain("butter");
  });

  it("keeps each figure to verify on its own ingredient when a line leaves", () => {
    const { body: variation } = vary([], {}, bread, breadCook((start) => leftOut(start, "butter")));
    // Butter was /ingredients/3, and yeast /ingredients/4.
    expect(variation.verify_fields).toEqual(["/ingredients/2/grams", "/ingredients/3/grams", "/steps/5/minutes"]);
    expect(variation.ingredients[3]!.id).toBe("yeast");
  });

  it("gives an added line an id of its own", () => {
    const { body: variation } = vary([], {}, bread, breadCook((start) => adding(start, { id: "added-milk", name: "Milk", grams: 20, step: 5 })));
    expect(variation.ingredients.map((line) => line.id)).toEqual(["flour", "milk", "sugar", "butter", "yeast", "milk-2"]);
    expect(variation.steps[4]!.ingredient_ids).toEqual(["butter", "milk-2"]);
  });

  it("makes a body the version schema accepts", () => {
    const cook = breadCook((start) =>
      [
        { id: "added-own", name: "мед", grams: 10, step: 2 },
        { id: "added-own-2", name: "сол", grams: 0.1 },
        { id: "added-long", name: "very ".repeat(39).trim(), grams: 5, step: 99 },
      ].reduce(adding, leftOut(amount(replaced(start, "milk", own("kefir", [], 1200)), "sugar", 160), "butter")), 8);
    const { body: variation } = variationFromCook(bread, cook, [], {});
    expect(problems(versionSchema, variation)).toEqual([]);
    // Four of the recipe's five lines, and the three added ones, each with an id of its own.
    expect(new Set(variation.ingredients.map((line) => line.id)).size).toBe(7);
  });

  it("names itself by its changes", () => {
    const changed = (start: Cook) => leftOut(adding(amount(replaced(start, "milk", own("kefir", [], 300)), "sugar", 40), { id: "added-honey", name: "honey", grams: 10, step: 2 }), "butter");
    expect(vary([], {}, bread, breadCook(changed)).body.title).toBe("White sandwich bread with kefir, honey and no butter");
    expect(vary([], {}, bread, breadCook((start) => amount(start, "sugar", 40))).body.title).toBe("White sandwich bread, a cook's way");
    expect(vary([], {}, bread, breadCook((start) => leftOut(start, "butter"))).body.title).toBe("White sandwich bread with no butter");
    const long = vary([], {}, bread, breadCook((start) => adding(start, { id: "added-x", name: "smoked ".repeat(28).trim(), grams: 5 }))).body.title;
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long.endsWith("smoked")).toBe(true);
  });
});
