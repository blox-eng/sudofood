import type { Technique, Version } from "./version.ts";

export type Observed = { step: number; failure_mode_id: string; observed: number };
export type StatedTechnique = Pick<Technique, "id" | "failure_modes" | "verify"> & { status: "published" | "draft" };

// Each step's failure modes, from its technique, in step order, with how often done, public cooks
// of the recipe saw each one at that step. A mode is a draft's when its recipe or technique is one.
export function failureModes(version: Version, draftRecipe: boolean, techniques: StatedTechnique[], observed: Observed[]) {
  const byId = new Map(techniques.map((technique) => [technique.id, technique]));
  const seen = new Map(observed.map((row) => [`${row.step}/${row.failure_mode_id}`, row.observed]));
  return version.steps
    .flatMap((step, at) => {
      const technique = byId.get(step.technique);
      return (technique?.failure_modes ?? []).map((mode) => ({
        step: at + 1,
        step_label: step.label,
        technique_id: step.technique,
        ...mode,
        verify: technique!.verify,
        draft: draftRecipe || technique!.status === "draft",
        observed: seen.get(`${at + 1}/${mode.id}`) ?? 0,
      }));
    })
    .map((mode, at) => ({ n: at + 1, ...mode }));
}
