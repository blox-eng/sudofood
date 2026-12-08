import { recipes } from "../generated/recipes.ts";
import type { Recipe } from "./recipe.ts";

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

    closest(id: string, limit = 3, maxDistance = 3): string[] {
      return all
        .map((recipe) => ({ id: recipe.id, distance: editDistance(id, recipe.id) }))
        .filter((candidate) => candidate.distance <= maxDistance)
        .sort((a, b) => a.distance - b.distance || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map((candidate) => candidate.id);
    },
  };
}

export const catalog = createCatalog(recipes);

// An ingredient answers to its id, its name and its tags, as whole phrases and word by word.
function searchWords(ingredient: Recipe["ingredients"][number]): Set<string> {
  const phrases = [ingredient.id, ingredient.name, ...ingredient.tags].map(normalize);
  return new Set([...phrases, ...phrases.flatMap((phrase) => phrase.split(" "))]);
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "")
    .map(singular)
    .join(" ");
}

function singular(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (/(o|ch|sh|x|ss)es$/.test(word)) return word.slice(0, -2);
  if (/[^s]s$/.test(word)) return word.slice(0, -1);
  return word;
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution = previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1);
      current.push(Math.min(previous[j]! + 1, current[j - 1]! + 1, substitution));
    }
    previous = current;
  }
  return previous[b.length]!;
}
