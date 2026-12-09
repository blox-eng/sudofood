export const servingsMessage = "Servings must be between 1 and 100.";

export class ServingsError extends Error {
  constructor() {
    super(servingsMessage);
  }
}

export type ScaledWeight = { id: string; grams_exact: number | null; grams: number | null };

export type ScaledIngredient = ScaledWeight & { pct: number | null; swaps: ScaledWeight[] };

export type Scaled = { serves: number; ingredients: ScaledIngredient[] };

// What scaling reads of a recipe: the bundled catalog's recipes and library versions alike.
type Weighed = {
  base_servings: number;
  main: string;
  ingredients: { id: string; grams?: number; swaps?: { id: string; grams?: number }[] }[];
};

export function scale(recipe: Weighed, serves: number): Scaled {
  if (!Number.isInteger(serves) || serves < 1 || serves > 100) throw new ServingsError();

  const weigh = (id: string, grams: number | undefined): ScaledWeight => {
    if (grams === undefined) return { id, grams_exact: null, grams: null };
    const exact = (grams * serves) / recipe.base_servings;
    return { id, grams_exact: exact, grams: forDisplay(exact) };
  };
  const mainGrams = recipe.ingredients.find((ingredient) => ingredient.id === recipe.main)?.grams;

  return {
    serves,
    ingredients: recipe.ingredients.map((ingredient) => ({
      ...weigh(ingredient.id, ingredient.grams),
      pct: ingredient.grams === undefined || mainGrams === undefined ? null : percent((ingredient.grams / mainGrams) * 100),
      swaps: (ingredient.swaps ?? []).map((swap) => weigh(swap.id, swap.grams)),
    })),
  };
}

export function forDisplay(grams: number): number {
  if (grams < 0.1) return trace(grams);
  return roundTo(grams, grams < 10 ? 1 : 0);
}

function percent(pct: number): number {
  return pct < 0.1 ? trace(pct) : roundTo(pct, 1);
}

// A trace amount keeps two decimals and never reads as 0: the recipe calls for some.
function trace(value: number): number {
  return Math.max(0.01, roundTo(value, 2));
}

// Tidies floating-point error first, so 1.35 stored as 1.3499999999999999 still rounds up.
function roundTo(value: number, places: number): number {
  const factor = 10 ** places;
  return Math.round(Number((value * factor).toPrecision(12))) / factor;
}
