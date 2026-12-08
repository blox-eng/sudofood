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

function encode(offset: number): string {
  return btoa(`offset:${offset}`).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decode(cursor: string): number {
  const match = /^offset:(\d+)$/.exec(safeAtob(cursor));
  if (!match) throw new ApiError(400, "bad_request", "That cursor is not valid. Leave it out to start from the first page.");
  return Number(match[1]);
}

function safeAtob(text: string): string {
  try {
    return atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  } catch {
    return "";
  }
}
