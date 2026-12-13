import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadLibrary } from "../scripts/gen-library.ts";
import type { Kitchen } from "../src/domain/fit.ts";
import { pantryMatches, recipeFromCook, type Replacement, replacementsFor, swapFrom, swapOnto, withReplacements } from "../src/domain/replace.ts";
import { type Cook, resolve } from "../src/domain/resolve.ts";
import { check } from "../src/domain/safety.ts";
import { problems, versionSchema } from "../src/domain/version.ts";
import { codeKind, offCredit } from "../src/domain/links.ts";
import { hottestFor, targetProblems } from "../src/domain/standards.ts";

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
const body = (id: string) => library.recipes.find((r) => r.id === id)!.body;
const everything: Kitchen = { equipment_ids: library.equipment.map((e) => e.id), pantry: [], avoided_technique_ids: [] };
const cookOf = (id: string, servings = body(id).base_servings) => {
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

describe("a suggested swap", () => {
  const carbonara = body("carbonara");
  const pork: Replacement = { from: "pantry", id: "pork", name: "Pork", tags: ["pork", "meat"], grams: 140, grade: "free-range", link_ids: ["33333333-3333-4333-8333-333333333333"] };

  it("is the replacement at the recipe's servings, with its grade and no codes", () => {
    expect(swapFrom(pork, carbonara, 4)).toEqual({ id: "pork", name: "Pork", tags: ["pork", "meat"], grade: "free-range", grams: 70, note: "Suggested from a cook." });
  });

  it("goes onto its line, and finds no line that is gone", () => {
    const swap = swapFrom(pork, carbonara, 4);
    const next = swapOnto(carbonara, "pancetta", swap);
    expect(typeof next === "string" ? [] : next.ingredients.find((line) => line.id === "pancetta")!.swaps).toEqual([swap]);
    expect(swapOnto(carbonara, "bacon", swap)).toBe("no-line");
    expect(swapOnto(body("calamari"), "calamari", { id: "frozen-calamari", name: "Frozen calamari" })).toBe("taken");
    expect(carbonara.ingredients.find((line) => line.id === "pancetta")!.swaps).toBeUndefined();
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
