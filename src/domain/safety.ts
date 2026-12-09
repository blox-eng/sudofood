import type { Catalog } from "./fit.ts";
import type { Cook } from "./resolve.ts";
import type { Version } from "./version.ts";

// The anti-goal, checked on every resolved cook: no step's target differs from the recipe's, and
// every step that needs a core reading keeps equipment that reads it.
export function check(original: Version, cook: Cook, catalog: Catalog): void {
  if (cook.steps.length !== original.steps.length) {
    throw new Error(`The cook has ${cook.steps.length} steps; the recipe has ${original.steps.length}.`);
  }
  cook.steps.forEach((step, n) => {
    const own = original.steps[n];
    if (JSON.stringify(step.target) !== JSON.stringify(own?.target) || step.technique !== own?.technique) {
      throw new Error(`Step ${n + 1} changed its technique or its target.`);
    }
    const needs = catalog.techniques.find((t) => t.id === step.technique)?.needs ?? [];
    const reads = step.equipment_ids.some((id) => catalog.equipment.find((e) => e.id === id)?.capability_ids.includes("core-reading"));
    if (needs.includes("core-reading") && !reads) {
      throw new Error(`Step ${n + 1} needs core-reading and keeps no equipment that has it.`);
    }
  });
}
