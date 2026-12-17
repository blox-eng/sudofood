import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import standardsData from "../data/standards.json";
import { genLibrary, loadLibrary } from "../scripts/gen-library.ts";
import { belowStandard, targetProblems } from "../src/domain/standards.ts";
import {
  capabilitySchema,
  equipmentSchema,
  ingredientSchema,
  parameterRangeProblems,
  problems,
  swapGradeProblems,
  techniqueSchema,
  type Version,
  versionSchema,
} from "../src/domain/version.ts";

const root = join(import.meta.dirname, "..");
const library = loadLibrary(join(root, "library"));
const recipe = (id: string) => {
  const found = library.recipes.find((r) => r.id === id);
  if (!found) throw new Error(`no recipe ${id}`);
  return found;
};
const technique = (id: string) => library.techniques.find((t) => t.id === id);


describe("the starter library", () => {
  it("passes its schemas", () => {
    for (const r of library.recipes) expect(problems(versionSchema, r.body), r.id).toEqual([]);
    for (const t of library.techniques) expect(problems(techniqueSchema, t), t.id).toEqual([]);
    for (const e of library.equipment) expect(problems(equipmentSchema, e), e.id).toEqual([]);
    for (const c of library.capabilities) expect(problems(capabilitySchema, c), c.id).toEqual([]);
    for (const i of library.ingredients) expect(problems(ingredientSchema, i), i.id).toEqual([]);
  });

  it("names only techniques, equipment, capabilities and ingredients that exist", () => {
    const capabilities = new Set(library.capabilities.map((c) => c.id));
    const equipment = new Set(library.equipment.map((e) => e.id));
    const catalogIngredients = new Set(library.ingredients.map((i) => i.id));
    for (const t of library.techniques) {
      for (const need of t.needs) expect(capabilities, `${t.id} needs ${need}`).toContain(need);
      for (const id of Object.keys(t.grade_hints)) expect(catalogIngredients, `${t.id} hint for ${id}`).toContain(id);
    }
    for (const e of library.equipment) {
      for (const c of e.capability_ids) expect(capabilities, `${e.id} has ${c}`).toContain(c);
    }
    for (const r of library.recipes) {
      const own = new Set(r.body.ingredients.map((i) => i.id));
      expect(own, `${r.id} main`).toContain(r.body.main);
      r.body.steps.forEach((step, n) => {
        const where = `${r.id} step ${n + 1}`;
        const t = technique(step.technique);
        expect(t, `${where} technique ${step.technique}`).toBeDefined();
        for (const e of step.equipment_ids) expect(equipment, `${where} equipment ${e}`).toContain(e);
        for (const i of step.ingredient_ids) expect(own, `${where} ingredient ${i}`).toContain(i);
        for (const p of Object.keys(step.parameters ?? {})) {
          expect(Object.keys(t?.parameters ?? {}), `${where} parameter ${p}`).toContain(p);
        }
      });
      for (const i of r.body.ingredients.filter((i) => i.min_grade !== undefined)) {
        const scales = library.ingredients.filter((c) => i.tags.includes(c.id)).flatMap((c) => c.grade_scale);
        expect(scales, `${r.id} ${i.id} min_grade`).toContain(i.min_grade);
      }
    }
  });

  it("holds five published recipes and the smash burger as a draft, each with a main, and a part and a role on every ingredient", () => {
    const ids = (status: string) => library.recipes.filter((r) => r.status === status).map((r) => r.id);
    expect(ids("published")).toEqual(["calamari", "carbonara", "doner", "porchetta", "salmon"]);
    expect(ids("draft")).toEqual(["smash-burger"]);
    for (const r of library.recipes) {
      expect(r.body.main, r.id).toBeTruthy();
      for (const i of r.body.ingredients) {
        expect(i.part, `${r.id} ${i.id}`).toBeTruthy();
        expect(i.role, `${r.id} ${i.id}`).toBeTruthy();
      }
    }
  });

  it("lists what each heating step heats", () => {
    for (const t of library.techniques) expect(typeof t.heats, t.id).toBe("boolean");
    expect(library.techniques.filter((t) => t.heats).map((t) => t.id)).toEqual(
      expect.arrayContaining(["boil", "deep-fry", "grill", "pan-fry", "roast", "sear"]),
    );
    for (const r of library.recipes) {
      r.body.steps.forEach((step, n) => {
        if (technique(step.technique)?.heats) expect(step.ingredient_ids, `${r.id} step ${n + 1} (${step.technique})`).not.toEqual([]);
      });
    }
  });

  it("states a target at the last step that heats a food with a safe core temperature", () => {
    for (const r of library.recipes) expect(targetProblems(r.body, (id) => technique(id)!.heats), r.id).toEqual([]);
  });

  it("lists every estimate in verify_fields: targets, roles, grams and minutes", () => {
    for (const r of library.recipes) {
      const listed = new Set(r.body.verify_fields);
      const want: string[] = ["/total_minutes"];
      r.body.ingredients.forEach((i, n) => {
        want.push(`/ingredients/${n}/role`);
        if (i.grams !== undefined) want.push(`/ingredients/${n}/grams`);
      });
      r.body.steps.forEach((step, n) => {
        if (step.target) want.push(`/steps/${n}/target`);
        if (step.minutes !== undefined) want.push(`/steps/${n}/minutes`);
      });
      for (const pointer of want) expect(listed, `${r.id} ${pointer}`).toContain(pointer);
    }
  });

  it("flags the draft's method as not yet cooked: every step's text, done_when and checkpoint", () => {
    for (const r of library.recipes.filter((r) => r.status === "draft")) {
      const listed = new Set(r.body.verify_fields);
      r.body.steps.forEach((step, n) => {
        expect(listed, `${r.id} step ${n + 1} text`).toContain(`/steps/${n}/text`);
        if (step.done_when !== undefined) expect(listed, `${r.id} step ${n + 1} done_when`).toContain(`/steps/${n}/done_when`);
        if (step.checkpoint !== undefined) expect(listed, `${r.id} step ${n + 1} checkpoint`).toContain(`/steps/${n}/checkpoint`);
      });
    }
  });

  it("flags every capability, piece of equipment and technique as not yet verified", () => {
    for (const c of library.capabilities) expect(c.verify, c.id).toBe(true);
    for (const e of library.equipment) expect(e.verify, e.id).toBe(true);
    for (const t of library.techniques) expect(t.verify, t.id).toBe(true);
  });

  it("measures the porchetta's core where it is read: 70 °C, since the rolled surface ends up inside", () => {
    const steps = recipe("porchetta").body.steps;
    expect(steps.find((s) => s.technique === "crackle")?.target).toBeUndefined();
    const roast = steps.findIndex((s) => s.technique === "roast");
    expect(steps[roast]?.target).toMatchObject({ core_c: 70, note: expect.stringMatching(/rolled/) });
    expect(recipe("porchetta").body.verify_fields).toContain(`/steps/${roast}/target`);
  });

  it("fries the calamari to the fish and shellfish standard", () => {
    const fish = standardsData.standards.find((s) => s.id === "fish");
    expect(fish?.names).toEqual(expect.arrayContaining(["squid", "seafood"]));
    const fry = recipe("calamari").body.steps.find((s) => s.technique === "deep-fry" && s.ingredient_ids.includes("calamari"));
    expect(fry?.target).toMatchObject({ core_c: fish?.core_c });
  });

  it("says what the techniques do without contradicting a target or the chemistry", () => {
    expect(technique("sear")?.failure_modes.map((m) => m.fix).join(" ")).not.toMatch(/only until the outside browns/);
    expect(technique("sear")?.failure_modes.find((m) => m.id === "overcooked")?.fix).toMatch(/target/);
    expect(technique("soak")?.principle).not.toMatch(/less acidic/);
    expect(technique("soak")?.principle).toMatch(/baking soda/i);
  });

  it("grills the salmon with high direct heat and roasts the porchetta to a core reading", () => {
    const needs = (recipeId: string, techniqueId: string) =>
      recipe(recipeId).body.steps.filter((s) => s.technique === techniqueId).map((s) => technique(s.technique)?.needs);
    expect(needs("salmon", "grill")).toEqual([expect.arrayContaining(["high-direct-heat"])]);
    expect(needs("porchetta", "roast")).toEqual([expect.arrayContaining(["core-reading"])]);
  });

  it("carries the carbonara's grade hint for eggs", () => {
    const eggs = recipe("carbonara").body.ingredients.filter((i) => i.tags.includes("egg"));
    expect(eggs.map((i) => i.min_grade)).toEqual(["free-range", "free-range"]);
    expect(technique("emulsify")?.grade_hints.egg).toMatch(/^Supermarket eggs: the sauce sets faster/);
  });
});

