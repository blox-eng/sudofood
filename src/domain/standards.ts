import data from "../../data/standards.json";
import { normalize } from "./text.ts";
import type { Target, Version } from "./version.ts";

export type Standard = (typeof data.standards)[number];

// Hottest first, so a food that matches two standards shows the safer one first.
export const standards: Standard[] = [...data.standards].sort((a, b) => b.core_c - a.core_c);

// An exact name wins ("ground beef"); otherwise every standard named inside the words asked for.
export function findStandards(food: string): Standard[] {
  const asked = normalize(food);
  if (asked === "") return standards;
  const exact = standards.filter((standard) => standard.names.some((name) => normalize(name) === asked));
  if (exact.length > 0) return exact;
  return standards.filter((standard) => standard.names.some((name) => ` ${asked} `.includes(` ${normalize(name)} `)));
}

// Words that name a thing made with a food, not the food: "beef stock" and "burger buns" have no core
// temperature to reach.
const notTheFood = ["stock", "broth", "bouillon", "bun"];

// Each standard findStandards finds for the words, with the name of it they hold.
function foodsIn(words: string): { standard: Standard; name: string }[] {
  const asked = normalize(words);
  if (asked === "" || asked.split(" ").some((word) => notTheFood.includes(word))) return [];
  return findStandards(words).map((standard) => ({
    standard,
    name: standard.names.map(normalize).find((name) => name === asked || ` ${asked} `.includes(` ${name} `))!,
  }));
}

// The hottest standard a food's tags or name match, matched as targetProblems matches; null for none.
export function hottestFor(tags: string[], name: string): Standard | null {
  const found = [...tags, name].flatMap(foodsIn).map((food) => food.standard);
  return found.reduce<Standard | null>((hottest, standard) => (hottest === null || standard.core_c > hottest.core_c ? standard : hottest), null);
}

// The note a cook sees when a step's target is under the hottest standard of the food it heats
// (named by the food's tags), such as "eggs set at about 65 °C, below the USDA 72 °C"; else null.
export function belowStandard(target: Target, tags: string[]): string | null {
  const hottest = standards.find((standard) => standard.names.some((name) => tags.includes(name)));
  if (!hottest || target.core_c >= hottest.core_c) return null;
  return `${target.note ?? `${target.core_c} °C`}, below the ${hottest.authority} ${hottest.core_c} °C`;
}

// The target rule every recipe meets, in the library, in a draft and at publish: the last step that
// heats a food with a safe core temperature states the target the food must reach, and a target under
// the standard says why in its note. One line per step that breaks it.
export function targetProblems(version: Pick<Version, "ingredients" | "steps">, heats: (technique: string) => boolean): string[] {
  const problems: string[] = [];
  version.steps.forEach((step, n) => {
    if (!heats(step.technique)) return;
    const later = version.steps.slice(n + 1).filter((other) => heats(other.technique));
    const found = version.ingredients
      .filter((ingredient) => step.ingredient_ids.includes(ingredient.id) && !later.some((other) => other.ingredient_ids.includes(ingredient.id)))
      .flatMap((ingredient) => [...ingredient.tags, ingredient.name].flatMap(foodsIn));
    if (found.length === 0) return;
    const hottest = found.reduce((a, b) => (b.standard.core_c > a.standard.core_c ? b : a)).standard;
    const foods = [...new Set(found.map((food) => food.name))].join(", ");
    const where = `Step ${n + 1} (${step.technique})`;
    if (!step.target) {
      problems.push(`${where} heats ${foods} and states no target: add the core temperature it must reach, at least ${hottest.core_c} °C (${hottest.authority}).`);
    } else if (step.target.core_c < hottest.core_c && !step.target.note) {
      problems.push(`${where} aims at ${step.target.core_c} °C, under the ${hottest.authority} ${hottest.core_c} °C for ${foods}: say why in target.note.`);
    }
  });
  return problems;
}
