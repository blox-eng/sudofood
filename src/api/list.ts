import { z } from "@hono/zod-openapi";
import { ApiError } from "./errors.ts";

export type Page<T> = { items: T[]; next_cursor: string | null };

export const pageQuery = {
  limit: z.coerce
    .number({ error: "limit must be a whole number from 1 to 100." })
    .int()
    .min(1)
    .max(100)
    .default(20)
    .openapi({ description: "How many items to return, 1 to 100. Defaults to 20.", example: 20 }),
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
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decode(cursor: string): number {
  const match = /^offset:(\d+)$/.exec(safeAtob(cursor));
  if (!match) throw invalidCursor();
  return Number(match[1]);
}

const invalidCursor = () => new ApiError(400, "bad-request", "That cursor is not valid. Leave it out to start from the first page.");

function safeAtob(text: string): string {
  try {
    return atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  } catch {
    return "";
  }
}
