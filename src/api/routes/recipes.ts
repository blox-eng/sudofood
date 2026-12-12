import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { type ApiEnv, readerToken } from "../../auth/verify.ts";
import { db } from "../../store/db.ts";
import { privileged } from "../../store/privileged.ts";
import { type Catalog, fit, type Kitchen, needs } from "../../domain/fit.ts";
import { scaledIngredients } from "../../domain/resolve.ts";
import { servingsMessage } from "../../domain/scale.ts";
import { targetProblems } from "../../domain/standards.ts";
import {
  type Capability,
  type Equipment,
  type Ingredient,
  swapGradeProblems,
  type Technique,
  type Version,
  versionSchema as versionJsonSchema,
} from "../../domain/version.ts";
import { etagOf, ifMatches } from "../etag.ts";
import { ApiError, clip, errorResponse, strictQuery, unavailable } from "../errors.ts";
import type { FieldList } from "../filter.ts";
import { listQuery, listSchema } from "../list.ts";
import { attachmentSchema, expandAttachments, expandQuery } from "../attachment.ts";
import {
  checkDraft,
  draftChanged,
  draftError,
  draftRejected,
  draftResponses,
  draftWrite,
  idOf,
  ifMatch,
  listResponses,
  merged,
  notFound,
  publicRead,
  type Read,
  reader,
  readList,
  readRows,
  slug,
  uuidField,
} from "./catalog.ts";

const recipes: FieldList = {
  noun: "recipes",
  search: "search",
  fields: {
    id: { column: "id", type: "enum" },
    title: { column: "title", type: "text", sort: true },
    status: { column: "status", type: "enum" },
    level: { column: "level", type: "enum" },
    main: { column: "main", type: "enum" },
    total_minutes: { column: "total_minutes", type: "integer", sort: true },
    version: { column: "version", type: "integer" },
    "ingredients.tags": { column: "ingredient_tags", type: "array" },
    technique_ids: { column: "technique_ids", type: "array" },
    equipment_ids: { column: "equipment_ids", type: "array" },
    created_at: { column: "created_at", type: "date", sort: true },
    updated_at: { column: "updated_at", type: "date", sort: true },
  },
};

const versions: FieldList = {
  noun: "versions",
  key: "version",
  fields: {
    version: { column: "version", type: "integer", sort: true },
    status: { column: "status", type: "enum" },
    created_at: { column: "created_at", type: "date", sort: true },
  },
};

const capabilityAsk = z.object({ capability: z.string(), ask: z.string().openapi({ description: "What to tell the cook they lack." }) });
export const missing = z.union([
  capabilityAsk,
  z.object({ technique: z.string(), reason: z.string() }),
  z.object({ equipment: z.string(), reason: z.string() }),
]);
export const swap = z.object({
  step: z.int().openapi({ description: "The step's index, from 0." }),
  from: z.array(z.string()),
  to: z.array(z.string()),
  reason: z.string(),
});

const summarySchema = z
  .object({
    id: z.string(),
    uuid: uuidField,
    title: z.string(),
    version: z.int(),
    level: z.enum(["easy", "medium", "hard"]),
    main: z.string().openapi({ description: "The main ingredient's id." }),
    total_minutes: z.int().openapi({ description: "Minutes from the first step to the plate, waiting included." }),
    base_servings: z.int(),
    created_at: z.string(),
    updated_at: z.string(),
    fit: z
      .enum(["fits", "swaps", "missing"])
      .optional()
      .openapi({ description: "Signed in with a saved kitchen: the recipe fits it, fits with swaps, or needs something it lacks." }),
    swaps: z.array(swap).optional().openapi({ description: "With fit: swaps, each swap and why." }),
    missing: z.array(missing).optional().openapi({ description: "With fit: missing, what the kitchen lacks." }),
    needs: z.array(capabilityAsk).optional().openapi({ description: "Without a saved kitchen: every capability the recipe needs." }),
  })
  .openapi("RecipeSummary");

