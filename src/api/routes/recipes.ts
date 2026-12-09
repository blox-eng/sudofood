import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { type ApiEnv, readerToken } from "../../auth/verify.ts";
import { readConfig } from "../../config.ts";
import { db } from "../../store/db.ts";
import { type Catalog, fit, type Kitchen, needs } from "../../domain/fit.ts";
import { scaledIngredients } from "../../domain/resolve.ts";
import { servingsMessage } from "../../domain/scale.ts";
import type { Capability, Equipment, Technique, Version } from "../../domain/version.ts";
import { etagOf } from "../etag.ts";
import { ApiError, errorResponse, strictQuery } from "../errors.ts";
import type { FieldList } from "../filter.ts";
import { listQuery, listSchema } from "../list.ts";
import { attachmentSchema, expandAttachments, expandQuery } from "../attachment.ts";
import { listResponses, notFound, publicRead, type Read, reader, readList, readRows, slug } from "./catalog.ts";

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
export const missing = z.union([capabilityAsk, z.object({ technique: z.string(), reason: z.string() })]);
export const swap = z.object({
  step: z.int().openapi({ description: "The step's index, from 0." }),
  from: z.array(z.string()),
  to: z.array(z.string()),
  reason: z.string(),
});

const summarySchema = z
  .object({
    id: z.string(),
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
    status: z.enum(["published", "draft"]),
    version: z.int(),
    servings: z.int(),
    attachment_ids: z.array(z.uuid()).openapi({ description: "The recipe's photos; expand=attachments adds them with download addresses." }),
    attachments: z.array(attachmentSchema).optional(),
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

const versionBodySchema = versionSchema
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

export const recipeRoutes = [listRecipes, getRecipe, listRecipeVersions, getRecipeVersion];

type RecipeRow = { id: string; status: "published" | "draft"; current_version: number | null; attachment_ids: string[] };

async function findRecipe(read: Read, id: string, origin: string): Promise<RecipeRow> {
  const rows = slug.test(id)
    ? await readRows<RecipeRow>(read, `/recipes?select=id,status,current_version,attachment_ids&id=eq.${id}&status=in.(published,draft)`)
    : [];
  if (rows[0] === undefined) throw await notFound(read, "recipes", "recipe", id, `See all recipes at ${origin}/recipes/.`);
  return rows[0];
}

// A published recipe's current version, or a draft's newest.
export async function currentVersion(read: Read, id: string, origin: string) {
  const recipe = await findRecipe(read, id, origin);
  const which = recipe.current_version === null ? "order=version.desc&limit=1" : `version=eq.${recipe.current_version}`;
  const [row] = await readRows<{ version: number; body: Version }>(
    read,
    `/recipe_versions?select=version,body&recipe_id=eq.${id}&status=in.(published,draft)&${which}`,
  );
  if (row === undefined) throw new ApiError(404, "not-found", `The recipe '${id}' has no version to read yet.`);
  return { recipe, row };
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

type SummaryRow = Omit<z.infer<typeof summarySchema>, "base_servings" | "fit" | "swaps" | "missing" | "needs"> & { body: Version };

export function addRecipeRoutes(app: OpenAPIHono<ApiEnv>) {
  return app
    .openapi(listRecipes, async (c) => {
      const token = await readerToken(c);
      const read = db(c.env, token);
      const select = "id,title,version,level,main,total_minutes,created_at,updated_at,body";
      const [page, fitOf] = await Promise.all([
        readList<SummaryRow>(read, "recipes_current", c.req.valid("query"), recipes, { select, status: "eq.published" }),
        matcher(read, token !== undefined),
      ]);
      const items = page.items.map(({ body, ...row }) => ({ ...row, base_servings: body.base_servings, ...fitOf(body) }));
      return c.json({ items, next: page.next }, 200);
    })
    .openapi(getRecipe, async (c) => {
      const read = await reader(c);
      const { id } = c.req.valid("param");
      const { recipe, row } = await currentVersion(read, id, readConfig(c.env).publicOrigin);
      const { servings = row.body.base_servings, expand } = c.req.valid("query");
      const ingredients = scaledIngredients(row.body, servings);
      const body = { ...row.body, id, status: recipe.status, version: row.version, servings, ingredients, attachment_ids: recipe.attachment_ids };
      c.header("etag", await etagOf(body));
      if (expand === undefined) return c.json(body, 200);
      return c.json({ ...body, attachments: await expandAttachments(c.env, read, recipe.attachment_ids) }, 200);
    })
    .openapi(listRecipeVersions, async (c) => {
      const read = await reader(c);
      const { id } = c.req.valid("param");
      await findRecipe(read, id, readConfig(c.env).publicOrigin);
      const page = await readList<z.infer<typeof versionSchema>>(read, "recipe_versions", c.req.valid("query"), versions, {
        select: "recipe_id,version,status,title:body->>title,created_at",
        recipe_id: `eq.${id}`,
        status: "eq.published",
      });
      return c.json(page, 200);
    })
    .openapi(getRecipeVersion, async (c) => {
      const read = await reader(c);
      const { id, version } = c.req.valid("param");
      await findRecipe(read, id, readConfig(c.env).publicOrigin);
      const [row] = await readRows<z.infer<typeof versionBodySchema>>(
        read,
        `/recipe_versions?select=recipe_id,version,status,created_at,body&recipe_id=eq.${id}&version=eq.${version}&status=in.(published,draft)`,
      );
      if (row === undefined) throw new ApiError(404, "not-found", `The recipe '${id}' has no version ${version}.`);
      c.header("etag", await etagOf(row));
      return c.json(row, 200);
    });
}