describe("the target rule every recipe meets: the library, a draft and a publish", () => {
  const heats = (id: string) => ["sear", "roast"].includes(id);
  const chicken = { id: "thigh", name: "Chicken thigh", tags: ["chicken"], part: "main", role: "main" as const };
  const step = (technique: string, target?: { core_c: number; rest_minutes: number; note?: string }) => ({
    label: technique,
    text: "x",
    technique,
    equipment_ids: [],
    ingredient_ids: ["thigh"],
    ...(target && { target }),
  });
  const body = (...steps: ReturnType<typeof step>[]) => ({ ingredients: [chicken], steps });

  it("asks a target of a step that heats chicken and none follows", () => {
    expect(targetProblems(body(step("sear")), heats)).toEqual([
      "Step 1 (sear) heats chicken and states no target: add the core temperature it must reach, at least 74 °C (USDA).",
    ]);
  });

  it("asks a note of a target under the standard", () => {
    expect(targetProblems(body(step("sear", { core_c: 50, rest_minutes: 0 })), heats)).toEqual([
      "Step 1 (sear) aims at 50 °C, under the USDA 74 °C for chicken: say why in target.note.",
    ]);
    expect(targetProblems(body(step("sear", { core_c: 50, rest_minutes: 0, note: "rare by choice" })), heats)).toEqual([]);
    expect(targetProblems(body(step("sear", { core_c: 74, rest_minutes: 0 })), heats)).toEqual([]);
  });

  it("asks it only of the last step that heats the food, and never of a step that does not heat", () => {
    expect(targetProblems(body(step("sear"), step("roast", { core_c: 74, rest_minutes: 0 })), heats)).toEqual([]);
    expect(targetProblems(body(step("sear", { core_c: 74, rest_minutes: 0 }), step("marinate")), heats)).toEqual([]);
    expect(targetProblems({ ingredients: [{ ...chicken, name: "Parsnip", tags: ["parsnip"] }], steps: [step("sear")] }, heats)).toEqual([]);
  });
});

