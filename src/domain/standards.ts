import data from "../../data/standards.json";
import { fahrenheitToCelsius } from "./convert.ts";
import { normalize } from "./text.ts";

export type Standard = (typeof data.standards)[number] & { core_c: number };

// Hottest first, so a food that matches two standards shows the safer one first.
export const standards: Standard[] = data.standards
  .map((standard) => ({ ...standard, core_c: fahrenheitToCelsius(standard.core_f) }))
  .sort((a, b) => b.core_f - a.core_f);

// An exact name wins ("ground beef"); otherwise every standard named inside the words asked for.
export function findStandards(food: string): Standard[] {
  const asked = normalize(food);
  if (asked === "") return standards;
  const exact = standards.filter((standard) => standard.names.some((name) => normalize(name) === asked));
  if (exact.length > 0) return exact;
  return standards.filter((standard) => standard.names.some((name) => ` ${asked} `.includes(` ${normalize(name)} `)));
}
