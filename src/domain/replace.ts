import type { Catalog, Kitchen } from "./fit.ts";
import type { Cook } from "./resolve.ts";
import { hottestFor } from "./standards.ts";
import type { Ingredient, RecipeSwap, Version } from "./version.ts";

const maxTitle = 200;

// What stands in for a recipe line in one cook: one of the recipe's swaps, a kind from the pantry, or
// the cook's own words. A pantry replacement's id is the kind's id; never the pantry item's codes.
export type Replacement = {
  from: "swap" | "pantry" | "own";
  id: string;
  name: string;
  tags: string[];
  grams: number;
  grade?: string;
  link_ids?: string[];
};

export type PantryMatch = { match: "have" } | { match: "swap"; swap_id: string } | { match: "can-replace"; ingredient_id: string };

type PantryItem = Kitchen["pantry"][number];

const kindsTagged = (tags: string[], catalog: Pick<Catalog, "ingredients">): Ingredient[] => catalog.ingredients.filter((kind) => tags.includes(kind.id));
const held = (pantry: PantryItem[], kindId: string | undefined) => kindId !== undefined && pantry.some((item) => item.ingredient_id === kindId);

// What the pantry holds for each line, by the spec's rules 1 to 5 (§2); a line it holds nothing for is absent.
export function pantryMatches(version: Pick<Version, "ingredients">, pantry: PantryItem[], catalog: Pick<Catalog, "ingredients">): Record<string, PantryMatch> {
  const matches: Record<string, PantryMatch> = {};
  for (const line of version.ingredients) {
    const swaps = (line.swaps ?? []).map((swap) => ({ swap, kind: kindsTagged(swap.tags ?? [], catalog)[0]?.id }));
    const kinds = kindsTagged(line.tags, catalog);
    const graded = swaps.find(({ swap, kind }) => swap.grade !== undefined && pantry.some((item) => item.ingredient_id === kind && item.grade === swap.grade));
    const anyGrade = swaps.find(({ kind }) => held(pantry, kind));
    const kind = kinds.find((one) => held(pantry, one.id));
    if (graded) matches[line.id] = { match: "swap", swap_id: graded.swap.id };
    else if (kind !== undefined && kind.id === line.id) matches[line.id] = { match: "have" };
    else if (anyGrade) matches[line.id] = { match: "swap", swap_id: anyGrade.swap.id };
    else if (kind !== undefined) matches[line.id] = { match: "can-replace", ingredient_id: kind.id };
  }
  return matches;
}

// The offers for one line (spec §3.1): the recipe's own swaps, then each pantry kind the line's tags or
// links share. Grams are the line's as given: base servings for a version, the cook's for a cook body.
export function replacementsFor(version: Pick<Version, "ingredients">, lineId: string, pantry: PantryItem[], catalog: Pick<Catalog, "ingredients">): Replacement[] {
  const line = version.ingredients.find((one) => one.id === lineId);
  if (line === undefined) return [];
  const swaps: Replacement[] = (line.swaps ?? []).map((swap) => ({
    from: "swap",
    id: swap.id,
    name: swap.name,
    tags: swap.tags ?? [],
    ...(swap.grade !== undefined && { grade: swap.grade }),
    grams: swap.grams ?? line.grams ?? 0,
  }));
  const links = new Set([...(line.link_ids ?? []), ...(line.swaps ?? []).flatMap((swap) => swap.link_ids ?? [])]);
  const tagged = new Set(kindsTagged(line.tags, catalog).map((kind) => kind.id));
  const pantryKinds: Replacement[] = [];
  for (const item of pantry) {
    const kind = catalog.ingredients.find((one) => one.id === item.ingredient_id);
    const shares = tagged.has(item.ingredient_id) || (item.link_ids ?? []).some((id) => links.has(id));
    if (kind === undefined || !shares || pantryKinds.some((offer) => offer.id === kind.id)) continue;
    pantryKinds.push({ from: "pantry", id: kind.id, name: kind.name, tags: kind.tags, ...(item.grade !== undefined && { grade: item.grade }), grams: line.grams ?? 0 });
  }
  return [...swaps, ...pantryKinds];
}

const wholeGrams = (grams: number) => `${Math.round(grams)} g`;

