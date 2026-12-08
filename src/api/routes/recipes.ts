import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { ApiEnv } from "../../auth/verify.ts";
import { readConfig } from "../../config.ts";
import { catalog } from "../../domain/catalog.ts";
import type { Recipe } from "../../domain/recipe.ts";
import { scale, servingsMessage } from "../../domain/scale.ts";
import { ApiError, clip, errorResponse, networkLimitResponse, serverErrorResponse, strictQuery } from "../errors.ts";
import { page, pageQuery, pageSchema } from "../list.ts";

const weight = {
  grams_exact: z.number().nullable().openapi({ description: "Grams for these servings, unrounded. null in a draft." }),
  grams: z.number().nullable().openapi({ description: "Grams to weigh: whole grams from 10 g, one decimal below." }),
};
const photo = z.string().nullable().openapi({ description: "Absolute link to the photo; null when there is none." });
const verify = z.boolean().openapi({ description: "true: not yet verified by cooking it." });

export const stepSchema = z
  .object({
    group: z.enum(["preparation", "integration"]),
    part: z.string().optional(),
    label: z.string(),
    text: z.string(),
    uses: z.array(z.object({ id: z.string(), name: z.string(), ...weight })),
    heat_c: z.number().optional(),
    minutes: z.number().optional(),
    done_when: z.string().optional(),
    checkpoint: z
      .object({ question: z.string(), answers: z.array(z.enum(["yes", "partly", "no"])), fix: z.string() })
      .optional(),
    wait_hours: z.object({ min: z.number(), max: z.number() }).optional(),
    photo,
    verify,
  })
  .openapi("Step");

const summarySchema = z
  .object({
    id: z.string(),
    title: z.string(),
    level: z.enum(["easy", "medium", "hard"]),
    total_minutes: z.number().openapi({ description: "Minutes from the first step to the plate, waiting included." }),
    active_minutes: z.number().openapi({ description: "Minutes of hands-on work." }),
    base_servings: z.number(),
    cover: photo,
    verify_fields: z.array(z.string()).openapi({ description: "Which of these figures are estimates." }),
  })
  .openapi("RecipeSummary");

const recipeSchema = summarySchema
  .extend({
    status: z.enum(["published", "draft"]),
    main: z.string().openapi({ description: "The ingredient that is 100% in the percentages." }),
    serves: z.number(),
    ingredients: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        tags: z.array(z.string()),
        part: z.string(),
        ...weight,
        pct: z.number().nullable().openapi({ description: "Weight as a percentage of the main ingredient." }),
        swaps: z.array(z.object({ id: z.string(), name: z.string(), ...weight, note: z.string().optional(), verify })),
        verify,
      }),
    ),
    equipment: z.array(z.object({ id: z.string(), name: z.string(), icon: z.string(), verify })),
    steps: z.array(stepSchema),
    failure_modes: z.array(
      z.object({ symptoms: z.array(z.string()), step: z.number(), cause: z.string(), fix: z.string(), verify }),
    ),
  })
  .openapi("Recipe");

const findSchema = pageSchema(summarySchema).extend({
  match: z.enum(["all", "partial"]).openapi({
    description: "all: every recipe uses every ingredient asked for. partial: none does, so these use some, most first.",
  }),
  unmatched_terms: z.array(z.string()).openapi({ description: "Ingredients asked for that no recipe uses." }),
});

// Stored as recipes/photos/<id>/<file>; served by the site build under /photos/recipes/<id>/<file>.
function photoUrl(origin: string, path: string | undefined): string | null {
  return path === undefined ? null : `${origin}/photos/recipes/${path.replace(/^recipes\/photos\//, "")}`;
}

function summary(recipe: Recipe, origin: string): z.infer<typeof summarySchema> {
  const { id, title, level, total_minutes, active_minutes, base_servings, cover, verify_fields } = recipe;
  return { id, title, level, total_minutes, active_minutes, base_servings, cover: photoUrl(origin, cover), verify_fields };
}

export function scaled(recipe: Recipe, serves: number, origin: string): z.infer<typeof recipeSchema> {
  const weights = scale(recipe, serves).ingredients;
  const byId = new Map(recipe.ingredients.map((ingredient, i) => [ingredient.id, { ingredient, weight: weights[i]! }]));

  return {
    ...recipe,
    cover: photoUrl(origin, recipe.cover),
    serves,
    ingredients: recipe.ingredients.map((ingredient, i) => {
      const { grams_exact, grams, pct, swaps } = weights[i]!;
      return {
        ...ingredient,
        grams_exact,
        grams,
        pct,
        swaps: ingredient.swaps.map((swap, j) => ({ ...swap, grams_exact: swaps[j]!.grams_exact, grams: swaps[j]!.grams })),
      };
    }),
    steps: recipe.steps.map((step) => ({
      ...step,
      photo: photoUrl(origin, step.photo),
      uses: step.uses.map((id) => {
        const { ingredient, weight } = byId.get(id)!;
        return { id, name: ingredient.name, grams_exact: weight.grams_exact, grams: weight.grams };
      }),
    })),
  };
}

