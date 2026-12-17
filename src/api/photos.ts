export interface RecipePhoto {
  id: string;
  step: number | null;
  alt: string;
  url: string;
}

// The recipe's own photos in order, then each step's not yet listed; `step` is the first step holding the id.
export function photosOf(
  recipe: { attachment_ids: string[] },
  body: { steps: { attachment_ids?: string[] }[] },
  title: string,
  api: string | null,
): RecipePhoto[] {
  if (!api) return [];
  const steps = new Map<string, number>();
  body.steps.forEach((s, i) =>
    (s.attachment_ids ?? []).forEach((id) => steps.has(id) || steps.set(id, i + 1)),
  );
  const ids = new Set([...recipe.attachment_ids, ...steps.keys()]);
  return [...ids].map((id) => {
    const step = steps.get(id) ?? null;
    return {
      id,
      step,
      alt: step === null ? title : `${title}, step ${step}`,
      url: `${api}/attachments/${id}/content`,
    };
  });
}
