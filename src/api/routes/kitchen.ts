import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { ApiEnv } from "../../auth/verify.ts";
import { readConfig } from "../../config.ts";
import { catalog } from "../../domain/catalog.ts";
import { convert, parseQuantity } from "../../domain/convert.ts";
import { debugDinner } from "../../domain/debug.ts";
import { findStandards, standards } from "../../domain/standards.ts";
import { ApiError, clip, errorResponse, networkLimitResponse, serverErrorResponse, strictQuery } from "../errors.ts";
import { page, pageQuery, pageSchema } from "../list.ts";
import { unknownRecipe } from "./recipes.ts";

const verify = z.boolean().openapi({ description: "true: not yet verified against its source; say so to the cook." });

const standardSchema = z
  .object({
    id: z.string(),
    food: z.string().openapi({ description: "What the standard covers, in the source's words." }),
    names: z.array(z.string()).openapi({ description: "Foods this standard answers to." }),
    core_c: z.number().openapi({ description: "Safe minimum core temperature in °C, rounded to whole degrees." }),
    core_f: z.number().openapi({ description: "The same temperature in °F, as the source gives it." }),
    rest_minutes: z.number().openapi({ description: "Minutes to rest after cooking before carving or eating; 0 for none." }),
    note: z.string().nullable().openapi({ description: "A condition the source attaches; null when there is none." }),
    source: z.object({
      name: z.string(),
      url: z.string(),
      archived: z.string().openapi({ description: "A dated copy of the source page." }),
      licence: z.string(),
    }),
    verify,
  })
  .openapi("Standard");

const convertedSchema = z
  .object({
    amount: z.number().openapi({ description: "The amount converted: whole grams from 10 g, one decimal below; whole degrees." }),
    unit: z.enum(["g", "°C", "°F"]),
    ingredient: z.string().nullable().openapi({ description: "The ingredient as given; null when none was." }),
    source: z.string().nullable().openapi({ description: "Where the factor or density comes from; null for temperatures." }),
    verify,
  })
  .openapi("Converted");

const causeSchema = z.object({
  cause: z.string(),
  fix: z.string(),
  step: z.number().openapi({ description: "The step where it goes wrong, counted from 1." }),
  step_label: z.string(),
  verify,
  note: z.string().nullable().openapi({ description: "\"not yet verified\" while verify is true." }),
});

const diagnosisSchema = z
  .object({
    recipe: z.string(),
    symptom: z.string(),
    causes: z.array(causeSchema).openapi({ description: "The likely causes, best match first; empty when none is known." }),
    message: z.string().nullable().openapi({ description: "What to tell the cook when no cause is known; null otherwise." }),
  })
  .openapi("Diagnosis");

const recipeId = z.object({
  id: z.string().openapi({ param: { name: "id", in: "path" }, description: "The recipe id.", example: "porchetta" }),
});

const symptomMessage = "Say what went wrong, like 'skin went chewy'.";
const convertMessage = "Give text, like '2 cups flour', or an amount and a unit.";

export const getStandards = createRoute({
  method: "get",
  path: "/v1/standards",
  operationId: "get_standards",
  summary: "Get safe core temperatures",
  description:
    "Returns the safe minimum core temperature for a food in °C and °F, the rest time after cooking and the " +
    "public source it comes from. Name a food (\"chicken\", \"ground beef\", \"pork\") or leave it out to list them all. " +
    "A food that matches several standards lists the hottest first.",
  "x-access": "public",
  "x-effect": "read",
  request: {
    query: strictQuery({
      food: z
        .string({ error: "Give 'food' once, like 'chicken'." })
        .optional()
        .openapi({ description: "The food to look up.", example: "chicken" }),
      ...pageQuery,
    }),
  },
  responses: {
    200: {
      description: "The standards for that food, in pages.",
      content: {
        "application/json": { schema: pageSchema(standardSchema), example: page(findStandards("chicken"), 20) },
      },
    },
    400: errorResponse("A query value is not valid, or the query has a key this operation does not take."),
    404: errorResponse("No standard covers that food. The message names the foods there are."),
    429: networkLimitResponse,
    500: serverErrorResponse,
  },
});

