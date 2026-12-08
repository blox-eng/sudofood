import type { Recipe } from "./recipe.ts";

export type Cause = { cause: string; fix: string; step: number; step_label: string; verify: boolean; note: string | null };

export type Diagnosis = { recipe: string; symptom: string; causes: Cause[]; message: string | null };

// The failure modes whose symptoms share the most word stems with what the cook said.
export function debugDinner(recipe: Recipe, symptom: string): Diagnosis {
  const said = new Set(stems(symptom));
  const scored = recipe.failure_modes.map((mode) => ({
    mode,
    score: new Set(mode.symptoms.flatMap(stems).filter((stem) => said.has(stem))).size,
  }));
  const best = Math.max(0, ...scored.map(({ score }) => score));
  const causes = scored
    .filter(({ score }) => best > 0 && score === best)
    .map(({ mode }) => ({
      cause: mode.cause,
      fix: mode.fix,
      step: mode.step,
      step_label: recipe.steps[mode.step - 1]!.label,
      verify: mode.verify,
      note: mode.verify ? "not yet verified" : null,
    }));
  const message =
    causes.length === 0 ? `No known cause for that on ${recipe.id} yet. Log your cook so the next person knows.` : null;
  return { recipe: recipe.id, symptom, causes, message };
}

// Forms the suffix rule can't join: "burnt" and "burned", "dried" and "dry", "blackened" and "black".
const irregular: Record<string, string> = {
  burnt: "burn",
  dried: "dry",
  drier: "dry",
  blackened: "black",
  blacken: "black",
  overcooked: "overcook",
  undercooked: "undercook",
};

function stems(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .filter(Boolean)
    .map(
      (word) =>
        irregular[word] ?? word.replace(/(ing|ed|es|s|y)$/, (suffix) => (word.length - suffix.length >= 3 ? "" : suffix)),
    );
}