describe("the safety standards", () => {
  it("hold core temperatures in °C, converted once and rounded up", () => {
    const table: Record<string, number> = { fish: 63, egg: 72, pork: 63, poultry: 74, "ground meat": 72 };
    for (const [kind, core] of Object.entries(table)) {
      const standard = standardsData.standards.find((s) => s.names.includes(kind));
      expect(standard?.core_c, kind).toBe(core);
    }
    for (const s of standardsData.standards) expect(s, s.id).not.toHaveProperty("core_f");
  });

  it("render the recipe's note for a target below the standard", () => {
    const combine = recipe("carbonara").body.steps.find((s) => s.technique === "emulsify");
    expect(combine?.target).toBeDefined();
    expect(belowStandard(combine!.target!, ["eggs", "egg"])).toBe("eggs set at about 65 °C, below the USDA 72 °C");
    expect(belowStandard({ core_c: 74, rest_minutes: 0 }, ["chicken"])).toBeNull();
    expect(belowStandard({ core_c: 50, rest_minutes: 0 }, ["parsnip"])).toBeNull();
  });
});

describe("a technique parameter", () => {
  const sear = technique("sear")!;
  const withParameter = (parameter: Record<string, unknown>) => ({ ...sear, parameters: { time: { description: "How long it holds.", ...parameter } } });

  it("takes the units °C, min, h, %, g, ml and bar, with a usual range", () => {
    expect(problems(techniqueSchema, withParameter({ unit: "h", min: 2, max: 3 }))).toEqual([]);
    for (const unit of ["°C", "min", "h", "%", "g", "ml", "bar"]) expect(problems(techniqueSchema, withParameter({ unit })), unit).toEqual([]);
    expect(problems(techniqueSchema, withParameter({ unit: "furlongs" }))).not.toEqual([]);
    expect(problems(techniqueSchema, withParameter({ unit: "h", min: "2" }))).not.toEqual([]);
  });

  it("is refused when its min is above its max", () => {
    const found = parameterRangeProblems(withParameter({ unit: "h", min: 5, max: 2 }));
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("time");
    expect(parameterRangeProblems(withParameter({ unit: "h", min: 2, max: 3 }))).toEqual([]);
    expect(parameterRangeProblems(sear)).toEqual([]);
  });
});