const recipeSchema = z
  .looseObject({
    id: z.string(),
    uuid: uuidField,
    status: z.enum(["published", "draft"]),
    version: z.int(),
    servings: z.int(),
    attachment_ids: z.array(z.uuid()).openapi({ description: "The recipe's photos; expand=attachments adds them with download addresses." }),
    attachments: z.array(attachmentSchema).optional(),
    based_on: z
      .object({ uuid: z.uuid(), version: z.int(), id: z.string(), title: z.string() })
      .nullable()
      .openapi({ description: "The recipe this one was made from, by a cook's replacements: credit it as Based on <title>." }),
    title: z.string(),
    base_servings: z.int(),
    main: z.string(),
    verify_fields: z.array(z.string()).openapi({ description: "JSON pointers to the figures that are estimates." }),
    ingredients: z.array(z.looseObject({ id: z.string(), grams: z.number().optional().openapi({ description: "Exact grams for these servings." }) })),
    steps: z.array(z.looseObject({ technique: z.string(), equipment_ids: z.array(z.string()) })),
  })
  .openapi("Recipe", { description: "A recipe's current version, its ingredients weighed for the servings asked for." });

const versionSchema = z
  .object({ recipe_id: z.string(), version: z.int(), status: z.enum(["published", "draft"]), title: z.string(), created_at: z.string() })
  .openapi("RecipeVersion");

export const versionBodySchema = versionSchema
  .omit({ title: true })
  .extend({ body: z.looseObject({}).openapi({ description: "The version as written, at its base servings." }) })
  .openapi("RecipeVersionBody");

const recipeId = z.string().openapi({ param: { name: "id", in: "path" }, description: "The recipe id.", example: "carbonara" });
const versionMessage = "version must be a whole number, 1 or more.";

const { 400: badRequest, 401: badSignIn, 429: tooMany, 500: failed, 503: down } = listResponses;

export const listRecipes = createRoute({
  ...publicRead,
  path: "/v1/recipes",
  operationId: "list_recipes",
  summary: "List recipes",
  description:
    "Lists the published recipes. Filter with Lucene, for example total_minutes:[* TO 40] AND ingredients.tags:egg. " +
    "Signed in with a saved kitchen, each recipe says whether it fits it (fit, with swaps or missing); without one, " +
    "each recipe lists the capabilities it needs.",
  request: { query: strictQuery(listQuery(recipes).shape) },
  responses: { 200: { description: "A page of recipes.", content: { "application/json": { schema: listSchema(summarySchema) } } }, ...listResponses },
});

export const getRecipe = createRoute({
  ...publicRead,
  path: "/v1/recipes/{id}",
  operationId: "get_recipe",
  summary: "Get a recipe",
  description:
    "Returns a recipe's current version with its ingredients weighed for the servings asked for, in exact grams. " +
    "A draft is returned to anyone with its id, with status: draft. A figure listed in verify_fields is not yet verified; say so to the cook.",
  request: {
    params: z.object({ id: recipeId }),
    query: strictQuery({
      servings: z.coerce
        .number({ error: servingsMessage })
        .int({ error: servingsMessage })
        .min(1, { error: servingsMessage })
        .max(100, { error: servingsMessage })
        .optional()
        .openapi({ description: "Servings, 1 to 100. Defaults to the recipe's base servings.", example: 4 }),
      ...expandQuery,
    }),
  },
  responses: {
    200: { description: "The recipe, weighed.", content: { "application/json": { schema: recipeSchema } } },
    400: badRequest,
    401: badSignIn,
    404: errorResponse("No recipe has that id. The detail names the closest ids, or where to see them all."),
    429: tooMany,
    500: failed,
    503: down,
  },
});

export const listRecipeVersions = createRoute({
  ...publicRead,
  path: "/v1/recipes/{id}/versions",
  operationId: "list_recipe_versions",
  summary: "List a recipe's versions",
  description: "Lists the published versions of a recipe. A published version never changes; a cook keeps the version it started from.",
  request: { params: z.object({ id: recipeId }), query: strictQuery(listQuery(versions).shape) },
  responses: {
    200: { description: "A page of versions.", content: { "application/json": { schema: listSchema(versionSchema) } } },
    ...listResponses,
    404: errorResponse("No recipe has that id. The detail names the closest ids."),
  },
});

