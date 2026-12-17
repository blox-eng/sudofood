// The recipes page's data, on the site's own host: every recipe a query matches, and exact counts.
import type { Context } from "hono";
import { ApiError, onError } from "../api/errors.ts";
import { coverOf } from "../api/photos.ts";
import { countPublished, listPublished } from "../api/routes/recipes.ts";
import { photosReady, readHosts } from "../config.ts";

// The page asks again on each key, so one read answers it: past this many, only the total grows.
export const indexCap = 500;
const maxCounts = 8;
const cached = { "cache-control": "public, max-age=60" };

// An empty query, as the page sends before anything is typed, matches everything.
const filterOf = (text: string | undefined) => (text?.trim() ? text : undefined);

export async function recipeIndex(env: Env, text: string | undefined, cap = indexCap) {
  const filter = filterOf(text);
  const [total, rows] = await Promise.all([countPublished(env, filter), listPublished(env, filter, cap)]);
  const api = photosReady(env) ? readHosts(env).api : null;
  const items = rows.map(({ body, attachment_ids, author_handle, ingredient_tags, ...row }) => {
    const cover = coverOf({ attachment_ids }, body, row.title, api);
    return {
      id: row.id,
      title: row.title,
      level: row.level,
      main: row.main,
      total_minutes: row.total_minutes,
      by: author_handle,
      cover: cover && { url: cover.url, alt: cover.alt },
      photos: row.photos,
      cooked: row.cooked,
      technique_ids: row.technique_ids,
      equipment_ids: row.equipment_ids,
      tags: ingredient_tags,
      created_at: row.created_at,
      steps: body.steps.length,
      ingredients: body.ingredients.length,
    };
  });
  return { total, items };
}

// A refusal or a failure in the REST API's own words and shape, the parser's message included.
async function answer(c: Context<{ Bindings: Env }>, read: () => Promise<unknown>): Promise<Response> {
  try {
    return c.json(await read(), 200, cached);
  } catch (err) {
    return onError(err as Error, c);
  }
}

export const recipeIndexResponse = (c: Context<{ Bindings: Env }>) => answer(c, () => recipeIndex(c.env, c.req.query("filter")));

export const recipeCountsResponse = (c: Context<{ Bindings: Env }>) =>
  answer(c, () => {
    const queries = c.req.queries("q") ?? [];
    if (queries.length > maxCounts) throw new ApiError(400, "bad-request", `Give at most ${maxCounts} q.`);
    return Promise.all(queries.map((q) => countPublished(c.env, filterOf(q))));
  });
