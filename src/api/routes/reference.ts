import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { ApiEnv } from "../../auth/verify.ts";
import { convert, parseQuantity } from "../../domain/convert.ts";
import { failureModes, type Observed, type StatedTechnique } from "../../domain/debug.ts";
import { standards } from "../../domain/standards.ts";
import { privileged } from "../../store/privileged.ts";
import { errorResponse, networkLimitResponse, serverErrorResponse, strictQuery } from "../errors.ts";
import type { FieldList } from "../filter.ts";
import { listItems, listQuery, listSchema } from "../list.ts";
import { listResponses, publicRead, reader, readRows, slug } from "./catalog.ts";
import { currentVersion } from "./recipes.ts";

const verify = z.boolean().openapi({ description: "true: not yet verified against its source; say so to the cook." });

const failureModeList: FieldList = {
  noun: "failure modes",
  key: "n",
  search: "text",
  fields: {
    n: { column: "n", type: "integer", sort: true },
    step: { column: "step", type: "integer", sort: true },
    technique_id: { column: "technique_id", type: "enum" },
    id: { column: "id", type: "enum" },
    symptom: { column: "symptoms", type: "array" },
    cause: { column: "cause", type: "text" },
    fix: { column: "fix", type: "text" },
    observed: { column: "observed", type: "integer", sort: true },
  },
};

const failureModeSchema = z
  .object({
    n: z.int().openapi({ description: "The mode's place in the list, in step order." }),
    step: z.int().openapi({ description: "The step where it goes wrong, counted from 1." }),
    step_label: z.string(),
    technique_id: z.string().openapi({ description: "The step's technique, whose failure mode this is." }),
    id: z.string().openapi({ description: "The id an observation names it by (failure_mode_id)." }),
    symptoms: z.array(z.string()),
    cause: z.string(),
    fix: z.string(),
    verify,
    draft: z.boolean().openapi({ description: "true when the recipe is a draft or written by a cook, or the step's technique is a draft: its words are its author's, not reviewed." }),
    observed: z.int().openapi({ description: "How many observations of done, public cooks of this recipe named it at this step." }),
  })
  .openapi("FailureMode");

const standardList: FieldList = {
  noun: "standards",
  search: "food",
  fields: {
    id: { column: "id", type: "enum" },
    kind: { column: "names", type: "array" },
    food: { column: "food", type: "text" },
    core_c: { column: "core_c", type: "integer", sort: true },
    rest_minutes: { column: "rest_minutes", type: "integer", sort: true },
    authority: { column: "authority", type: "enum" },
    verify: { column: "verify", type: "boolean" },
  },
};

const standardSchema = z
  .object({
    id: z.string(),
    food: z.string().openapi({ description: "What the standard covers, in the source's words." }),
    names: z.array(z.string()).openapi({ description: "Kinds of food this standard answers to; filter them as kind." }),
    core_c: z.number().openapi({ description: "Safe minimum core temperature in °C, converted from the source and rounded up." }),
    rest_minutes: z.number().openapi({ description: "Minutes to rest after cooking before carving or eating; 0 for none." }),
    note: z.string().nullable().openapi({ description: "A condition the source attaches; null when there is none." }),
    authority: z.string().openapi({ description: "Who sets the standard, such as USDA." }),
    source: z.object({
      name: z.string(),
      url: z.string(),
      archived: z.string().openapi({ description: "A dated copy of the source page." }),
      licence: z.string(),
    }),
    verify,
  })
  .openapi("Standard");

const conversionSchema = z
  .object({
    amount: z.number().openapi({ description: "The amount converted: whole grams from 10 g, one decimal below; whole degrees." }),
    unit: z.enum(["g", "°C", "°F"]),
    ingredient: z.string().nullable().openapi({ description: "The ingredient as given; null when none was." }),
    source: z.string().nullable().openapi({ description: "Where the factor or density comes from; null for temperatures." }),
    verify,
  })
  .openapi("Conversion");