export const getRecipeVersion = createRoute({
  ...publicRead,
  path: "/v1/recipes/{id}/versions/{version}",
  operationId: "get_recipe_version",
  summary: "Get a recipe version",
  description: "Returns one version of a recipe as written, at its base servings.",
  request: {
    params: z.object({
      id: recipeId,
      version: z.coerce
        .number({ error: versionMessage })
        .int({ error: versionMessage })
        .min(1, { error: versionMessage })
        .openapi({ param: { name: "version", in: "path" }, description: "The version number.", example: 1 }),
    }),
  },
  responses: {
    200: { description: "The version.", content: { "application/json": { schema: versionBodySchema } } },
    400: badRequest,
    401: badSignIn,
    404: errorResponse("No recipe has that id, or it has no such version."),
    429: tooMany,
    500: failed,
    503: down,
  },
});

const versionFields = {
  title: z.string().openapi({ description: "Up to 200 characters, no markup." }),
  base_servings: z.int().openapi({ description: "The servings the grams are written for." }),
  main: z.string().openapi({ description: "The id of the recipe's one main ingredient." }),
  level: z.enum(["easy", "medium", "hard"]),
  total_minutes: z.int().openapi({ description: "Minutes from the first step to the plate, waiting included." }),
  active_minutes: z.int().optional(),
  verify_fields: z.array(z.string()).openapi({ description: "JSON pointers to the figures nobody has cooked and checked yet, such as /steps/2/target." }),
  ingredients: z
    .array(z.looseObject({ id: z.string(), name: z.string(), grams: z.number().optional() }))
    .openapi({ description: "Each with id, name, tags, part, role, and grams for base_servings; get_recipe shows the full form." }),
  steps: z
    .array(z.looseObject({ label: z.string(), text: z.string(), technique: z.string() }))
    .openapi({ description: "Each with label, text, technique, equipment_ids, ingredient_ids, and a target where it heats food." }),
};
const recipePhotos = z
  .array(z.uuid({ error: "attachment_ids holds attachment ids, UUIDs." }))
  .openapi({ description: "The recipe's photos: ids of your confirmed uploads." });
const createRecipeBody = z.strictObject({ ...versionFields, attachment_ids: recipePhotos.optional() });
const updateRecipeBody = z.strictObject({
  ...(Object.fromEntries(Object.entries(versionFields).map(([key, field]) => [key, field.optional()])) as {
    [Key in keyof typeof versionFields]: z.ZodOptional<(typeof versionFields)[Key]>;
  }),
  active_minutes: z.int().nullable().optional().openapi({ description: "null removes it." }),
  attachment_ids: recipePhotos.optional(),
});
const versionEtag = { ETag: { description: "The version's ETag; send it back as If-Match.", schema: { type: "string" as const } } };
export const draftVersionResponse = (description: string) => ({
  description,
  headers: versionEtag,
  content: { "application/json": { schema: versionBodySchema } },
});

export const createRecipe = createRoute({
  ...draftWrite,
  method: "post",
  path: "/v1/recipes",
  operationId: "create_recipe",
  summary: "Send a recipe",
  description:
    "Sends a recipe as a draft, version 1: the fields get_recipe_version shows in body, with grams for base_servings. " +
    "The server gives it an id (recipe_id); anyone with the id reads it, marked draft, and it is absent from lists and cooks until the owner publishes it. " +
    "Needs a sudo.food sign-in.",
  request: { body: { required: true, content: { "application/json": { schema: createRecipeBody } } } },
  responses: {
    201: draftVersionResponse("The draft, version 1."),
    400: errorResponse("The body is not a recipe. The detail names the field."),
    422: errorResponse("attachment_ids names a file that is not yours, or not yet confirmed."),
    ...draftResponses,
  },
});

