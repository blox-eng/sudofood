import type { Cook } from "./resolve.ts";
import { forDisplay, roundTo } from "./scale.ts";

type Line = Cook["ingredients"][number];

// An added line is only ever added, and a line left out is out whatever stood in for it.
function kindOf(line: Line): "added" | "left out" | "amount" | "swap" | null {
  if (line.added !== undefined) return "added";
  if (line.left_out) return "left out";
  if (line.replacement === undefined) return null;
  return line.replacement.from === "amount" ? "amount" : "swap";
}

// What the cook changed, in words for a person: in line order, what is left out last. Empty for a cook as
// written: equipment, servings, readings and notes are not changes.
export function changesOf(cook: Cook): string[] {
  const out: string[] = [];
  const rest: string[] = [];
  for (const line of cook.ingredients) {
    const kind = kindOf(line);
    if (kind === "left out") out.push(`no ${line.name}`);
    else if (kind === "added") rest.push(`${forDisplay(line.grams ?? 0)} g ${line.name} added`);
    else if (kind === "amount") rest.push(`${forDisplay(line.replacement!.grams!)} g ${line.name}`);
    else if (kind === "swap") rest.push(`${line.replacement!.name} for ${line.name}`);
  }
  return [...rest, ...out];
}

// Equal for two cooks of one recipe with the same changes, whatever their servings.
export function changeKey(cook: Pick<Cook, "ingredients" | "servings">): string {
  const perServing = (grams: number | undefined) => roundTo((grams ?? 0) / cook.servings, 1);
  const changes = cook.ingredients.flatMap((line) => {
    const kind = kindOf(line);
    if (kind === null) return [];
    if (kind === "left out") return [[kind, line.id]];
    // Not the added line's id: that depends on what else the cook added before it.
    if (kind === "added") return [[kind, line.name.toLowerCase(), perServing(line.grams), line.added!.step ?? null]];
    const { from, id, name, grams } = line.replacement!;
    // Two own names can share an id, such as two with no Latin letter.
    return [[kind, line.id, from === "own" ? name.toLowerCase() : id, perServing(grams)]];
  });
  return JSON.stringify(changes.map((change) => JSON.stringify(change)).sort());
}
