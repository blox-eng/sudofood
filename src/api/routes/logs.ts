import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { ApiEnv, Cook } from "../../auth/verify.ts";
import { readConfig } from "../../config.ts";
import { catalog } from "../../domain/catalog.ts";
import { writeRefusal } from "../../limits.ts";
import { strangerText, untrusted, untrustedTextSchema } from "../../mcp/untrusted.ts";
import { photoLink } from "../../photos/link.ts";
import { cookDb, publicDb } from "../../store/db.ts";
import { ApiError, errorResponse, networkLimitResponse, serverErrorResponse, strictQuery, unavailable, writeLimitResponses } from "../errors.ts";
import { keyOf, keyPage, pageQuery, pageSchema } from "../list.ts";
import { load } from "./cooks.ts";
import { unknownRecipe } from "./recipes.ts";

const exampleOrigin = "https://sudo.food";
const ratingMessage = "rating is a whole number from 1 to 5.";

// What a cook sends. Ids, owners, dates, hidden and photo_key are the server's: never taken.
const logFields = {
  rating: z
    .number({ error: ratingMessage })
    .int({ error: ratingMessage })
    .min(1, { error: ratingMessage })
    .max(5, { error: ratingMessage })
    .openapi({ description: "How it went, 1 to 5.", example: 5 }),
  notes: z
    .string({ error: "notes is text." })
    .max(2000, { error: "Notes can be 2,000 characters at most." })
    .optional()
    .openapi({ description: "How it went, in the cook's words. Up to 2,000 characters; public.", example: "Silky, no scrambled egg." }),
  changes: z
    .string({ error: "changes is text." })
    .max(2000, { error: "Changes can be 2,000 characters at most." })
    .optional()
    .openapi({ description: "What the cook changed. Up to 2,000 characters; public.", example: "Half guanciale, half pancetta." }),
  client_ref: z
    .string({ error: "client_ref is text of 1 to 100 characters." })
    .min(1, { error: "client_ref is text of 1 to 100 characters." })
    .max(100, { error: "client_ref is text of 1 to 100 characters." })
    .optional()
    .openapi({
      description: "Your own id for this log. Sending the same one again returns the first log instead of a second.",
      example: "chat-42-log",
    }),
};

const cookLogSchema = z
  .object({
    id: z.string(),
    url: z.string().openapi({ description: "The log's public page." }),
    recipe_id: z.string(),
    recipe_title: z.string(),
    rating: z.number(),
    created_at: z.string(),
    untrusted_text: untrustedTextSchema,
  })
  .openapi("CookLog");

const createdSchema = cookLogSchema
  .extend({
    photo_link: z.string().openapi({ description: "The cook's private link to add one photo. Give it only to the cook." }),
    photo_link_expires_at: z.string().openapi({ description: "When the photo link stops working, 24 hours on." }),
  })
  .openapi("CookLogCreated");

type CookLog = z.infer<typeof cookLogSchema>;
type Row = { id: string; recipe_id: string; rating: number; notes: string; changes: string; created_at: string; handle: string };

function view(row: Row, origin: string): CookLog {
  const { id, recipe_id, rating, notes, changes, created_at, handle } = row;
  return {
    id,
    url: `${origin}/cooks/${id}`,
    recipe_id,
    recipe_title: catalog.get(recipe_id)?.title ?? recipe_id,
    rating,
    created_at,
    ...untrusted({ handle, notes, changes }),
  };
}

const exampleRow: Row = {
  id: "5f0c2a8e-4b7d-4c1e-9a3f-2d6b8e1c7a90",
  recipe_id: "carbonara",
  rating: 5,
  notes: "Silky, no scrambled egg.",
  changes: "Half guanciale, half pancetta.",
  created_at: "2026-12-08T20:15:00+00:00",
  handle: "pasta_pilot",
};
const example = view(exampleRow, exampleOrigin);
const exampleCreated = {
  ...example,
  photo_link: `${exampleOrigin}/photos/add/${exampleRow.id}.1797106500.Zm9yLWV4YW1wbGUtb25seS1ub3QtYS1yZWFsLXNpZ24`,
  photo_link_expires_at: "2026-12-09T20:15:00.000Z",
};

