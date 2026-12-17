// What the recipes page and its script both write: its views, its addresses and its words. No imports,
// so the browser bundle (site/recipes.ts) reads it too.
export const views = ["gallery", "split", "table"] as const;
export type View = (typeof views)[number];

export const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
export const duration = (minutes: number) => (minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60}` : ""}`);

export function address({ filter, view, page = 1 }: { filter?: string; view: View; page?: number }): string {
  const query = new URLSearchParams();
  if (filter) query.set("filter", filter);
  if (view !== "split") query.set("view", view);
  if (page > 1) query.set("page", String(page));
  const text = query.toString();
  return text ? `/recipes?${text}` : "/recipes";
}
