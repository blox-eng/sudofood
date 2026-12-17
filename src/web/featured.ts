// The recipes page's three featured slots, filled in order, each with a recipe not already featured.
export type Candidate = { id: string; cooked: number; created_at: string; photos: number; written_by_cook: boolean };
export type Slot = "most cooked" | "new from a cook" | "newest photo";

const slots: [Slot, (row: Candidate) => boolean][] = [
  ["most cooked", (row) => row.cooked >= 1],
  ["new from a cook", (row) => row.written_by_cook],
  ["newest photo", (row) => row.photos >= 1],
];

const newest = (a: Candidate, b: Candidate) => Date.parse(b.created_at) - Date.parse(a.created_at);

export function featured<T extends Candidate>(rows: T[]): { row: T; why: Slot }[] {
  const byCooks = [...rows].sort((a, b) => b.cooked - a.cooked || newest(a, b));
  const byAge = [...rows].sort(newest);
  const picked: { row: T; why: Slot }[] = [];
  for (const [why, fits] of slots) {
    const row = (why === "most cooked" ? byCooks : byAge).find((row) => fits(row) && !picked.some((pick) => pick.row.id === row.id));
    if (row) picked.push({ row, why });
  }
  return picked;
}
