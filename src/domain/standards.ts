import data from "../../data/standards.json";
import { normalize } from "./text.ts";
import type { Target } from "./version.ts";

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

// The note a cook sees when a step's target is under the hottest standard of the food it heats
// (named by the food's tags), such as "eggs set at about 65 °C, below the USDA 72 °C"; else null.
export function belowStandard(target: Target, tags: string[]): string | null {
  const hottest = standards.find((standard) => standard.names.some((name) => tags.includes(name)));
  if (!hottest || target.core_c >= hottest.core_c) return null;
  return `${target.note ?? `${target.core_c} °C`}, below the ${hottest.authority} ${hottest.core_c} °C`;
}