describe("the library migration", () => {
  it("is the generator's output, the same on every run", () => {
    const sql = genLibrary(join(root, "library"));
    expect(genLibrary(join(root, "library"))).toBe(sql);
    expect(readFileSync(join(root, "supabase", "migrations", "0014_starter_library.sql"), "utf8")).toBe(sql);
  });

  it("inserts versions that never overwrite a stored one, the draft as a draft", () => {
    const sql = genLibrary(join(root, "library"));
    const lines = sql.split("\n");
    const versions = lines.filter((line) => line.startsWith("insert into public.recipe_versions"));
    expect(versions).toHaveLength(6);
    for (const line of versions) expect(line).toMatch(/on conflict do nothing;$/);
    const published = versions.filter((line) => line.includes(", 1, 'published', "));
    expect(published.map((line) => line.match(/values \('([a-z-]+)'/)?.[1])).toEqual(["calamari", "carbonara", "doner", "porchetta", "salmon"]);
    expect(versions.find((line) => line.includes("('smash-burger', 1, 'draft', "))).toBeDefined();
    expect(lines.find((line) => line.startsWith("insert into public.recipes ") && line.includes("'smash-burger'"))).toContain("'draft'");
  });

  it("writes each verify flag", () => {
    const lines = genLibrary(join(root, "library")).split("\n");
    const row = (table: string, id: string) => lines.find((line) => line.startsWith(`insert into public.${table} (`) && line.includes(`values ('${id}', `));
    for (const c of library.capabilities) expect(row("capabilities", c.id), c.id).toMatch(new RegExp(`^insert into public\\.capabilities \\(id, name, ask, verify\\) .*, ${c.verify}\\) on conflict`));
    for (const e of library.equipment) expect(row("equipment", e.id), e.id).toMatch(new RegExp(`\\(id, name, capability_ids, basic, verify, status\\) .*, ${e.basic}, ${e.verify}, 'published'\\)`));
    for (const t of library.techniques) expect(row("techniques", t.id), t.id).toMatch(new RegExp(`, verify, status\\) .*, ${t.verify}, 'published'\\)`));
  });
});

describe("a swap names its kind and grade", () => {
  const kinds = new Set(library.ingredients.map((i) => i.id));

  it("every swap of every library recipe has tags holding a catalog ingredient id", () => {
    for (const r of library.recipes)
      for (const line of r.body.ingredients)
        for (const swap of line.swaps ?? []) expect(swap.tags?.some((tag) => kinds.has(tag)), `${r.id} ${swap.id}`).toBe(true);
  });

  it("the calamari swap is squid, frozen", () => {
    const swap = recipe("calamari").body.ingredients.flatMap((line) => line.swaps ?? []).find((s) => s.id === "frozen-calamari");
    expect(swap?.tags).toContain("squid");
    expect(swap?.grade).toBe("frozen");
  });

  it("a swap grade must be on its kind's scale", () => {
    const body = structuredClone(recipe("calamari").body) as Version;
    body.ingredients[0]!.swaps![0]!.grade = "thawed";
    expect(swapGradeProblems(body, library.ingredients)).toEqual(["/ingredients/0/swaps/0/grade: 'thawed' is not on squid's scale (frozen, fresh)"]);
    expect(swapGradeProblems(recipe("calamari").body, library.ingredients)).toEqual([]);
  });
});
