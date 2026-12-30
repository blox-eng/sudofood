import { type Catalog, fit, type Kitchen, match, type Missing, type Swap, unknownIds } from "./fit.ts";
import { pantryMatches, type Replacement, replacementsFor, withReplacements } from "./replace.ts";
import { check } from "./safety.ts";
import { scale } from "./scale.ts";
import { problems, type Version, versionSchema, wellFormed } from "./version.ts";

// One recipe version resolved for one kitchen and a number of servings: its own copy of the steps
// and the weights, every swap with its reason, and the notes the cook should read.
export type Cook = Omit<Version, "base_servings" | "steps" | "ingredients"> & {
  // left_out: the cook leaves the recipe's line out. added: the cook's own line, and the step it goes in, from 1.
  ingredients: (Version["ingredients"][number] & { replacement?: Replacement; left_out?: true; added?: { step?: number } })[];
  steps: (Version["steps"][number] & { notes?: string[]; replacement_notes?: string[] })[];
  servings: number;
  swaps: Swap[];
  notes: string[];
};

export type Alternative = { id: string; title: string; total_minutes: number };

export type Refusal = { ok: false; missing: Missing[]; alternatives: Alternative[] };

export function resolve(
  version: Version,
  kitchen: Kitchen | null,
  servings: number,
  catalog: Catalog,
): { ok: true; cook: Cook } | Refusal {
  wellFormed(version);
  const ingredients = scaledIngredients(version, servings);
  const matched = kitchen ? match(version, kitchen, catalog) : null;
  const missing = matched?.missing ?? unknownIds(version, catalog);
  if (missing.length > 0) return { ok: false, missing, alternatives: kitchen ? alternatives(version, kitchen, catalog) : [] };

  const { base_servings: _, ...body } = version;
  // A line whose swap the pantry holds starts with that swap as its replacement (spec §2, rules 1 and 3).
  const matches = kitchen ? pantryMatches(version, kitchen.pantry, catalog) : {};
  const started: Cook = {
    ...body,
    servings,
    ingredients: ingredients.map((line) => {
      const found = matches[line.id];
      if (found?.match !== "swap") return line;
      const replacement = replacementsFor({ ingredients }, line.id, [], catalog).find((offer) => offer.id === found.swap_id);
      return replacement === undefined ? line : { ...line, replacement };
    }),
    steps: version.steps.map((step, n) => {
      if (!matched) return step;
      const notes = matched.notes[n]!;
      return { ...step, equipment_ids: matched.equipment_ids[n]!, ...(notes.length > 0 && { notes }) };
    }),
    swaps: matched?.swaps ?? [],
    notes: kitchen ? gradeNotes(version, kitchen, catalog) : ["No kitchen saved: cooking as written."],
  };
  const cook = withReplacements(version, started, (technique) => catalog.techniques.find((t) => t.id === technique)?.heats ?? true);
  check(version, cook, kitchen, catalog);
  return { ok: true, cook };
}

// The recipe's ingredients and their swaps with exact grams for these servings.
export function scaledIngredients(version: Version, servings: number): Version["ingredients"] {
  const weights = scale(version, servings).ingredients;
  return version.ingredients.map((ingredient, n) => {
    const { grams_exact, swaps } = weights[n]!;
    return {
      ...ingredient,
      ...(grams_exact !== null && { grams: grams_exact }),
      ...(ingredient.swaps && {
        swaps: ingredient.swaps.map((swap, k) => {
          const exact = swaps[k]!.grams_exact;
          return { ...swap, ...(exact !== null && { grams: exact }) };
        }),
      }),
    };
  });
}

// Up to two published recipes that fit the kitchen: the same main ingredient first, then the quickest.
// A cook-written recipe's address and title are its author's words, so it is never offered.
function alternatives(version: Version, kitchen: Kitchen, catalog: Catalog): Alternative[] {
  return catalog.recipes
    .filter((r) => r.status === "published" && !r.written_by_cook && r.body !== version && problems(versionSchema, r.body).length === 0 && fit(r.body, kitchen, catalog).fit !== "missing")
    .sort((a, b) => Number(b.body.main === version.main) - Number(a.body.main === version.main) || a.body.total_minutes - b.body.total_minutes)
    .slice(0, 2)
    .map((r) => ({ id: r.id, title: r.body.title, total_minutes: r.body.total_minutes }));
}

// A pantry grade below the recipe's min_grade never changes a step; it adds the hint of each
// technique that heats or handles that ingredient.
function gradeNotes(version: Version, kitchen: Kitchen, catalog: Catalog): string[] {
  const notes = new Set<string>();
  for (const ingredient of version.ingredients) {
    if (ingredient.min_grade === undefined) continue;
    for (const kind of catalog.ingredients.filter((c) => ingredient.tags.includes(c.id))) {
      const wanted = kind.grade_scale.indexOf(ingredient.min_grade);
      const had = kitchen.pantry.find((p) => p.ingredient_id === kind.id)?.grade;
      const rank = had === undefined ? -1 : kind.grade_scale.indexOf(had);
      if (wanted < 0 || rank < 0 || rank >= wanted) continue;
      for (const step of version.steps.filter((s) => s.ingredient_ids.includes(ingredient.id))) {
        const hint = catalog.techniques.find((t) => t.id === step.technique)?.grade_hints[kind.id];
        if (hint) notes.add(hint);
      }
    }
  }
  return [...notes];
}