export const convertRoute = createRoute({
  method: "post",
  path: "/v1/convert",
  operationId: "convert",
  summary: "Convert to grams or °C",
  description:
    "Turns a kitchen measure into grams, °F into °C, or °C into °F. Send text (\"2 cups flour\", \"350 F\", \"180 C\") " +
    "or an amount, a unit " +
    "and an ingredient. Cups, tablespoons, teaspoons, ml and l need an ingredient whose density is known; " +
    "ounces and pounds don't.",
  "x-access": "public",
  "x-effect": "read",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z
            .object(
              {
                text: z
                  .string({ error: "text must be words, like '2 cups flour'." })
                  .max(200, { error: "text must be 200 characters or fewer." })
                  .optional()
                  .openapi({ example: "2 cups flour" }),
                amount: z.number({ error: "amount must be a number." }).optional(),
                unit: z.string({ error: "unit must be words, like 'cups' or 'F'." }).max(40).optional(),
                ingredient: z.string({ error: "ingredient must be words, like 'flour'." }).max(100).optional(),
              },
              { error: convertMessage },
            )
            .refine((body) => body.text !== undefined || (body.amount !== undefined && body.unit !== undefined), {
              error: convertMessage,
            })
            .openapi({ example: { text: "2 cups flour" } }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "The converted amount.",
      content: { "application/json": { schema: convertedSchema, example: convert(parseQuantity("2 cups flour")) } },
    },
    400: errorResponse("The body has neither text nor an amount and a unit, or a value is not valid."),
    422: errorResponse("The text can't be read, the unit is not known, or the ingredient's density is not known."),
    429: networkLimitResponse,
    500: serverErrorResponse,
  },
});

export const debugRoute = createRoute({
  method: "post",
  path: "/v1/recipes/{id}/debug",
  operationId: "debug_dinner",
  summary: "Debug my dinner",
  description:
    "Says what went wrong with a recipe from what the cook saw (\"skin went chewy\"): the likely causes, their fixes " +
    "and the step where it happens, from the recipe's own failure modes. When none is known, message says what to tell the cook.",
  "x-access": "public",
  "x-effect": "read",
  request: {
    params: recipeId,
    body: {
      content: {
        "application/json": {
          schema: z
            .object(
              {
                symptom: z
                  .string({ error: symptomMessage })
                  .trim()
                  .min(1, { error: symptomMessage })
                  .max(500, { error: "Say it in 500 characters or fewer." }),
              },
              { error: symptomMessage },
            )
            .openapi({ example: { symptom: "skin went chewy" } }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "The likely causes and fixes.",
      content: {
        "application/json": { schema: diagnosisSchema, example: debugDinner(catalog.get("porchetta")!, "skin went chewy") },
      },
    },
    400: errorResponse("The symptom is missing or too long."),
    404: errorResponse("No recipe has that id. The message names the closest ids, or where to see them all."),
    429: networkLimitResponse,
    500: serverErrorResponse,
  },
});

export const kitchenRoutes = [getStandards, convertRoute, debugRoute];

export function addKitchenRoutes(app: OpenAPIHono<ApiEnv>) {
  return app
    .openapi(getStandards, (c) => {
      const { food, limit, cursor } = c.req.valid("query");
      const found = findStandards(food ?? "");
      if (found.length === 0) {
        const known = [...new Set(standards.flatMap((standard) => standard.names))].sort().join(", ");
        throw new ApiError(404, "not_found", `No safe core temperature for '${clip(food ?? "")}'. Ask for one of: ${known}.`);
      }
      return c.json(page(found, limit, cursor), 200);
    })
    .openapi(convertRoute, (c) => {
      const { text, amount, unit, ingredient } = c.req.valid("json");
      const quantity = text !== undefined ? parseQuantity(text) : { amount: amount!, unit: unit!, ingredient };
      return c.json(convert(quantity), 200);
    })
    .openapi(debugRoute, (c) => {
      const { id } = c.req.valid("param");
      const recipe = catalog.get(id);
      if (!recipe) throw new ApiError(404, "not_found", unknownRecipe(id, catalog.closest(id), readConfig(c.env).publicOrigin));
      return c.json(debugDinner(recipe, c.req.valid("json").symptom), 200);
    });
}
