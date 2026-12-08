import { recipes } from "../generated/recipes.ts";
import type { Recipe } from "./recipe.ts";

export function createCatalog(all: readonly Recipe[]) {
  return {
    all,
    get: (id: string): Recipe | undefined => all.find((recipe) => recipe.id === id),
  };
}

export const catalog = createCatalog(recipes);
