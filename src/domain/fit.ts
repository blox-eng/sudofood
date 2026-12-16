import type { Capability, Equipment, Ingredient, Technique, Version } from "./version.ts";

export type Kitchen = {
  equipment_ids: string[];
  pantry: { ingredient_id: string; grade?: string; grams?: number; link_ids?: string[] }[];
  avoided_technique_ids: string[];
};

export type Catalog = {
  recipes: { id: string; status: "published" | "draft"; written_by_cook?: boolean; body: Version }[];
  techniques: Technique[];
  equipment: Equipment[];
  capabilities: Capability[];
  ingredients: Ingredient[];
};

export type Missing = { capability: string; ask: string } | { technique: string; reason: string } | { equipment: string; reason: string };

export type Swap = { step: number; from: string[]; to: string[]; reason: string };

export type Match = { equipment_ids: string[][]; notes: string[][]; swaps: Swap[]; missing: Missing[] };

export type Fit = { fit: "fits" } | { fit: "swaps"; swaps: Swap[] } | { fit: "missing"; missing: Missing[] };

// The techniques and equipment a recipe names that the catalog does not hold. Only published rows
// reach a catalog, so one bad recipe is missing them and never breaks a list or another cook.
export function unknownIds(version: Version, catalog: Catalog): Missing[] {
  const techniques = new Set(version.steps.map((step) => step.technique));
  const equipment = new Set(version.steps.flatMap((step) => step.equipment_ids));
  return [
    ...[...techniques]
      .filter((id) => !catalog.techniques.some((t) => t.id === id))
      .map((id) => ({ technique: id, reason: `names a technique sudo.food does not publish: ${id}` })),
    ...[...equipment]
      .filter((id) => !catalog.equipment.some((e) => e.id === id))
      .map((id) => ({ equipment: id, reason: `names equipment sudo.food does not publish: ${id}` })),
  ];
}

const askOf = (catalog: Catalog, capability: string) => catalog.capabilities.find((c) => c.id === capability)?.ask ?? capability;

// What the kitchen holds: what it lists, and the basics every kitchen has (a pot, a knife).
export function holds(kitchen: Kitchen, catalog: Catalog): string[] {
  const basics = catalog.equipment.filter((e) => e.basic && !kitchen.equipment_ids.includes(e.id)).map((e) => e.id);
  return [...kitchen.equipment_ids, ...basics];
}

const givesOf = (catalog: Catalog) => (id: string) => catalog.equipment.find((e) => e.id === id)?.capability_ids ?? [];

// What a step needs: its technique's needs, and a core reading when the step has a target and the
// recipe lists equipment that reads the core for it.
export function stepNeeds(step: Version["steps"][number], catalog: Catalog): string[] {
  const needs = catalog.techniques.find((t) => t.id === step.technique)?.needs ?? [];
  const reads = step.target !== undefined && step.equipment_ids.some((id) => givesOf(catalog)(id).includes("core-reading"));
  return reads && !needs.includes("core-reading") ? [...needs, "core-reading"] : needs;
}

// Each step keeps the recipe's own equipment that the kitchen holds or that gives nothing at all. Equipment the kitchen lacks whose capabilities the step does not
// need is dropped with a note. For each need left open, the kitchen's equipment that covers the most
// of them steps in, as a swap. A need nothing covers is missing.
export function match(version: Version, kitchen: Kitchen, catalog: Catalog): Match {
  const held = holds(kitchen, catalog);
  const gives = givesOf(catalog);
  const result: Match = { equipment_ids: [], notes: [], swaps: [], missing: unknownIds(version, catalog) };
  if (result.missing.length > 0) return result;
  const lack = (missing: Missing) => {
    if (!result.missing.some((m) => JSON.stringify(m) === JSON.stringify(missing))) result.missing.push(missing);
  };

  version.steps.forEach((step, n) => {
    const technique = catalog.techniques.find((t) => t.id === step.technique)!;
    if (kitchen.avoided_technique_ids.includes(technique.id)) {
      lack({ technique: technique.id, reason: `uses a technique you avoid: ${technique.name}` });
    }
    const needs = stepNeeds(step, catalog);
    const kept = step.equipment_ids.filter((id) => held.includes(id) || gives(id).length === 0);
    const optional = step.equipment_ids.filter((id) => !kept.includes(id) && !gives(id).some((c) => needs.includes(c)));
    const needed = needs.filter((c) => !kept.some((id) => gives(id).includes(c)));
    const added: string[] = [];
    let open = needed;
    while (open.length > 0) {
      const covers = (id: string) => gives(id).filter((c) => open.includes(c)).length;
      const best = held.reduce<string | undefined>(
        (best, id) => (covers(id) > (best === undefined ? 0 : covers(best)) ? id : best),
        undefined,
      );
      if (best === undefined) break;
      added.push(best);
      open = open.filter((c) => !gives(best).includes(c));
    }
    for (const capability of open) lack({ capability, ask: askOf(catalog, capability) });
    result.equipment_ids.push([...kept, ...added]);
    result.notes.push(
      optional.map((id) => `Not in your kitchen, and not needed: ${catalog.equipment.find((e) => e.id === id)!.name}.`),
    );
    if (open.length === 0 && added.length > 0) {
      const names = added.map((id) => catalog.equipment.find((e) => e.id === id)!.name.toLowerCase());
      result.swaps.push({
        step: n,
        from: step.equipment_ids.filter((id) => !kept.includes(id) && !optional.includes(id)),
        to: added,
        reason: `${technique.name} needs ${needed.join(" and ")}, and the ${names.join(" and the ")} ${names.length > 1 ? "give" : "gives"} it.`,
      });
    }
  });
  return result;
}

// Without a kitchen: every capability the recipe's steps need, in step order.
export function needs(version: Version, catalog: Catalog): { capability: string; ask: string }[] {
  const ids = new Set(version.steps.flatMap((step) => stepNeeds(step, catalog)));
  return [...ids].map((id) => ({ capability: id, ask: askOf(catalog, id) }));
}

export function fit(version: Version, kitchen: Kitchen, catalog: Catalog): Fit {
  const { swaps, missing } = match(version, kitchen, catalog);
  if (missing.length > 0) return { fit: "missing", missing };
  return swaps.length > 0 ? { fit: "swaps", swaps } : { fit: "fits" };
}
