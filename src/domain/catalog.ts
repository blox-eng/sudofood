import { recipes } from "../generated/recipes.ts";
import type { Recipe } from "./recipe.ts";
import { closest, normalize } from "./text.ts";

export type Search = { maxTotal?: number; terms?: string[] };

// "all": every recipe uses every term. "partial": none did, so these use at least one, most matches first.
export type Found = { recipes: Recipe[]; match: "all" | "partial"; unmatched: string[] };

export function createCatalog(all: readonly Recipe[]) {
  const words = new Map(all.map((recipe) => [recipe.id, recipe.ingredients.map(searchWords)]));

  return {
    all,
    get: (id: string): Recipe | undefined => all.find((recipe) => recipe.id === id),

    find({ maxTotal, terms = [] }: Search): Found {
      const wanted = terms.map((term) => ({ term: term.trim(), key: normalize(term) })).filter(({ key }) => key !== "");
      const published = all.filter((recipe) => recipe.status === "published");
      const uses = (recipe: Recipe, key: string) => words.get(recipe.id)!.some((ingredient) => ingredient.has(key));
      const unmatched = wanted.filter(({ key }) => !published.some((recipe) => uses(recipe, key))).map(({ term }) => term);

      const ranked = published
        .filter((recipe) => maxTotal === undefined || recipe.total_minutes <= maxTotal)
        .map((recipe) => ({ recipe, matched: wanted.filter(({ key }) => uses(recipe, key)).length }));
      const full = ranked.filter(({ matched }) => matched === wanted.length).map(({ recipe }) => recipe);
      if (full.length > 0 || wanted.length === 0) return { recipes: full, match: "all", unmatched };

      const partial = ranked.filter(({ matched }) => matched > 0).sort((a, b) => b.matched - a.matched);
      return { recipes: partial.map(({ recipe }) => recipe), match: "partial", unmatched };
    },

    closest(id: string): string[] {
      return closest(id, all.map((recipe) => recipe.id));
    },
  };
}

export const catalog = createCatalog(recipes);

// An ingredient answers to its id, its name and its tags, as whole phrases and word by word.
function searchWords(ingredient: Recipe["ingredients"][number]): Set<string> {
  const phrases = [ingredient.id, ingredient.name, ...ingredient.tags].map(normalize);
  return new Set([...phrases, ...phrases.flatMap((phrase) => phrase.split(" "))]);
}
