// What the search box offers next, from the text and the cursor. Pure: no DOM, no counts;
// the page has /recipes/index.json count each shown suggestion's `query` (its `q`).
import { meanings, recipes } from "../src/api/fields.ts";

export type IndexRow = {
  id: string;
  title: string;
  level: string;
  main: string;
  total_minutes: number;
  technique_ids: string[];
  equipment_ids: string[];
  tags: string[];
  photos: number;
  cooked: number;
  created_at: string;
};

// `insert` replaces the word; `query` is the whole query with that done; `open` is a recipe id to go to.
export type Suggestion = { label: string; meaning: string; insert: string; query: string; open?: string };

export type Word = { text: string; start: number; end: number };

const ranges: Record<string, string[]> = {
  total_minutes: ["[* TO 30]", "[* TO 45]", "[* TO 90]", "[240 TO *]"],
  photos: ["[1 TO *]", "0"],
  cooked: ["[1 TO *]"],
};

// The index row's key for each field whose values are worth suggesting; `id` is offered through titles.
const valueKeys: Record<string, "level" | "main" | "technique_ids" | "equipment_ids" | "tags"> = {
  level: "level",
  main: "main",
  technique_ids: "technique_ids",
  equipment_ids: "equipment_ids",
  "ingredients.tags": "tags",
};

const operators = ["AND", "OR", "NOT"];
const maxShown = 8;

// Words end at whitespace, except inside quotes or an open [ or { (a range keeps its spaces).
function words(text: string): Word[] {
  const found: Word[] = [];
  let start = -1;
  let quoted = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    const space = /\s/.test(ch) && !quoted && depth === 0;
    if (space) {
      if (start >= 0) found.push({ text: text.slice(start, i), start, end: i });
      start = -1;
      continue;
    }
    if (start < 0) start = i;
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === "[" || ch === "{")) depth++;
    else if (!quoted && (ch === "]" || ch === "}") && depth > 0) depth--;
  }
  if (start >= 0) found.push({ text: text.slice(start), start, end: text.length });
  return found;
}

export function wordAt(text: string, cursor: number): Word {
  return words(text).find((w) => w.start <= cursor && cursor <= w.end) ?? { text: "", start: cursor, end: cursor };
}

// A range still being typed: `[`, a low end, `TO` (or its T) and a high end at most, with no `]` or `}` yet.
const openRange = /^[[{]\s*[^\s\]}]*(\s+(T|TO(\s+[^\s\]}]*)?)?)?\s*$/;

// The query cannot parse yet because a word is half typed: a field with no value, an open range,
// or AND, OR or NOT at the end. The page holds back the parser's error until it is finished.
export function unfinished(text: string, cursor: number): boolean {
  if (operators.includes(words(text).at(-1)?.text ?? "")) return true;
  const body = wordAt(text, cursor).text.replace(/^[-+(]*/, "");
  if (body.endsWith(":")) return true;
  const colon = body.indexOf(":");
  return colon > 0 && openRange.test(body.slice(colon + 1));
}

const quote = (value: string) => (/^[\w.-]+$/.test(value) ? value : `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`);

function valuesOf(index: IndexRow[], key: (typeof valueKeys)[string]): string[] {
  const held = new Map<string, number>();
  for (const row of index) for (const v of new Set(([] as string[]).concat(row[key]))) held.set(v, (held.get(v) ?? 0) + 1);
  return [...held].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([v]) => v);
}

const segmentStarts = (name: string, prefix: string) => name.split(/[._]/).some((part) => part.startsWith(prefix));

export function suggest(text: string, cursor: number, index: IndexRow[]): Suggestion[] {
  const word = wordAt(text, cursor);
  const before = words(text).filter((w) => w.end <= word.start).at(-1);
  const lead = /^[-+(]*/.exec(word.text)?.[0] ?? "";
  const tail = /\)*$/.exec(word.text.slice(lead.length))?.[0] ?? "";
  const body = word.text.slice(lead.length, word.text.length - tail.length);
  const typed = word.text.slice(lead.length, Math.max(lead.length, cursor - word.start));
  // Only a field carries its meaning: a value, range or operator under it would repeat it.
  const take = (insert: string, label: string, meaning = ""): Suggestion => ({
    label,
    meaning,
    insert,
    query: text.slice(0, word.start) + lead + insert + tail + text.slice(word.end),
  });

  const colon = body.indexOf(":");
  if (colon > 0) {
    const field = body.slice(0, colon);
    if (!Object.hasOwn(recipes.fields, field)) return [];
    const value = typed.slice(colon + 1);
    const presets = ranges[field];
    if (presets) {
      const flat = (s: string) => s.replace(/\s+/g, " ").toLowerCase();
      return presets.filter((p) => flat(p).startsWith(flat(value))).map((p) => take(`${field}:${p}`, `${field}:${p}`));
    }
    const key = valueKeys[field];
    if (!key) return [];
    const prefix = value.replace(/^"/, "").toLowerCase();
    return valuesOf(index, key)
      .filter((v) => v.toLowerCase().startsWith(prefix))
      .slice(0, maxShown)
      .map((v) => take(`${field}:${quote(v)}`, `${field}:${v}`));
  }

  if (!text.trim()) return readySearches(index);

  const prefix = typed.toLowerCase();
  const out: Suggestion[] = [];
  if (before && !operators.includes(before.text) && !before.text.endsWith(":")) {
    for (const op of operators) if (op.toLowerCase().startsWith(prefix) && (op !== "NOT" || prefix !== "")) out.push(take(op, op));
  }
  const fields = Object.keys(recipes.fields);
  const startsWith = fields.filter((f) => f.startsWith(prefix));
  const inside = fields.filter((f) => !f.startsWith(prefix) && prefix && segmentStarts(f, prefix));
  for (const f of [...startsWith, ...inside]) out.push(take(`${f}:`, `${f}:`, meanings[f] ?? ""));
  if (prefix) {
    for (const row of index) {
      const named = row.id.startsWith(prefix) || row.title.toLowerCase().split(/\s+/).some((w) => w.startsWith(prefix));
      if (named) out.push({ label: row.title, meaning: "open this recipe", insert: `id:${row.id}`, query: `id:${row.id}`, open: row.id });
    }
  }
  return out.slice(0, maxShown);
}

// Five searches that already work: what most recipes share, taken from the index.
function readySearches(index: IndexRow[]): Suggestion[] {
  const ready = (query: string, meaning: string): Suggestion => ({ label: query, meaning, insert: query, query });
  const technique = valuesOf(index, "technique_ids")[0];
  return [
    ready("level:easy", meanings.level ?? ""),
    ready("total_minutes:[* TO 45]", meanings.total_minutes ?? ""),
    ...(technique ? [ready(`technique_ids:${technique}`, meanings.technique_ids ?? "")] : []),
    ready("photos:[1 TO *]", meanings.photos ?? ""),
    ready("cooked:[1 TO *]", meanings.cooked ?? ""),
  ];
}
