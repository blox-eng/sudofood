import type { Capability, Equipment, Ingredient, Technique, Version } from "./version.ts";

export type Kitchen = {
  equipment_ids: string[];
  pantry: { ingredient_id: string; grade?: string; grams?: number }[];
  avoided_technique_ids: string[];
};

export type Catalog = {
  recipes: { id: string; status: "published" | "draft"; body: Version }[];
  techniques: Technique[];
  equipment: Equipment[];
  capabilities: Capability[];
  ingredients: Ingredient[];
};

export type Missing = { capability: string; ask: string } | { technique: string; reason: string };

export type Swap = { step: number; from: string[]; to: string[]; reason: string };

export type Match = { equipment_ids: string[][]; swaps: Swap[]; missing: Missing[] };

export type Fit = { fit: "fits" } | { fit: "swaps"; swaps: Swap[] } | { fit: "missing"; missing: Missing[] };

const byId = <T extends { id: string }>(items: T[], id: string, what: string): T => {
  const found = items.find((item) => item.id === id);
  if (!found) throw new Error(`The catalog has no ${what} ${id}.`);
  return found;
};

// Each step keeps the recipe's own equipment that the kitchen holds or that gives nothing the
// technique needs (a knife, a bowl: taken as given). For each need left open, the kitchen's
// equipment that covers the most of them steps in, as a swap. A need nothing covers is missing.
export function match(version: Version, kitchen: Kitchen, catalog: Catalog): Match {
  const held = new Set(kitchen.equipment_ids);
  const gives = (id: string) => catalog.equipment.find((e) => e.id === id)?.capability_ids ?? [];
  const result: Match = { equipment_ids: [], swaps: [], missing: [] };
  const lack = (missing: Missing) => {
    if (!result.missing.some((m) => JSON.stringify(m) === JSON.stringify(missing))) result.missing.push(missing);
  };

  version.steps.forEach((step, n) => {
    const technique = byId(catalog.techniques, step.technique, "technique");
    if (kitchen.avoided_technique_ids.includes(technique.id)) {
      lack({ technique: technique.id, reason: `uses a technique you avoid: ${technique.name}` });
    }
    const kept = step.equipment_ids.filter((id) => held.has(id) || !gives(id).some((c) => technique.needs.includes(c)));
    const needed = technique.needs.filter((c) => !kept.some((id) => gives(id).includes(c)));
    const added: string[] = [];
    let open = needed;
    while (open.length > 0) {
      const covers = (id: string) => gives(id).filter((c) => open.includes(c)).length;
      const best = kitchen.equipment_ids.reduce<string | undefined>(
        (best, id) => (covers(id) > (best === undefined ? 0 : covers(best)) ? id : best),
        undefined,
      );
      if (best === undefined) break;
      added.push(best);
      open = open.filter((c) => !gives(best).includes(c));
    }
    for (const capability of open) lack({ capability, ask: byId(catalog.capabilities, capability, "capability").ask });
    result.equipment_ids.push([...kept, ...added]);
    if (open.length === 0 && added.length > 0) {
      const names = added.map((id) => byId(catalog.equipment, id, "equipment").name.toLowerCase());
      result.swaps.push({
        step: n,
        from: step.equipment_ids.filter((id) => !kept.includes(id)),
        to: added,
        reason: `${technique.name} needs ${needed.join(" and ")}, and the ${names.join(" and the ")} ${names.length > 1 ? "give" : "gives"} it.`,
      });
    }
  });
  return result;
}

// Without a kitchen: every capability the recipe's techniques need, in step order.
export function needs(version: Version, catalog: Catalog): { capability: string; ask: string }[] {
  const ids = new Set(version.steps.flatMap((step) => byId(catalog.techniques, step.technique, "technique").needs));
  return [...ids].map((id) => ({ capability: id, ask: byId(catalog.capabilities, id, "capability").ask }));
}

export function fit(version: Version, kitchen: Kitchen, catalog: Catalog): Fit {
  const { swaps, missing } = match(version, kitchen, catalog);
  if (missing.length > 0) return { fit: "missing", missing };
  return swaps.length > 0 ? { fit: "swaps", swaps } : { fit: "fits" };
}
