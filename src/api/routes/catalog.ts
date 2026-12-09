import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type ApiEnv, readerToken } from "../../auth/verify.ts";
import { closest } from "../../domain/text.ts";
import { db } from "../../store/db.ts";
import { etagOf } from "../etag.ts";
import { ApiError, clip, errorResponse, networkLimitResponse, serverErrorResponse, strictQuery, unavailable } from "../errors.ts";
import type { FieldList } from "../filter.ts";
import { type ListQuery, listPage, listParams, listQuery, listRows, listSchema } from "../list.ts";
import { attachmentSchema, expandAttachments, expandQuery } from "../attachment.ts";

export const slug = /^[a-z0-9]+(-[a-z0-9]+)*$/;

// PostgREST as the caller: as the signed-in cook, or as anyone.
export async function reader(c: Context<ApiEnv>) {
  return db(c.env, await readerToken(c));
}

export type Read = Awaited<ReturnType<typeof reader>>;

export async function readRows<Row>(read: Read, path: string): Promise<Row[]> {
  const res = await read(path);
  if (!res.ok) {
    console.error("catalog: the database answered", res.status, await res.text());
    throw unavailable();
  }
  return (await res.json()) as Row[];
}

// One page of a list. extra holds the list's own conditions, such as status=eq.published.
export async function readList<Row extends Record<string, unknown>>(
  read: Read,
  table: string,
  query: ListQuery,
  list: FieldList,
  extra: Record<string, string>,
) {
  const rows = await listRows<Row>(await read(`/${table}?${listParams(query, list, extra)}`));
  return listPage(rows, query, list);
}

// A 404 that names the published ids closest to the one asked for, or where to see them all.
export async function notFound(read: Read, table: string, noun: string, id: string, otherwise: string): Promise<ApiError> {
  const ids = (await readRows<{ id: string }>(read, `/${table}?select=id&status=eq.published`)).map((row) => row.id);
  return new ApiError(404, "not-found", missingDetail(noun, id, closest(id, ids), otherwise));
}

export function missingDetail(noun: string, id: string, near: string[], otherwise: string): string {
  const close = near.map((candidate) => `'${candidate}'`);
  if (close.length === 0) return `No ${noun} '${clip(id)}'. ${otherwise}`;
  const options = close.length === 1 ? close[0] : `${close.slice(0, -1).join(", ")} or ${close.at(-1)}`;
  return `No ${noun} '${clip(id)}'. Did you mean ${options}?`;
}

// A published or draft row by id: a draft is readable by anyone who has its id.
async function readOne<Row>(read: Read, table: string, select: string, noun: string, id: string): Promise<Row> {
  const rows = slug.test(id)
    ? await readRows<Row>(read, `/${table}?select=${select}&id=eq.${id}&status=in.(published,draft)`)
    : [];
  if (rows[0] === undefined) throw await notFound(read, table, noun, id, `See them all at /v1/${table}.`);
  return rows[0];
}

export const listResponses = {
  400: errorResponse("The filter, sort, limit or next is not valid. The detail says which and why."),
  401: errorResponse("A sign-in that is not valid for sudo.food. Leave Authorization out to read as anyone."),
  422: errorResponse("The filter took longer than 2 seconds. Narrow it, for example with a field."),
  429: networkLimitResponse,
  500: serverErrorResponse,
  503: errorResponse("sudo.food is not answering. Try again in a few minutes."),
};

const oneResponses = {
  401: listResponses[401],
  404: errorResponse("Nothing has that id. The detail names the closest ids."),
  429: networkLimitResponse,
  500: serverErrorResponse,
  503: listResponses[503],
};

const idParam = (example: string) =>
  z.object({ id: z.string().openapi({ param: { name: "id", in: "path" }, description: "The id.", example }) });

const failureMode = z.object({ id: z.string(), symptoms: z.array(z.string()), cause: z.string(), fix: z.string() });

const techniqueSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    status: z.enum(["published", "draft"]),
    principle: z.string().openapi({ description: "Why the technique works." }),
    parameters: z.record(z.string(), z.object({ description: z.string(), unit: z.string().optional(), values: z.array(z.string()).optional() })),
    needs: z.array(z.string()).openapi({ description: "The capabilities a kitchen needs for it." }),
    heats: z.boolean().openapi({ description: "Its steps heat food." }),
    failure_modes: z.array(failureMode),
    grade_hints: z.record(z.string(), z.string()).openapi({ description: "A hint per ingredient kind, read when the pantry's grade is below the recipe's." }),
    attachment_ids: z.array(z.uuid()).openapi({ description: "Its photos; expand=attachments adds them with download addresses." }),
    verify: z.boolean().openapi({ description: "true: not yet checked by the owner." }),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .openapi("Technique");

const equipmentSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    status: z.enum(["published", "draft"]),
    capability_ids: z.array(z.string()),
    basic: z.boolean().openapi({ description: "true: every kitchen has it, so a kitchen holds it without listing it." }),
    attachment_ids: z.array(z.uuid()).openapi({ description: "Its photos; expand=attachments adds them with download addresses." }),
    verify: z.boolean().openapi({ description: "true: not yet checked by the owner." }),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .openapi("Equipment");

const capabilitySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    ask: z.string().openapi({ description: "What a cook says they lack, such as \"a meat thermometer\"." }),
    verify: z.boolean(),
  })
  .openapi("Capability");

const ingredientSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    tags: z.array(z.string()),
    grade_scale: z.array(z.string()).openapi({ description: "Quality grades, lowest first." }),
  })
  .openapi("Ingredient");

const techniques: FieldList = {
  noun: "techniques",
  search: "search",
  fields: {
    id: { column: "id", type: "enum" },
    name: { column: "name", type: "text", sort: true },
    status: { column: "status", type: "enum" },
    needs: { column: "needs", type: "array" },
    heats: { column: "heats", type: "boolean" },
    symptom: { column: "symptoms", type: "array" },
    created_at: { column: "created_at", type: "date", sort: true },
    updated_at: { column: "updated_at", type: "date", sort: true },
  },
};

const equipment: FieldList = {
  noun: "equipment",
  search: "search",
  fields: {
    id: { column: "id", type: "enum" },
    name: { column: "name", type: "text", sort: true },
    status: { column: "status", type: "enum" },
    basic: { column: "basic", type: "boolean" },
    capability_ids: { column: "capability_ids", type: "array" },
    created_at: { column: "created_at", type: "date", sort: true },
    updated_at: { column: "updated_at", type: "date", sort: true },
  },
};

const capabilities: FieldList = {
  noun: "capabilities",
  search: "search",
  fields: {
    id: { column: "id", type: "enum" },
    name: { column: "name", type: "text", sort: true },
    status: { column: "status", type: "enum" },
  },
};

const ingredients: FieldList = {
  noun: "ingredients",
  search: "search",
  fields: {
    id: { column: "id", type: "enum" },
    name: { column: "name", type: "text", sort: true },
    status: { column: "status", type: "enum" },
    tags: { column: "tags", type: "array" },
  },
};

const techniqueColumns = "id,name,status,principle,parameters,needs,heats,failure_modes,grade_hints,attachment_ids,verify,created_at,updated_at";
const equipmentColumns = "id,name,status,capability_ids,basic,attachment_ids,verify,created_at,updated_at";

export const publicRead = { method: "get", "x-access": "public", "x-effect": "read" } as const;

const expanded = <Schema extends z.ZodObject>(schema: Schema) => schema.extend({ attachments: z.array(attachmentSchema).optional() });

export const listTechniques = createRoute({
  ...publicRead,
  path: "/v1/techniques",
  operationId: "list_techniques",
  summary: "List techniques",
  description:
    "Lists the published techniques: how each works, the capabilities it needs, its parameters and failure modes. " +
    "Filter with Lucene, for example needs:core-reading or symptom:chewy.",
  request: { query: strictQuery(listQuery(techniques).shape) },
  responses: { 200: { description: "A page of techniques.", content: { "application/json": { schema: listSchema(techniqueSchema) } } }, ...listResponses },
});

export const getTechnique = createRoute({
  ...publicRead,
  path: "/v1/techniques/{id}",
  operationId: "get_technique",
  summary: "Get a technique",
  description: "Returns one technique by id, published or draft. expand=attachments adds its photos with short-lived download addresses.",
  request: { params: idParam("sear"), query: strictQuery(expandQuery) },
  responses: { 200: { description: "The technique.", content: { "application/json": { schema: expanded(techniqueSchema) } } }, ...oneResponses },
});