export const listFailureModes = createRoute({
  ...publicRead,
  path: "/recipes/{id}/failure-modes",
  operationId: "list_failure_modes",
  summary: "List what can go wrong with a recipe",
  description:
    "Lists the failure modes of the techniques of a recipe's steps, in step order: the symptoms, the cause, the fix, " +
    "and how many done, public cooks observed each. Filter with Lucene on what the cook saw, for example symptom:chewy.",
  request: {
    params: z.object({ id: z.string().openapi({ param: { name: "id", in: "path" }, description: "The recipe id.", example: "porchetta" }) }),
    query: strictQuery(listQuery(failureModeList).shape),
  },
  responses: {
    200: { description: "A page of failure modes.", content: { "application/json": { schema: listSchema(failureModeSchema) } } },
    ...listResponses,
    404: errorResponse("No recipe has that id. The detail names the closest ids, or where to see them all."),
  },
});

export const listStandards = createRoute({
  ...publicRead,
  path: "/standards",
  operationId: "list_standards",
  summary: "List safe core temperatures",
  description:
    "Lists the safe minimum core temperatures in °C, with the rest time after cooking and the public source each comes from. " +
    "Filter with Lucene, for example kind:pork or kind:\"ground beef\"; sort=-core_c puts the hottest first.",
  request: { query: strictQuery(listQuery(standardList).shape) },
  responses: {
    200: { description: "A page of standards.", content: { "application/json": { schema: listSchema(standardSchema) } } },
    ...listResponses,
  },
});

export const getConversion = createRoute({
  ...publicRead,
  path: "/conversions",
  operationId: "get_conversion",
  summary: "Convert to grams or °C",
  description:
    "Turns a kitchen measure into grams, °F into °C, or °C into °F: from=2 cups&ingredient=flour, from=350 F, from=180 C. " +
    "Cups, tablespoons, teaspoons, ml and l need an ingredient whose density is known; ounces and pounds don't.",
  request: {
    query: strictQuery({
      from: z
        .string({ error: "Give 'from' once, like '2 cups' or '350 F'." })
        .max(200, { error: "from must be 200 characters or fewer." })
        .openapi({ description: "The measure: an amount and a unit, and the ingredient if you like.", example: "2 cups" }),
      ingredient: z
        .string({ error: "Give 'ingredient' once, like 'flour'." })
        .max(100, { error: "ingredient must be 100 characters or fewer." })
        .optional()
        .openapi({ description: "What is measured, when from does not say.", example: "flour" }),
    }),
  },
  responses: {
    200: { description: "The converted amount.", content: { "application/json": { schema: conversionSchema } } },
    400: errorResponse("from is missing or too long, or the query has a key this operation does not take."),
    422: errorResponse("from can't be read, the unit is not known, or the ingredient's density is not known."),
    429: networkLimitResponse,
    500: serverErrorResponse,
  },
});

export const referenceRoutes = [listFailureModes, listStandards, getConversion];

export function addReferenceRoutes(app: OpenAPIHono<ApiEnv>) {
  return app
    .openapi(listFailureModes, async (c) => {
      const read = await reader(c);
      const { id } = c.req.valid("param");
      const { recipe, row } = await currentVersion(c.env, read, id);
      // A draft's step may name anything; only an id can name a technique. A draft technique is read
      // by the exact id the recipe names, as a draft is by its link.
      const ids = [...new Set(row.body.steps.map((step) => step.technique))].filter((technique) => slug.test(technique));
      const [techniques, observed] = await Promise.all([
        readRows<StatedTechnique>(
          (path) => privileged(c.env, path),
          `/techniques?select=id,failure_modes,verify,status&id=in.(${ids.join(",")})&status=in.(published,draft)`,
        ),
        readRows<Observed>(read, `/rpc/observed_failure_modes?recipe=${id}`),
      ]);
      // A cook-written recipe's step labels are its author's words, unreviewed, as a draft's are.
      const modes = failureModes(row.body, recipe.status === "draft" || recipe.written_by_cook, techniques, observed);
      return c.json(listItems(modes, c.req.valid("query"), failureModeList), 200);
    })
    .openapi(listStandards, (c) => c.json(listItems(standards, c.req.valid("query"), standardList), 200))
    .openapi(getConversion, (c) => {
      const { from, ingredient } = c.req.valid("query");
      const quantity = parseQuantity(from);
      return c.json(convert({ ...quantity, ingredient: ingredient ?? quantity.ingredient }), 200);
    });
}
