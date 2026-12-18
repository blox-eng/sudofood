import { join } from "node:path";
import { type Catalog, fit, type Kitchen } from "../src/domain/fit.ts";
import { loadLibrary } from "./gen-library.ts";

const api = "https://api.sudo.food";
const liveOnly = new Set(["uuid", "author_id", "attachment_ids", "status", "created_at", "updated_at"]);
const tables = ["capabilities", "ingredients", "equipment", "techniques"] as const;

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v,
  );

type Row = { id: string } & Record<string, unknown>;

// One line per row the library adds or changes, and per live row it leaves out. Only the library's own
// fields count; a live row's uuid, timestamps and other live-only fields are ignored.
export function libraryDiff(live: Catalog, library: Catalog): string[] {
  return tables.flatMap((table) => {
    const liveRows = live[table] as Row[];
    const libraryRows = library[table] as Row[];
    const changed = libraryRows.flatMap((row) => {
      const current = liveRows.find((r) => r.id === row.id);
      if (!current) return [`${table} ${row.id}: new`];
      const fields = Object.keys(row).filter((field) => !liveOnly.has(field) && canonical(row[field]) !== canonical(current[field]));
      return fields.length > 0 ? [`${table} ${row.id}: ${fields.join(", ")}`] : [];
    });
    const missing = liveRows.filter((r) => !libraryRows.some((row) => row.id === r.id)).map((r) => `${table} ${r.id}: live only, unchanged`);
    return [...changed, ...missing];
  });
}

const kitchens = (catalog: Catalog): { name: string; kitchen: Kitchen }[] =>
  [
    { name: "basic only", equipment: [] },
    { name: "plus frying-pan", equipment: ["frying-pan"] },
    { name: "plus oven and meat-thermometer", equipment: ["oven", "meat-thermometer"] },
    { name: "all equipment", equipment: catalog.equipment.map((e) => e.id) },
  ].map(({ name, equipment }) => ({ name, kitchen: { equipment_ids: equipment, pantry: [], avoided_technique_ids: [] } }));

// Each published recipe against four kitchens: the fit now, and "now → after" where the library moves it.
export function fitTable(recipes: Catalog["recipes"], before: Catalog, after: Catalog): string {
  const names = kitchens(after).map((k) => k.name);
  const lines = [`| recipe | ${names.join(" | ")} |`, `|${"---|".repeat(names.length + 1)}`];
  for (const { id, body } of recipes) {
    const cells = names.map((_, n) => {
      const was = fit(body, kitchens(before)[n]!.kitchen, before).fit;
      const now = fit(body, kitchens(after)[n]!.kitchen, after).fit;
      return was === now ? now : `${was} → ${now}`;
    });
    lines.push(`| ${id} | ${cells.join(" | ")} |`);
  }
  return lines.join("\n");
}

async function pages<T>(path: string): Promise<T[]> {
  const items: T[] = [];
  let next = "";
  do {
    const response = await fetch(`${api}${path}${path.includes("?") ? "&" : "?"}limit=100${next ? `&next=${encodeURIComponent(next)}` : ""}`);
    if (!response.ok) throw new Error(`${path} answered ${response.status}`);
    const page = (await response.json()) as { items: T[]; next?: string };
    items.push(...page.items);
    next = page.next ?? "";
  } while (next);
  return items;
}

async function liveCatalog(): Promise<Catalog> {
  const [capabilities, ingredients, equipment, techniques, listed] = await Promise.all([
    pages<Catalog["capabilities"][number]>("/capabilities"),
    pages<Catalog["ingredients"][number]>("/ingredients"),
    pages<Catalog["equipment"][number]>("/equipment"),
    pages<Catalog["techniques"][number]>("/techniques"),
    pages<{ id: string }>("/recipes"),
  ]);
  const recipes = await Promise.all(
    listed.map(async ({ id }) => {
      const response = await fetch(`${api}/recipes/${encodeURIComponent(id)}`);
      if (!response.ok) throw new Error(`/recipes/${id} answered ${response.status}`);
      return { id, status: "published" as const, body: (await response.json()) as Catalog["recipes"][number]["body"] };
    }),
  );
  return { recipes, techniques, equipment, capabilities, ingredients };
}

if (import.meta.main) {
  const library = loadLibrary(join(import.meta.dirname, "..", "library"));
  const live = await liveCatalog();
  const rows = libraryDiff(live, library);
  console.log("## Live rows the library changes\n");
  console.log(rows.length > 0 ? rows.map((row) => `- ${row}`).join("\n") : "None.");
  console.log("\n## Fit of live recipes, now → after\n");
  console.log(fitTable(live.recipes, live, { ...library, recipes: live.recipes }));
}