const created = {
  201: { description: "The log, its page and the private photo link.", content: { "application/json": { schema: createdSchema, example: exampleCreated } } },
  200: { description: "The first log sent with this client_ref.", content: { "application/json": { schema: createdSchema, example: exampleCreated } } },
};
const down = errorResponse("sudo.food's database is not answering. Try again in a few minutes.");
const signIn = {
  401: errorResponse("No sign-in, or one that is not valid for sudo.food. The WWW-Authenticate header says where to sign in."),
  503: errorResponse("Sign-in or sudo.food's database is unavailable."),
  500: serverErrorResponse,
};
const listResponse = (description: string) => ({
  200: { description, content: { "application/json": { schema: pageSchema(cookLogSchema), example: { items: [example], next_cursor: null } } } },
});

export const finishCook = createRoute({
  method: "post",
  path: "/v1/cooks/{code}/finish",
  operationId: "finish_cook",
  summary: "Log a finished cook",
  description:
    "Logs a finished cook with the cook's rating, notes and changes. The log is public at once under the cook's " +
    "handle. Give the cook the log's url, and the photo_link: a private link, good for 24 hours, to add one photo. " +
    `Each cook is logged once. Needs a sudo.food sign-in. ${strangerText}`,
  "x-access": "cook",
  "x-effect": "write",
  request: {
    params: z.object({
      code: z
        .string()
        .openapi({ param: { name: "code", in: "path" }, description: "The cook code, or its last six characters.", example: "7f3k2q" }),
    }),
    body: { required: true, content: { "application/json": { schema: z.object(logFields).openapi({ example: { rating: 5, notes: "Silky." } }) } } },
  },
  responses: {
    ...created,
    400: errorResponse("rating, notes, changes or client_ref is not valid."),
    404: errorResponse("No cook of the signed-in cook's has that code."),
    409: errorResponse("The cook is not finished yet, or it is logged already."),
    ...signIn,
    ...writeLimitResponses,
  },
});

export const logCook = createRoute({
  method: "post",
  path: "/v1/logs",
  operationId: "log_cook",
  summary: "Log a cook",
  description:
    "Logs a cook of a recipe made without a sudo.food cook session: a rating, notes and changes, public at once " +
    "under the cook's handle. Give the cook the log's url, and the photo_link: a private link, good for 24 hours, " +
    `to add one photo. Needs a sudo.food sign-in. ${strangerText}`,
  "x-access": "cook",
  "x-effect": "write",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              recipe_id: z
                .string({ error: "recipe_id is a recipe id, like 'carbonara'." })
                .min(1, { error: "recipe_id is a recipe id, like 'carbonara'." })
                .openapi({ description: "The recipe cooked.", example: "carbonara" }),
              ...logFields,
            })
            .openapi({ example: { recipe_id: "carbonara", rating: 5, notes: "Silky." } }),
        },
      },
    },
  },
  responses: {
    ...created,
    400: errorResponse("recipe_id, rating, notes, changes or client_ref is not valid."),
    404: errorResponse("No recipe has that id. The message names the closest ids, or where to see them all."),
    409: errorResponse("The recipe is still a draft, or the cook has no handle yet."),
    ...signIn,
    ...writeLimitResponses,
  },
});

export const listCookLogs = createRoute({
  method: "get",
  path: "/v1/recipes/{id}/logs",
  operationId: "list_cook_logs",
  summary: "Cook logs of a recipe",
  description: `Lists the public cook logs of one recipe, newest first: rating, notes and changes under each cook's handle. ${strangerText}`,
  "x-access": "public",
  "x-effect": "read",
  request: {
    params: z.object({
      id: z.string().openapi({ param: { name: "id", in: "path" }, description: "The recipe id.", example: "carbonara" }),
    }),
    query: strictQuery(pageQuery),
  },
  responses: {
    ...listResponse("The recipe's logs, in pages."),
    400: errorResponse("limit or cursor is not valid."),
    404: errorResponse("No recipe has that id. The message names the closest ids, or where to see them all."),
    503: down,
    429: networkLimitResponse,
    500: serverErrorResponse,
  },
});