// The cook's steps with every line's replacement applied again from the recipe's own targets: a use
// note on each step of the line, and on the step that holds the line's target (the one targetProblems
// reads), a target raised for a hotter food or a warning for a food with no known standard.
export function withReplacements(version: Version, cook: Cook): Cook {
  const steps = cook.steps.map((step, n) => {
    const { replacement_notes: _, target: __, ...rest } = step;
    const own = version.steps[n]?.target;
    return { ...rest, ...(own !== undefined && { target: { ...own } }) } as Cook["steps"][number];
  });
  const notes: string[][] = steps.map(() => []);
  for (const line of cook.ingredients) {
    const replacement = line.replacement;
    if (replacement === undefined) continue;
    steps.forEach((step, n) => {
      if (step.ingredient_ids.includes(line.id)) notes[n]!.push(`Use ${replacement.name} in place of ${line.name}, ${wholeGrams(replacement.grams)}.`);
    });
    const at = steps.findIndex((step) => step.target !== undefined && step.ingredient_ids.includes(line.id));
    if (at < 0 || hottestFor(line.tags, line.name) === null) continue;
    const step = steps[at]!;
    const standard = hottestFor(replacement.tags, replacement.name);
    if (standard === null) {
      notes[at]!.push(`sudo.food has no safe temperature for ${replacement.name}; check it before you serve.`);
    } else if (standard.core_c > step.target!.core_c) {
      notes[at]!.push(`raised from ${version.steps[at]!.target!.core_c} °C for ${replacement.name}`);
      step.target = { ...step.target!, core_c: standard.core_c };
    }
  }
  return { ...cook, steps: steps.map((step, n) => (notes[n]!.length > 0 ? { ...step, replacement_notes: notes[n] } : step)) };
}

const listed = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

// The cook as a recipe of its own (spec §4.2): the version it started from, at its base servings, with
// each replaced line written as its replacement and every raised target kept, its path in verify_fields.
export function recipeFromCook(version: Version, cook: Cook, title?: string): Version {
  const scaleBack = (grams: number) => Math.round((grams * version.base_servings * 10) / cook.servings) / 10;
  const taken = new Set(version.ingredients.map((line) => line.id));
  const renamed = new Map<string, string>();
  const replacements = cook.ingredients.flatMap((line) => (line.replacement ? [line.replacement] : []));
  const ingredients = version.ingredients.map((line) => {
    const replacement = cook.ingredients.find((one) => one.id === line.id)?.replacement;
    if (replacement === undefined) return line;
    let id = replacement.id;
    for (let n = 2; taken.has(id) && id !== line.id; n++) id = `${replacement.id}-${n}`;
    taken.add(id);
    renamed.set(line.id, id);
    return {
      id,
      name: replacement.name,
      tags: replacement.tags,
      grams: scaleBack(replacement.grams),
      part: line.part,
      role: line.role,
      ...(replacement.from === "own" && replacement.link_ids !== undefined && { link_ids: replacement.link_ids }),
    };
  });
  const verify = new Set(version.verify_fields);
  const steps = version.steps.map((step, n) => {
    const target = cook.steps[n]?.target;
    const raised = target !== undefined && step.target !== undefined && target.core_c > step.target.core_c;
    if (raised) verify.add(`/steps/${n}/target`);
    return {
      ...step,
      ingredient_ids: step.ingredient_ids.map((id) => renamed.get(id) ?? id),
      ...(raised && { target: { ...step.target!, core_c: target.core_c } }),
    };
  });
  return {
    ...version,
    title: title ?? defaultTitle(`${version.title} with ${listed(replacements.map((one) => one.name))}`),
    main: renamed.get(version.main) ?? version.main,
    verify_fields: [...verify],
    ingredients,
    steps,
  };
}

function defaultTitle(title: string): string {
  if (title.length <= maxTitle) return title;
  const cut = title.slice(0, maxTitle + 1);
  return cut.slice(0, cut.lastIndexOf(" ")).trimEnd();
}

// A cook's replacement as a swap of the recipe (spec §5.2): at the recipe's base servings, its kind's
// tags and grade, and no codes, which may be the cook's own.
export function swapFrom(replacement: Replacement, version: Pick<Version, "base_servings">, cookServings: number): RecipeSwap {
  return {
    id: replacement.id,
    name: replacement.name,
    tags: replacement.tags,
    ...(replacement.grade !== undefined && { grade: replacement.grade }),
    grams: Math.round((replacement.grams * version.base_servings * 10) / cookServings) / 10,
    note: "Suggested from a cook.",
  };
}

// The version with the swap on its line, or "no-line" when the version no longer has the line.
export function swapOnto(version: Version, lineId: string, swap: RecipeSwap): Version | "no-line" {
  if (!version.ingredients.some((line) => line.id === lineId)) return "no-line";
  return {
    ...version,
    ingredients: version.ingredients.map((line) =>
      line.id === lineId ? { ...line, swaps: [...(line.swaps ?? []).filter((one) => one.id !== swap.id), swap] } : line,
    ),
  };
}