export const updateRecipe = createRoute({
  ...draftWrite,
  method: "patch",
  path: "/v1/recipes/{id}",
  operationId: "update_recipe",
  summary: "Change a recipe of yours",
  description:
    "Changes the fields it is sent of your recipe's newest version (a JSON Merge Patch at the top level: a field sent replaces the one before). " +
    "A draft version changes in place; a published recipe gets a new draft version, and its published versions never change. " +
    "With If-Match, it changes only the version of that ETag. Needs a sudo.food sign-in.",
  request: {
    params: z.object({ id: recipeId }),
    headers: ifMatch,
    body: { required: true, content: { "application/merge-patch+json": { schema: updateRecipeBody }, "application/json": { schema: updateRecipeBody } } },
  },
  responses: {
    200: draftVersionResponse("The draft version, changed or new."),
    400: errorResponse("The body is not a recipe patch. The detail names the field."),
    404: errorResponse("No recipe of yours has that id."),
    409: errorResponse("The owner rejected the recipe, or attachment_ids was sent for a published recipe, whose photos are the owner's to change."),
    412: errorResponse("The recipe changed since the ETag in If-Match. Read it again and send the change again."),
    422: errorResponse("attachment_ids names a file that is not yours, or not yet confirmed."),
    ...draftResponses,
  },
});

export const recipeRoutes = [listRecipes, getRecipe, createRecipe, updateRecipe, listRecipeVersions, getRecipeVersion];

export type VersionRow = z.infer<typeof versionBodySchema>;
export const versionColumns = "recipe_id,version,status,created_at,body";

type RecipeRow = {
  id: string;
  uuid: string;
  status: "published" | "draft";
  current_version: number | null;
  attachment_ids: string[];
  based_on_uuid: string | null;
  based_on_version: number | null;
};

// A draft is visible to anyone who has its id, but row-level security shows it to its author alone,
// so the service key reads a recipe's rows by its exact id, and never a list.
const byLink = (env: Env): Read => (path) => privileged(env, path);

async function findRecipe(env: Env, read: Read, idOrUuid: string): Promise<RecipeRow> {
  const id = await idOf(byLink(env), "recipes", idOrUuid);
  const rows = slug.test(id)
    ? await readRows<RecipeRow>(byLink(env), `/recipes?select=id,uuid,status,current_version,attachment_ids,based_on_uuid,based_on_version&id=eq.${id}&status=in.(published,draft)`)
    : [];
  if (rows[0] === undefined) throw await notFound(read, "recipes", "recipe", id, "See them all at /v1/recipes.");
  return rows[0];
}

// A published recipe's current version, or a draft's newest.
export async function currentVersion(env: Env, read: Read, idOrUuid: string) {
  const recipe = await findRecipe(env, read, idOrUuid);
  const { id } = recipe;
  const which = recipe.current_version === null ? "order=version.desc&limit=1" : `version=eq.${recipe.current_version}`;
  const [row] = await readRows<{ version: number; body: Version }>(
    byLink(env),
    `/recipe_versions?select=version,body&recipe_id=eq.${id}&status=in.(published,draft)&${which}`,
  );
  if (row === undefined) throw new ApiError(404, "not-found", `The recipe '${id}' has no version to read yet.`);
  return { recipe, row };
}

// The recipe a recipe was made from, by its uuid, with its id and title as they are now.
async function basedOn(env: Env, recipe: RecipeRow): Promise<z.infer<typeof recipeSchema>["based_on"]> {
  if (recipe.based_on_uuid === null || recipe.based_on_version === null) return null;
  const [parent] = await readRows<{ id: string; title: string }>(byLink(env), `/recipes?select=id,title&uuid=eq.${recipe.based_on_uuid}`);
  if (parent === undefined) return null;
  const [current] = await readRows<{ title: string }>(byLink(env), `/recipes_current?select=title&id=eq.${parent.id}`);
  return { uuid: recipe.based_on_uuid, version: recipe.based_on_version, id: parent.id, title: current?.title ?? parent.title };
}

// What each recipe is matched against: a signed-in cook's saved kitchen gives fit, else needs.
async function matcher(read: Read, signedIn: boolean) {
  const [kitchens, techniques, equipment, capabilities] = await Promise.all([
    signedIn ? readRows<Kitchen>(read, "/kitchens?select=equipment_ids,pantry,avoided_technique_ids") : [],
    readRows<Technique>(read, "/techniques?select=id,name,needs&status=eq.published"),
    readRows<Equipment>(read, "/equipment?select=id,name,capability_ids,basic&status=eq.published"),
    readRows<Capability>(read, "/capabilities?select=id,ask"),
  ]);
  const catalog: Catalog = { recipes: [], ingredients: [], techniques, equipment, capabilities };
  const kitchen = kitchens[0];
  return (version: Version) => (kitchen ? fit(version, kitchen, catalog) : { needs: needs(version, catalog) });
}