export const latestCooks = createRoute({
  method: "get",
  path: "/v1/logs",
  operationId: "latest_cooks",
  summary: "Latest cooks",
  description: `Lists the newest public cook logs of every recipe: rating, notes and changes under each cook's handle. ${strangerText}`,
  "x-access": "public",
  "x-effect": "read",
  request: { query: strictQuery(pageQuery) },
  responses: {
    ...listResponse("The newest logs, in pages."),
    400: errorResponse("limit or cursor is not valid."),
    503: down,
    429: networkLimitResponse,
    500: serverErrorResponse,
  },
});

export const logRoutes = [finishCook, logCook, listCookLogs, latestCooks];

const publicColumns = "id,handle,recipe_id,rating,notes,changes,created_at";
const ownColumns = "id,recipe_id,session_code,rating,notes,changes,created_at,deleted_at,profiles(handle)";

type OwnRow = Omit<Row, "handle"> & { session_code: string | null; deleted_at: string | null; profiles: { handle: string } };
const fromOwn = ({ profiles, ...row }: OwnRow): Row => ({ ...row, handle: profiles.handle });

// The database not answering, or answering with what no request can fix, reads as "not answering";
// a refused token stays the sign-in error that cookDb throws.
async function reach(request: Promise<Response>): Promise<Response> {
  try {
    return await request;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.error("cook logs: the database did not answer", err);
    throw unavailable();
  }
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    console.error("cook logs: the database answered", res.status, await res.text());
    throw unavailable();
  }
  return (await res.json()) as T;
}

const conflict = (message: string) => new ApiError(409, "conflict", message);

type LogInput = { rating: number; notes?: string; changes?: string; client_ref?: string };

// Written with the cook's own token: row-level security, the database's checks and the write ledger
// apply exactly as they do to a call straight at PostgREST.
async function writeLog(env: Env, cook: Cook, recipeId: string, input: LogInput, sessionCode?: string): Promise<{ status: 200 | 201; body: z.infer<typeof createdSchema> }> {
  const db = cookDb(env, cook.token);
  const origin = readConfig(env).publicOrigin;
  const answer = async (row: OwnRow, status: 200 | 201) => {
    const link = await photoLink(env, row.id);
    return { status, body: { ...view(fromOwn(row), origin), photo_link: link.url, photo_link_expires_at: link.expires_at } };
  };
  // The cook's own logs, deleted ones too; hidden ones the database never shows them.
  const own = async (column: string, value: string) =>
    (await json<OwnRow[]>(await reach(db(`/cook_logs?select=${ownColumns}&${column}=eq.${encodeURIComponent(value)}`))))[0];

  const res = await reach(
    db(`/cook_logs?select=${ownColumns}`, {
      method: "POST",
      headers: { prefer: "return=representation" },
      body: JSON.stringify({
        recipe_id: recipeId,
        session_code: sessionCode ?? null,
        rating: input.rating,
        notes: input.notes ?? "",
        changes: input.changes ?? "",
        client_ref: input.client_ref ?? null,
      }),
    }),
  );
  const refused = await writeRefusal(res);
  if (refused) throw refused;
  if (res.status !== 409) return answer((await json<OwnRow[]>(res))[0]!, 201);

  const failure = (await res.json()) as { code?: string; message?: string };
  if (failure.code === "23503") throw conflict(`Pick a handle first at ${origin}/auth/handle, then log the cook again.`);
  if (failure.code !== "23505") {
    console.error("cook logs: the database answered 409", failure.code);
    throw unavailable();
  }

  if (input.client_ref !== undefined) {
    const first = await own("client_ref", input.client_ref);
    if (first && first.deleted_at === null) {
      if (first.recipe_id === recipeId && first.session_code === (sessionCode ?? null)) return answer(first, 200);
      throw conflict("That client_ref was used for another cook.");
    }
    if (first || !failure.message?.includes("cook_logs_session_idx")) {
      throw conflict("That client_ref belongs to a log that is no longer shown. Send another one.");
    }
  }
  const logged = sessionCode === undefined ? undefined : await own("session_code", sessionCode);
  throw conflict(logged && logged.deleted_at === null ? `This cook is logged already: ${origin}/cooks/${logged.id}` : "This cook is logged already.");
}

