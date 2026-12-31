import type { Version } from "../domain/version.ts";

type Line = Version["ingredients"][number];

// Grams are per serving; steps count from 1. A stale step still names, in its own words, an
// ingredient the variation removed: "no mirin here" is flagged too, and the cook lets it through.
export type VariationDiff = {
  same: boolean;
  removed: string[];
  added: string[];
  reweighed: { name: string; from: number; to: number }[];
  steps: number[];
  stale: { step: number; names: string[] }[];
};

export function variationDiff(base: Version, next: Version): VariationDiff {
  const nextIds = new Set(next.ingredients.map((line) => line.id));
  const baseLines = new Map(base.ingredients.map((line) => [line.id, line]));
  const removed = base.ingredients.filter((line) => !nextIds.has(line.id));

  const reweighed = next.ingredients.flatMap((line) => {
    const before = baseLines.get(line.id);
    if (before?.grams === undefined || line.grams === undefined) return [];
    const from = perServing(before.grams, base.base_servings);
    const to = perServing(line.grams, next.base_servings);
    return from === to ? [] : [{ name: line.name, from, to }];
  });

  const steps = Array.from({ length: Math.max(base.steps.length, next.steps.length) }, (_, i) => i)
    .filter((i) => !equal(base.steps[i], next.steps[i]))
    .map((i) => i + 1);

  const keptTerms = next.ingredients.flatMap(terms);
  const kept = new Set(keptTerms.map((term) => term.toLowerCase()));
  const gone = removed.map((line) => terms(line).filter((term) => !kept.has(term.toLowerCase())));
  const stale = next.steps.flatMap((step, i) => {
    const names = [...new Set(gone.flatMap((words) => firstSaid(step.text, words, keptTerms) ?? []))];
    return names.length ? [{ step: i + 1, names }] : [];
  });

  const { title: _, ...baseRest } = base;
  const { title: __, ...nextRest } = next;
  return {
    same: equal(baseRest, nextRest),
    removed: removed.map((line) => line.name),
    added: next.ingredients.filter((line) => !baseLines.has(line.id)).map((line) => line.name),
    reweighed,
    steps,
    stale,
  };
}

const perServing = (grams: number, servings: number) => Math.round((grams / servings) * 10) / 10;

const terms = (line: Line) => [line.name, ...line.tags];

const whole = (word: string, flags: string) => new RegExp(`(?<![\\p{L}\\p{N}])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, flags);

// The first of the words the text says, but not inside a kept term, as butter is in peanut butter.
function firstSaid(text: string, words: string[], kept: string[]): string | undefined {
  for (const word of words) {
    const holding = kept.filter((term) => whole(word, "iu").test(term));
    const found = whole(word, "iu").exec(holding.reduce((left, term) => left.replaceAll(whole(term, "giu"), " "), text));
    if (found) return found[0];
  }
  return undefined;
}

export function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  const bRecord = b as Record<string, unknown>;
  return aKeys.length === bKeys.length && aKeys.every((key) => key in bRecord && equal((a as Record<string, unknown>)[key], bRecord[key]));
}