// The target rule (src/domain/standards.ts) over the techniques the reader sees. A technique it cannot
// see counts as one that heats, so naming an unknown technique never skips the rule.
export async function draftTargetProblems(read: Read, body: Version): Promise<string[]> {
  const ids = [...new Set(body.steps.map((step) => step.technique))];
  const rows = await readRows<{ id: string; heats: boolean }>(read, `/techniques?select=id,heats&id=in.(${ids.join(",")})`);
  return targetProblems(body, (id) => rows.find((row) => row.id === id)?.heats ?? true);
}

export async function checkRecipeDraft(read: Read, body: Record<string, unknown>) {
  checkDraft(versionJsonSchema, body);
  const unsafe = await draftTargetProblems(read, body as unknown as Version);
  if (unsafe.length > 0) throw new ApiError(400, "bad-request", `The draft is not safe: ${unsafe.join(" ")}`);
  const ingredients = await readRows<Ingredient>(read, "/ingredients?select=id,name,tags,grade_scale");
  const grades = swapGradeProblems(body as unknown as Version, ingredients);
  if (grades.length > 0) throw new ApiError(400, "bad-request", `The draft is not valid: ${grades.join("; ")}`);
}

// Link ids name rows only the server makes (0029): an author sends codes.
function refuseLinkIds(sent: { ingredients?: unknown }) {
  const lines = Array.isArray(sent.ingredients) ? (sent.ingredients as { link_ids?: unknown; swaps?: { link_ids?: unknown }[] }[]) : [];
  const smuggled = lines.some((line) => line?.link_ids !== undefined || (Array.isArray(line?.swaps) && line.swaps.some((swap) => swap?.link_ids !== undefined)));
  if (smuggled) throw new ApiError(400, "bad-request", "link_ids are set by sudo.food; send codes.");
}

type SummaryRow = Omit<z.infer<typeof summarySchema>, "base_servings" | "fit" | "swaps" | "missing" | "needs"> & { body: Version };

