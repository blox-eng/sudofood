import { z } from "@hono/zod-openapi";
import { ApiError, clip, unavailable } from "./errors.ts";
import { compile, type FieldList, isDate, isNumber, isUuid, quote } from "./filter.ts";
import { parse } from "./lucene.ts";

export type Page<T> = { items: T[]; next_cursor: string | null };

const limit = z.coerce
  .number({ error: "limit must be a whole number from 1 to 100." })
  .int()
  .min(1)
  .max(100)
  .default(20)
  .openapi({ description: "How many items to return, 1 to 100. Defaults to 20.", example: 20 });

export const pageQuery = {
  limit,
  cursor: z
    .string({ error: "Give 'cursor' once: the next_cursor of the page before." })
    .optional()
    .openapi({ description: "The next_cursor of the page before. Leave it out for the first page.", example: encode(20) }),
};

export const pageSchema = <Item extends z.ZodType>(item: Item) =>
  z.object({
    items: z.array(item),
    next_cursor: z.string().nullable().openapi({ description: "Send it as cursor for the next page; null on the last." }),
  });

export function page<T>(all: T[], limit: number, cursor?: string): Page<T> {
  const start = cursor === undefined ? 0 : decode(cursor);
  const end = start + limit;
  return { items: all.slice(start, end), next_cursor: end < all.length ? encode(end) : null };
}

// A database list pages by its sort key, newest first, so a new or hidden row between two requests
// neither repeats nor skips an item. The cursor names the last item sent; anything else is refused.
export type Key = { created_at: string; id: string };

const keyPattern =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?\+00:00)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export function keyOf(cursor?: string): Key | undefined {
  if (cursor === undefined) return undefined;
  const match = keyPattern.exec(safeAtob(cursor));
  if (!match || Number.isNaN(Date.parse(match[1]!))) throw invalidCursor();
  return { created_at: match[1]!, id: match[2]! };
}

// rows: up to limit + 1, the extra one meaning there is a next page.
export function keyPage<T extends Key>(rows: T[], limit: number): Page<T> {
  const last = rows.length > limit ? rows[limit - 1] : undefined;
  return { items: rows.slice(0, limit), next_cursor: last ? toCursor(`${last.created_at}|${last.id}`) : null };
}

function encode(offset: number): string {
  return toCursor(`offset:${offset}`);
}

