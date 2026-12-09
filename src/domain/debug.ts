import type { Technique, Version } from "./version.ts";

export type Observed = { step: number; failure_mode_id: string; observed: number };

// Each step's failure modes, from its technique, in step order, with how often done, public cooks
// of the recipe saw each one at that step.
export function failureModes(version: Version, techniques: Pick<Technique, "id" | "failure_modes" | "verify">[], observed: Observed[]) {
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
        observed: seen.get(`${at + 1}/${mode.id}`) ?? 0,
      }));
    })
    .map((mode, at) => ({ n: at + 1, ...mode }));
}
