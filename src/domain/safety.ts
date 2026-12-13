import { type Catalog, holds, type Kitchen, stepNeeds } from "./fit.ts";
import type { Cook } from "./resolve.ts";
import { type Version, wellFormed } from "./version.ts";

// The anti-goal, checked on every resolved cook: no step's technique differs from the recipe's, no
// target falls below it or changes otherwise, no step drops an ingredient, and every step that relies
// on a core reading (stepNeeds) keeps equipment that reads it and, when a kitchen is given, that the
// kitchen holds (basics included).
export function check(original: Version, cook: Cook, kitchen: Kitchen | null, catalog: Catalog): void {
  wellFormed(original);
  if (cook.steps.length !== original.steps.length) {
    throw new Error(`The cook has ${cook.steps.length} steps; the recipe has ${original.steps.length}.`);
  }
  const held = kitchen && holds(kitchen, catalog);
  cook.steps.forEach((step, n) => {
    const own = original.steps[n];
    if (step.technique !== own?.technique) throw new Error(`Step ${n + 1} changed its technique.`);
    // A replacement may raise a target, or give one to a step with none, for a hotter food (spec §3);
    // nothing lowers or drops one.
    const [mine, theirs] = [step.target, own.target];
    if (theirs !== undefined) {
      if (mine === undefined || mine.rest_minutes !== theirs.rest_minutes) throw new Error(`Step ${n + 1} changed its target.`);
      if (mine.core_c < theirs.core_c) throw new Error(`Step ${n + 1} lowered its target.`);
      // A raised target drops the recipe's note, which speaks of the old temperature; else the note stays.
      const raised = mine.core_c > theirs.core_c && mine.note === undefined;
      if (mine.note !== theirs.note && !raised) throw new Error(`Step ${n + 1} changed its target.`);
    }
    if (own.ingredient_ids.some((id) => !step.ingredient_ids.includes(id))) {
      throw new Error(`Step ${n + 1} lost one of its ingredients.`);
    }
    const reads = step.equipment_ids.some(
      (id) =>
        (held === null || held.includes(id)) &&
        catalog.equipment.find((e) => e.id === id)?.capability_ids.includes("core-reading"),
    );
    if (stepNeeds(own, catalog).includes("core-reading") && !reads) {
      throw new Error(`Step ${n + 1} needs core-reading and keeps no equipment ${kitchen ? "in the kitchen " : ""}that has it.`);
    }
  });
}