export const listEquipment = createRoute({
  ...publicRead,
  path: "/v1/equipment",
  operationId: "list_equipment",
  summary: "List equipment",
  description: "Lists the published equipment with its capabilities. Filter with Lucene, for example capability_ids:core-reading.",
  request: { query: strictQuery(listQuery(equipment).shape) },
  responses: { 200: { description: "A page of equipment.", content: { "application/json": { schema: listSchema(equipmentSchema) } } }, ...listResponses },
});

export const getEquipment = createRoute({
  ...publicRead,
  path: "/v1/equipment/{id}",
  operationId: "get_equipment",
  summary: "Get a piece of equipment",
  description:
    "Returns one piece of equipment by id, published or draft, with its capabilities. expand=attachments adds its photos with short-lived download addresses.",
  request: { params: idParam("cast-iron-pan"), query: strictQuery(expandQuery) },
  responses: { 200: { description: "The equipment.", content: { "application/json": { schema: expanded(equipmentSchema) } } }, ...oneResponses },
});

export const listCapabilities = createRoute({
  ...publicRead,
  path: "/v1/capabilities",
  operationId: "list_capabilities",
  summary: "List capabilities",
  description: "Lists what equipment can do, and what a cook says when their kitchen lacks it.",
  request: { query: strictQuery(listQuery(capabilities).shape) },
  responses: { 200: { description: "A page of capabilities.", content: { "application/json": { schema: listSchema(capabilitySchema) } } }, ...listResponses },
});

export const listIngredients = createRoute({
  ...publicRead,
  path: "/v1/ingredients",
  operationId: "list_ingredients",
  summary: "List ingredients",
  description: "Lists the ingredient kinds with their tags and quality grades. Filter with Lucene, for example tags:pork.",
  request: { query: strictQuery(listQuery(ingredients).shape) },
  responses: { 200: { description: "A page of ingredients.", content: { "application/json": { schema: listSchema(ingredientSchema) } } }, ...listResponses },
});

export const catalogRoutes = [listTechniques, getTechnique, listEquipment, getEquipment, listCapabilities, listIngredients];

const published = { status: "eq.published" };

export function addCatalogRoutes(app: OpenAPIHono<ApiEnv>) {
  return app
    .openapi(listTechniques, async (c) => {
      const page = await readList<z.infer<typeof techniqueSchema>>(await reader(c), "techniques", c.req.valid("query"), techniques, {
        select: techniqueColumns,
        ...published,
      });
      return c.json(page, 200);
    })
    .openapi(getTechnique, async (c) => {
      const read = await reader(c);
      const row = await readOne<z.infer<typeof techniqueSchema>>(read, "techniques", techniqueColumns, "technique", c.req.valid("param").id);
      c.header("etag", await etagOf(row));
      if (c.req.valid("query").expand === undefined) return c.json(row, 200);
      return c.json({ ...row, attachments: await expandAttachments(c.env, read, row.attachment_ids) }, 200);
    })
    .openapi(listEquipment, async (c) => {
      const page = await readList<z.infer<typeof equipmentSchema>>(await reader(c), "equipment", c.req.valid("query"), equipment, {
        select: equipmentColumns,
        ...published,
      });
      return c.json(page, 200);
    })
    .openapi(getEquipment, async (c) => {
      const read = await reader(c);
      const row = await readOne<z.infer<typeof equipmentSchema>>(read, "equipment", equipmentColumns, "equipment", c.req.valid("param").id);
      c.header("etag", await etagOf(row));
      if (c.req.valid("query").expand === undefined) return c.json(row, 200);
      return c.json({ ...row, attachments: await expandAttachments(c.env, read, row.attachment_ids) }, 200);
    })
    .openapi(listCapabilities, async (c) => {
      const page = await readList<z.infer<typeof capabilitySchema>>(await reader(c), "capabilities", c.req.valid("query"), capabilities, {
        select: "id,name,ask,verify",
      });
      return c.json(page, 200);
    })
    .openapi(listIngredients, async (c) => {
      const page = await readList<z.infer<typeof ingredientSchema>>(await reader(c), "ingredients", c.req.valid("query"), ingredients, {
        select: "id,name,tags,grade_scale",
      });
      return c.json(page, 200);
    });
}