const exampleOrigin = "https://sudo.food";

function findBody(search: { maxTotal?: number; terms?: string[] }, limit: number, origin: string, cursor?: string) {
  const { recipes, match, unmatched } = catalog.find(search);
  const found = page(recipes.map((recipe) => summary(recipe, origin)), limit, cursor);
  return { ...found, match, unmatched_terms: unmatched };
}

export const findRecipes = createRoute({
  method: "get",
  path: "/v1/recipes",
  operationId: "find_recipes",
  summary: "Find recipes",
  description:
    "Lists the published recipes that are done within a total time and use every ingredient named. " +
    "Ingredients match by name, id or tag, singular or plural (\"eggs\" finds \"egg\", \"pasta\" finds tagliatelle). " +
    "When no recipe uses them all, it lists the recipes that use some, most first, with match: partial and the " +
    "ingredients no recipe uses in unmatched_terms. Leave both out to list every recipe.",
  "x-access": "public",
  "x-effect": "read",
  request: {
    query: strictQuery({
      max_total: z.coerce
        .number({ error: "max_total must be a whole number of minutes, 1 or more." })
        .int()
        .min(1)
        .optional()
        .openapi({ description: "Most minutes from the first step to the plate, waiting included.", example: 40 }),
      ingredients: z
        .string({ error: "Give 'ingredients' once, as a comma-separated list." })
        .optional()
        .openapi({ description: "Ingredients the recipe must use, separated by commas.", example: "pasta,eggs" }),
      ...pageQuery,
    }),
  },
  responses: {
    200: {
      description: "The recipes that match, in pages.",
      content: {
        "application/json": {
          schema: findSchema,
          example: findBody({ maxTotal: 40, terms: ["pasta", "eggs"] }, 20, exampleOrigin),
        },
      },
    },
    400: errorResponse("A query value is not valid, or the query has a key this operation does not take."),
    429: networkLimitResponse,
    500: serverErrorResponse,
  },
});

export const getRecipe = createRoute({
  method: "get",
  path: "/v1/recipes/{id}",
  operationId: "get_recipe",
  summary: "Get a recipe",
  description:
    "Returns one recipe scaled to the servings asked for: ingredients in grams with their percentage of the main " +
    "ingredient, swaps, equipment, preparation and integration steps with the weights each step uses, and the " +
    "failure modes. A figure with verify: true is not yet verified; say so to the cook.",
  "x-access": "public",
  "x-effect": "read",
  request: {
    params: z.object({
      id: z.string().openapi({ param: { name: "id", in: "path" }, description: "The recipe id.", example: "carbonara" }),
    }),
    query: strictQuery({
      serves: z.coerce
        .number({ error: servingsMessage })
        .int()
        .min(1)
        .max(100)
        .optional()
        .openapi({ description: "Servings, 1 to 100. Defaults to the recipe's base servings.", example: 4 }),
    }),
  },
  responses: {
    200: {
      description: "The recipe, scaled.",
      content: { "application/json": { schema: recipeSchema, example: scaled(catalog.get("carbonara")!, 4, exampleOrigin) } },
    },
    400: errorResponse("serves is not a whole number from 1 to 100."),
    404: errorResponse("No recipe has that id. The message names the closest ids, or where to see them all."),
    429: networkLimitResponse,
    500: serverErrorResponse,
  },
});

export const recipeRoutes = [findRecipes, getRecipe];

export function addRecipeRoutes(app: OpenAPIHono<ApiEnv>) {
  return app
    .openapi(findRecipes, (c) => {
      const { max_total, ingredients, limit, cursor } = c.req.valid("query");
      const search = { maxTotal: max_total, terms: ingredients?.split(",") };
      return c.json(findBody(search, limit, readConfig(c.env).publicOrigin, cursor), 200);
    })
    .openapi(getRecipe, (c) => {
      const { id } = c.req.valid("param");
      const origin = readConfig(c.env).publicOrigin;
      const recipe = catalog.get(id);
      if (!recipe) throw new ApiError(404, "not_found", unknownRecipe(id, catalog.closest(id), origin));
      return c.json(scaled(recipe, c.req.valid("query").serves ?? recipe.base_servings, origin), 200);
    });
}

export function unknownRecipe(id: string, closest: string[], origin: string): string {
  const close = closest.map((candidate) => `'${candidate}'`);
  if (close.length === 0) return `No recipe '${clip(id)}'. See all recipes at ${origin}/cookbook/.`;
  const options = close.length === 1 ? close[0] : `${close.slice(0, -1).join(", ")} or ${close.at(-1)}`;
  return `No recipe '${clip(id)}'. Did you mean ${options}?`;
}