// Logs of published recipes only: a row written straight at the database for any other id stays out.
const publishedIds = () =>
  catalog.all
    .filter((recipe) => recipe.status === "published")
    .map((recipe) => recipe.id)
    .join(",");

// Newest first, after the cursor's log. The key is checked strictly before it reaches the filter.
async function publicPage(env: Env, filter: string, limit: number, cursor?: string) {
  const key = keyOf(cursor);
  const at = key && encodeURIComponent(key.created_at);
  const after = key ? `&or=(created_at.lt.${at},and(created_at.eq.${at},id.lt.${key.id}))` : "";
  const rows = await json<Row[]>(
    await reach(
      publicDb(env)(
        `/public_cook_logs?select=${publicColumns}&recipe_id=in.(${publishedIds()})${filter}${after}&order=created_at.desc,id.desc&limit=${limit + 1}`,
      ),
    ),
  );
  const origin = readConfig(env).publicOrigin;
  return keyPage(
    rows.map((row) => view(row, origin)),
    limit,
  );
}

// One public log for its page, or undefined when it is unknown, hidden or deleted.
export async function publicLog(env: Env, id: string): Promise<(CookLog & { photo_key: string | null }) | undefined> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) return undefined;
  const rows = await json<(Row & { photo_key: string | null })[]>(
    await reach(publicDb(env)(`/public_cook_logs?select=${publicColumns},photo_key&id=eq.${id}&recipe_id=in.(${publishedIds()})`)),
  );
  return rows[0] && { ...view(rows[0], readConfig(env).publicOrigin), photo_key: rows[0].photo_key };
}

// Whether a photo belongs to a log the public sees. The caller checks the key's shape first.
export async function photoIsPublic(env: Env, key: string): Promise<boolean> {
  const rows = await json<unknown[]>(
    await reach(publicDb(env)(`/public_cook_logs?select=id&photo_key=eq.${key}&recipe_id=in.(${publishedIds()})`)),
  );
  return rows.length > 0;
}

export function addLogRoutes(app: OpenAPIHono<ApiEnv>) {
  return app
    .openapi(finishCook, async (c) => {
      const cook = c.get("cook");
      const { session } = await load(cookDb(c.env, cook.token), c.req.valid("param").code, new Date());
      if (session.state !== "finished") {
        throw new ApiError(409, "conflict", `This cook isn't finished yet. Go on with cook_next('${session.code}').`);
      }
      const { status, body } = await writeLog(c.env, cook, session.recipe_id, c.req.valid("json"), session.code);
      return c.json(body, status);
    })
    .openapi(logCook, async (c) => {
      const { recipe_id, ...input } = c.req.valid("json");
      const recipe = catalog.get(recipe_id);
      if (!recipe) throw new ApiError(404, "not_found", unknownRecipe(recipe_id, catalog.closest(recipe_id), readConfig(c.env).publicOrigin));
      if (recipe.status === "draft") throw new ApiError(409, "conflict", "That recipe is still a draft, so it can't be logged yet.");
      const { status, body } = await writeLog(c.env, c.get("cook"), recipe.id, input);
      return c.json(body, status);
    })
    .openapi(listCookLogs, async (c) => {
      const { id } = c.req.valid("param");
      const { limit, cursor } = c.req.valid("query");
      if (!catalog.get(id)) throw new ApiError(404, "not_found", unknownRecipe(id, catalog.closest(id), readConfig(c.env).publicOrigin));
      return c.json(await publicPage(c.env, `&recipe_id=eq.${encodeURIComponent(id)}`, limit, cursor), 200);
    })
    .openapi(latestCooks, async (c) => {
      const { limit, cursor } = c.req.valid("query");
      return c.json(await publicPage(c.env, "", limit, cursor), 200);
    });
}