function toCursor(text: string): string {
  const bytes = Array.from(new TextEncoder().encode(text), (byte) => String.fromCharCode(byte)).join("");
  return btoa(bytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decode(cursor: string): number {
  const match = /^offset:(\d+)$/.exec(safeAtob(cursor));
  if (!match) throw invalidCursor();
  return Number(match[1]);
}

const invalidCursor = () => new ApiError(400, "bad-request", "That cursor is not valid. Leave it out to start from the first page.");

function safeAtob(text: string): string {
  try {
    const bytes = Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return "";
  }
}

// The list contract: filter, sort, limit and next in; {items, next} out, next empty on the last page.
export type ListQuery = { filter?: string; sort?: string; limit: number; next?: string };

const once = (name: string) => ({ error: `Give '${name}' once.` });

export function listQuery(list: FieldList) {
  return z.object({
    filter: z
      .string(once("filter"))
      .optional()
      .openapi({ description: `A Lucene filter on: ${Object.keys(list.fields).join(", ")}.` }),
    sort: z
      .string(once("sort"))
      .optional()
      .openapi({
        description: `Fields to sort by, comma-separated; a leading - sorts descending. Sortable: ${sortable(list).join(", ")}.`,
        example: sortable(list)[0],
      }),
    limit,
    next: z
      .string(once("next"))
      .optional()
      .openapi({ description: "The next of the page before. Leave it out, or send it empty, for the first page." }),
  });
}

// The keyset always ends in id, so a page boundary never splits ties.
type SortKey = { column: string; type: string; desc: boolean };

const contractKeys = ["and", "or", "order", "limit"];

// extra holds the list's own conditions, such as status=eq.published. The filter's conditions all
// sit in `and`, so a filter can never replace one of them.
export function listParams(query: ListQuery, list: FieldList, extra: Record<string, string>): URLSearchParams {
  const keys = sortKeys(query.sort, list);
  const params = query.filter === undefined ? new URLSearchParams() : compile(parse(query.filter), list);
  for (const [name, value] of Object.entries(extra)) {
    if (contractKeys.includes(name)) throw new Error(`A list sets ${name} itself.`);
    params.set(name, value);
  }
  params.set("order", keys.map(({ column, desc }) => `${column}.${desc ? "desc" : "asc"}${column === "id" ? "" : ".nullslast"}`).join(","));
  params.set("limit", String(query.limit + 1));
  if (query.next) params.set("or", `(${keyset(keys, valuesOf(query.next, query.sort, keys)).join(",")})`);
  return params;
}

// rows: up to limit + 1, the extra one meaning there is a next page.
export function listPage<Row extends Record<string, unknown>>(rows: Row[], query: ListQuery, list: FieldList) {
  const last = rows.length > query.limit ? rows[query.limit - 1] : undefined;
  const keys = sortKeys(query.sort, list);
  const next = last ? toCursor(JSON.stringify([query.sort ?? "", ...keys.map(({ column }) => last[column] ?? null)])) : "";
  return { items: rows.slice(0, query.limit), next };
}

export async function listRows<Row>(res: Response): Promise<Row[]> {
  if (res.ok) return (await res.json()) as Row[];
  const text = await res.text();
  if (codeOf(text) === "57014") {
    throw new ApiError(422, "filter-too-slow", "That filter took too long. Narrow it, for example with a field.");
  }
  console.error("list: the database answered", res.status, text);
  throw unavailable();
}

function codeOf(text: string): unknown {
  try {
    return (JSON.parse(text) as { code?: unknown }).code;
  } catch {
    return undefined;
  }
}

const sortable = (list: FieldList) => [
  ...Object.entries(list.fields)
    .filter(([, field]) => field.sort)
    .map(([name]) => name),
  "id",
];

function sortKeys(sort: string | undefined, list: FieldList): SortKey[] {
  const keys: SortKey[] = (sort ? sort.split(",") : []).map((part) => {
    const desc = part.startsWith("-");
    const name = desc ? part.slice(1) : part;
    if (name === "id") return idKey(list, desc);
    const field = Object.hasOwn(list.fields, name) ? list.fields[name] : undefined;
    if (!field?.sort) {
      throw new ApiError(400, "invalid-sort", `You can't sort ${list.noun} on \`${clip(name)}\`. Sortable fields: ${sortable(list).join(", ")}.`);
    }
    return { column: field.column, type: field.type, desc };
  });
  return keys.at(-1)?.column === "id" ? keys : [...keys, idKey(list, false)];
}

const idKey = (list: FieldList, desc: boolean): SortKey => ({ column: "id", type: list.fields.id?.type ?? "text", desc });

// Rows after the last one sent, in the list's order, with nulls last: a row is after it when the
// first key that differs is past its value.
function keyset(keys: SortKey[], values: (string | number | null)[]): string[] {
  const after = keys.map(({ column, desc }, at) => {
    const value = values[at];
    if (value === null || value === undefined) return null;
    const past = `${column}.${desc ? "lt" : "gt"}.${quote(String(value))}`;
    return column === "id" ? past : `or(${past},${column}.is.null)`;
  });
  const same = keys.map(({ column }, at) => {
    const value = values[at];
    return value === null || value === undefined ? `${column}.is.null` : `${column}.eq.${quote(String(value))}`;
  });
  return after.flatMap((past, at) => {
    if (past === null) return [];
    const parts = [...same.slice(0, at), past];
    return [parts.length === 1 ? past : `and(${parts.join(",")})`];
  });
}

const badNext = () => new ApiError(400, "bad-request", "That next is not valid. Leave it out to start from the first page.");

function valuesOf(next: string, sort: string | undefined, keys: SortKey[]): (string | number | null)[] {
  let decoded: unknown;
  try {
    decoded = JSON.parse(safeAtob(next));
  } catch {
    throw badNext();
  }
  if (!Array.isArray(decoded) || decoded[0] !== (sort ?? "") || decoded.length !== keys.length + 1) throw badNext();
  const values = decoded.slice(1) as unknown[];
  keys.forEach((key, at) => {
    if (!fits(key, values[at])) throw badNext();
  });
  return values as (string | number | null)[];
}

// A value goes to Postgres as written, so it must be one the column's type takes.
function fits({ column, type }: SortKey, value: unknown): boolean {
  if (value === null) return column !== "id";
  if (type === "number") return typeof value === "number" && isNumber(String(value));
  if (typeof value !== "string") return false;
  if (type === "date") return isDate(value);
  if (type === "uuid") return isUuid(value);
  return true;
}