export function addRecipeRoutes(app: OpenAPIHono<ApiEnv>) {
  return app
    .openapi(listRecipes, async (c) => {
      const token = await readerToken(c);
      const read = db(c.env, token);
      const select = "id,uuid,title,version,level,main,total_minutes,created_at,updated_at,body";
      const [page, fitOf] = await Promise.all([
        readList<SummaryRow>(read, "recipes_current", c.req.valid("query"), recipes, { select, status: "eq.published" }),
        matcher(read, token !== undefined),
      ]);
      const items = page.items.map(({ body, ...row }) => ({ ...row, base_servings: body.base_servings, ...fitOf(body) }));
      return c.json({ items, next: page.next }, 200);
    })
    .openapi(getRecipe, async (c) => {
      const read = await reader(c);
      const { recipe, row } = await currentVersion(c.env, read, c.req.valid("param").id);
      const { id, uuid } = recipe;
      const { servings = row.body.base_servings, expand } = c.req.valid("query");
      const ingredients = scaledIngredients(row.body, servings);
      const body = {
        ...row.body,
        id,
        uuid,
        status: recipe.status,
        version: row.version,
        servings,
        ingredients,
        attachment_ids: recipe.attachment_ids,
        based_on: await basedOn(c.env, recipe),
      };
      c.header("etag", await etagOf(body));
      if (expand === undefined) return c.json(body, 200);
      return c.json({ ...body, attachments: await expandAttachments(c.env, byLink(c.env), recipe.attachment_ids) }, 200);
    })
    .openapi(createRecipe, async (c) => {
      const { attachment_ids = [], ...body } = c.req.valid("json");
      refuseLinkIds(body);
      const write = db(c.env, c.get("cook").token);
      await checkRecipeDraft(write, body);
      const res = await write("/rpc/create_recipe_draft", { method: "POST", body: JSON.stringify({ title: body.title, attachment_ids, body }) });
      if (!res.ok) throw await draftError(res, "a recipe draft");
      const id = (await res.json()) as string;
      const [row] = await readRows<VersionRow>(write, `/recipe_versions?select=${versionColumns}&recipe_id=eq.${id}&version=eq.1`);
      if (row === undefined) throw unavailable();
      c.header("etag", await etagOf(row));
      return c.json(row, 201);
    })
    .openapi(updateRecipe, async (c) => {
      const { attachment_ids, ...patch } = c.req.valid("json");
      refuseLinkIds(patch);
      const wanted = c.req.valid("header")["if-match"];
      const write = db(c.env, c.get("cook").token);
      const id = await idOf(write, "recipes", c.req.valid("param").id);
      const notYours = new ApiError(404, "not-found", `No recipe of yours '${clip(id)}'.`);
      if (!slug.test(id)) throw notYours;
      const [recipe] = await readRows<{ title: string; status: string; author_id: string | null }>(
        write,
        `/recipes?select=title,status,author_id&id=eq.${id}`,
      );
      if (recipe === undefined || recipe.author_id !== c.get("cook").userId) throw notYours;
      if (recipe.status === "rejected") throw draftRejected();
      if (attachment_ids !== undefined && recipe.status !== "draft") {
        throw new ApiError(409, "published-recipe", "A published recipe's photos are the owner's to change.");
      }
      const [newest] = await readRows<VersionRow>(write, `/recipe_versions?select=${versionColumns}&recipe_id=eq.${id}&order=version.desc&limit=1`);
      if (newest === undefined) throw unavailable();
      if (wanted !== undefined && !ifMatches(wanted, await etagOf(newest))) throw draftChanged();
      const body = merged(newest.body, patch);
      await checkRecipeDraft(write, body);

      // A draft version changes in place; after a published or rejected one comes the next version.
      const res =
        newest.status === "draft"
          ? await write(`/recipe_versions?recipe_id=eq.${id}&version=eq.${newest.version}&status=eq.draft&select=${versionColumns}`, {
              method: "PATCH",
              headers: { prefer: "return=representation" },
              body: JSON.stringify({ body }),
            })
          : await write(`/recipe_versions?select=${versionColumns}`, {
              method: "POST",
              headers: { prefer: "return=representation" },
              body: JSON.stringify({ recipe_id: id, version: newest.version + 1, body }),
            });
      if (!res.ok) {
        // Another change wrote the next version first.
        if (((await res.clone().json().catch(() => ({}))) as { code?: string }).code === "23505") throw draftChanged();
        throw await draftError(res, "a recipe change");
      }
      const [row] = (await res.json()) as VersionRow[];
      if (row === undefined) throw draftChanged();

      const title = body.title as string;
      const recipePatch = { ...(recipe.status === "draft" && title !== recipe.title ? { title } : {}), ...(attachment_ids ? { attachment_ids } : {}) };
      if (Object.keys(recipePatch).length > 0) {
        const named = await write(`/recipes?id=eq.${id}&status=eq.draft`, { method: "PATCH", body: JSON.stringify(recipePatch) });
        if (!named.ok) throw await draftError(named, "a recipe's title or photos");
      }
      c.header("etag", await etagOf(row));
      return c.json(row, 200);
    })
    .openapi(listRecipeVersions, async (c) => {
      const read = await reader(c);
      const { id } = await findRecipe(c.env, read, c.req.valid("param").id);
      const page = await readList<z.infer<typeof versionSchema>>(read, "recipe_versions", c.req.valid("query"), versions, {
        select: "recipe_id,version,status,title:body->>title,created_at",
        recipe_id: `eq.${id}`,
        status: "eq.published",
      });
      return c.json(page, 200);
    })
    .openapi(getRecipeVersion, async (c) => {
      const { version } = c.req.valid("param");
      const { id } = await findRecipe(c.env, await reader(c), c.req.valid("param").id);
      const [row] = await readRows<z.infer<typeof versionBodySchema>>(
        byLink(c.env),
        `/recipe_versions?select=recipe_id,version,status,created_at,body&recipe_id=eq.${id}&version=eq.${version}&status=in.(published,draft)`,
      );
      if (row === undefined) throw new ApiError(404, "not-found", `The recipe '${id}' has no version ${version}.`);
      c.header("etag", await etagOf(row));
      return c.json(row, 200);
    });
}
