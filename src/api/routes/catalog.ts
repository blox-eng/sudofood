import type { Schema } from "@cfworker/json-schema";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type ApiEnv, readerToken } from "../../auth/verify.ts";
import { codeKind, offCredit } from "../../domain/links.ts";
import { closest } from "../../domain/text.ts";
import { parameterRangeProblems, problems, type Technique, techniqueSchema as techniqueJsonSchema } from "../../domain/version.ts";
import { writeRefusal } from "../../limits.ts";
import { db } from "../../store/db.ts";
import { photoPlaces } from "../../photos/places.ts";
import { privileged } from "../../store/privileged.ts";
import { etagOf, ifMatches } from "../etag.ts";
import { ApiError, clip, errorResponse, networkLimitResponse, serverErrorResponse, strictQuery, unavailable } from "../errors.ts";
import type { FieldList } from "../filter.ts";
import type { Node } from "../lucene.ts";
import { type ListQuery, listPage, listParams, listQuery, listRows, listSchema } from "../list.ts";
import { attachmentRefusal, attachmentSchema, expandAttachments, expandQuery } from "../attachment.ts";

export const slug = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const uuidShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const uuidField = z.uuid().openapi({ description: "Never changes, also when a draft's id becomes its slug." });

// The slug of the row a path names by its slug or by its uuid. No slug looks like a UUID (0028), so
// an unknown uuid comes back as it was and fails the caller's own lookup.
export async function idOf(read: Read, table: string, idOrUuid: string): Promise<string> {
  if (!uuidShape.test(idOrUuid)) return idOrUuid;
  const [row] = await readRows<{ id: string }>(read, `/${table}?select=id&uuid=eq.${idOrUuid}`);
  return row?.id ?? idOrUuid;
}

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
  filter?: Node | null,
  more?: string[],
) {
  const rows = await listRows<Row>(await read(`/${table}?${listParams(query, list, extra, filter, more)}`));
  return listPage(rows, query, list);
}

// An Open Food Facts code as a cook or an author sends it.
export const offCode = z
  .string()
  .max(100, "A code is at most 100 characters.")
  .refine((value) => codeKind(value) !== null, "A code is an Open Food Facts code, such as en:eggs or a barcode of 8 to 14 digits.");

// The link ids of codes, in order, made by the Worker: no cook may write the links table (0029). Each new
// row counts against the cook, who makes few a day.
export async function linkIdsFor(env: Env, codes: string[], cook: string): Promise<string[]> {
  if (codes.length === 0) return [];
  const res = await privileged(env, "/rpc/link_ids_for", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ codes, code_kind: "category", cook }),
  });
  const refused = await writeRefusal(res);
  if (refused) throw refused;
  if (!res.ok) {
    console.error("links: link_ids_for answered", res.status, await res.text());
    throw unavailable();
  }
  return (await res.json()) as string[];
}

// The code of each link id, read in one query.
export async function codesOf(read: Read, ids: string[]): Promise<(id: string) => string> {
  const unique = [...new Set(ids)];
  const rows = unique.length === 0 ? [] : await readRows<{ id: string; code: string }>(read, `/links?select=id,code&id=in.(${unique.join(",")})`);
  const byId = new Map(rows.map((row) => [row.id, row.code]));
  // No role deletes a link, so a missing one is a broken database, never an empty code.
  return (id) => {
    const code = byId.get(id);
    if (code === undefined) throw unavailable();
    return code;
  };
}

// A 404 that names the published ids closest to the one asked for, or where to see them all. A
// cook-written recipe's id is its author's words, so it is never one of them.
export async function notFound(read: Read, table: string, noun: string, id: string, otherwise: string): Promise<ApiError> {
  const ours = table === "recipes" ? "&written_by_cook=is.false" : "";
  const ids = (await readRows<{ id: string }>(read, `/${table}?select=id&status=eq.published${ours}`)).map((row) => row.id);
  return new ApiError(404, "not-found", missingDetail(noun, id, closest(id, ids), otherwise));
}

export function missingDetail(noun: string, id: string, near: string[], otherwise: string): string {
  const close = near.map((candidate) => `'${candidate}'`);
  if (close.length === 0) return `No ${noun} '${clip(id)}'. ${otherwise}`;
  const options = close.length === 1 ? close[0] : `${close.slice(0, -1).join(", ")} or ${close.at(-1)}`;
  return `No ${noun} '${clip(id)}'. Did you mean ${options}?`;
}

// A draft is visible to anyone who has its id, but row-level security shows it to its author alone,
// so the service key reads one row by its exact id, and never a list.
export const byLink = (env: Env): Read => (path) => privileged(env, path);

// A published or draft row by its id.
async function readOne<Row>(env: Env, read: Read, table: string, select: string, noun: string, idOrUuid: string): Promise<Row> {
  const id = await idOf(byLink(env), table, idOrUuid);
  const rows = slug.test(id)
    ? await readRows<Row>(byLink(env), `/${table}?select=${select}&id=eq.${id}&status=in.(published,draft)`)
    : [];
  if (rows[0] === undefined) throw await notFound(read, table, noun, id, `See them all at /${table}.`);
  return rows[0];
}

// --- drafts: what an author sends, checked before the database sees it ---

// The pointer to the first string or key that Postgres cannot store: a NUL or a lone UTF-16 surrogate.
function brokenText(value: unknown, at: string): string | undefined {
  const broken = (text: string) => text.includes("\u0000") || !text.isWellFormed();
  if (typeof value === "string") return broken(value) ? at || "/" : undefined;
  if (value === null || typeof value !== "object") return undefined;
  for (const [key, inner] of Object.entries(value)) {
    const found = broken(key) ? `${at}/${key}` : brokenText(inner, `${at}/${key}`);
    if (found !== undefined) return found;
  }
  return undefined;
}

export function checkDraft(schema: Schema, draft: unknown) {
  const broken = brokenText(draft, "");
  if (broken !== undefined) throw new ApiError(400, "bad-request", `${clip(broken)} holds a NUL or a broken character (a lone UTF-16 surrogate).`);
  const found = problems(schema, draft);
  if (found.length > 0) throw new ApiError(400, "bad-request", `The draft is not valid: ${found.slice(0, 5).map(clip).join("; ")}.`);
}

// A merge patch on a draft's fields: a field sent replaces the one before; null removes it.
export function merged(before: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries({ ...before, ...patch }).filter(([, value]) => value !== null));
}

export async function draftError(res: Response, where: string): Promise<ApiError> {
  const refused = (await writeRefusal(res)) ?? (await attachmentRefusal(res));
  if (refused) return refused;
  const { code, message } = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
  // A check of the database's own (the body's structure, a size): its words name what is wrong.
  if (code === "23514" && message) return new ApiError(400, "bad-request", message);
  console.error(`drafts: the database answered ${where}`, res.status, code, message);
  return unavailable();
}

export const draftRejected = () => new ApiError(409, "draft-rejected", "The owner rejected this draft. Send a new one instead.");
export const draftChanged = () => new ApiError(412, "precondition-failed", "The draft changed since you read it. Read it again and send the change again.");
export const ifMatch = z.object({
  "if-match": z.string().optional().openapi({ description: "The ETag you last read; 412 when the draft changed since." }),
});
export const draftWrite = { "x-access": "cook", "x-effect": "write" } as const;
export const draftResponses = {
  401: errorResponse("No sign-in, or one that is not valid for sudo.food. The WWW-Authenticate header says where to sign in."),
  415: errorResponse("The body is not JSON."),
  429: errorResponse("You sent 10 drafts or changes today. Try again tomorrow."),
  500: serverErrorResponse,
  503: errorResponse("Sign-in is unavailable, or sudo.food is not answering. Try again in a few minutes."),
};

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
    uuid: uuidField,
    name: z.string(),
    status: z.enum(["published", "draft"]),
    principle: z.string().openapi({ description: "Why the technique works." }),
    parameters: z.record(z.string(), z.object({ description: z.string(), unit: z.string().optional(), min: z.number().optional(), max: z.number().optional(), values: z.array(z.string()).optional() })),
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
    uuid: uuidField,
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
    codes: z.array(z.string()).openapi({ description: "Open Food Facts category codes of this kind, such as en:eggs." }),
    grade_codes: z
      .record(z.string(), z.array(z.string()))
      .openapi({ description: "Per grade, the Open Food Facts label codes that show it, such as free-range: [en:free-range]." }),
    credit: z.string().optional().openapi({ description: `With any code, "${offCredit}": show it wherever you show a code.` }),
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

const techniqueColumns = "id,uuid,name,status,principle,parameters,needs,heats,failure_modes,grade_hints,attachment_ids,verify,created_at,updated_at";
const equipmentColumns = "id,uuid,name,status,capability_ids,basic,attachment_ids,verify,created_at,updated_at";

export const publicRead = { method: "get", "x-access": "public", "x-effect": "read" } as const;

const expanded = <Schema extends z.ZodObject>(schema: Schema) => schema.extend({ attachments: z.array(attachmentSchema).optional() });

export const listTechniques = createRoute({
  ...publicRead,
  path: "/techniques",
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
  path: "/techniques/{id}",
  operationId: "get_technique",
  summary: "Get a technique",
  description: "Returns one technique by id, published or draft. expand=attachments adds its photos with their download addresses.",
  request: { params: idParam("sear"), query: strictQuery(expandQuery) },
  responses: { 200: { description: "The technique.", content: { "application/json": { schema: expanded(techniqueSchema) } } }, ...oneResponses },
});

export const listEquipment = createRoute({
  ...publicRead,
  path: "/equipment",
  operationId: "list_equipment",
  summary: "List equipment",
  description: "Lists the published equipment with its capabilities. Filter with Lucene, for example capability_ids:core-reading.",
  request: { query: strictQuery(listQuery(equipment).shape) },
  responses: { 200: { description: "A page of equipment.", content: { "application/json": { schema: listSchema(equipmentSchema) } } }, ...listResponses },
});

export const getEquipment = createRoute({
  ...publicRead,
  path: "/equipment/{id}",
  operationId: "get_equipment",
  summary: "Get a piece of equipment",
  description:
    "Returns one piece of equipment by id, published or draft, with its capabilities. expand=attachments adds its photos with their download addresses.",
  request: { params: idParam("cast-iron-pan"), query: strictQuery(expandQuery) },
  responses: { 200: { description: "The equipment.", content: { "application/json": { schema: expanded(equipmentSchema) } } }, ...oneResponses },
});

export const listCapabilities = createRoute({
  ...publicRead,
  path: "/capabilities",
  operationId: "list_capabilities",
  summary: "List capabilities",
  description: "Lists what equipment can do, and what a cook says when their kitchen lacks it.",
  request: { query: strictQuery(listQuery(capabilities).shape) },
  responses: { 200: { description: "A page of capabilities.", content: { "application/json": { schema: listSchema(capabilitySchema) } } }, ...listResponses },
});

export const listIngredients = createRoute({
  ...publicRead,
  path: "/ingredients",
  operationId: "list_ingredients",
  summary: "List ingredients",
  description: "Lists the ingredient kinds with their tags and quality grades. Filter with Lucene, for example tags:pork.",
  request: { query: strictQuery(listQuery(ingredients).shape) },
  responses: { 200: { description: "A page of ingredients.", content: { "application/json": { schema: listSchema(ingredientSchema) } } }, ...listResponses },
});

// What an author writes of a technique; the server sets the rest.
const authorFields = ["name", "principle", "parameters", "needs", "heats", "failure_modes", "grade_hints", "attachment_ids"] as const;
export const draftTechniqueSchema: Schema = {
  ...techniqueJsonSchema,
  required: ["name", "principle", "parameters", "needs", "heats", "failure_modes", "grade_hints"],
  properties: {
    ...Object.fromEntries(authorFields.filter((key) => key !== "attachment_ids").map((key) => [key, techniqueJsonSchema.properties![key]!])),
    // The database takes symptoms a cook filters by: lowercase words.
    failure_modes: {
      ...(techniqueJsonSchema.properties!.failure_modes as Schema),
      items: {
        ...((techniqueJsonSchema.properties!.failure_modes as Schema).items as Schema),
        properties: {
          ...(((techniqueJsonSchema.properties!.failure_modes as Schema).items as Schema).properties as Record<string, Schema>),
          symptoms: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: { type: "string", pattern: "^[a-z0-9]+([ -][a-z0-9]+)*$", maxLength: 40 },
          },
        },
      },
    },
    attachment_ids: { type: "array", items: { type: "string" }, maxItems: 50 },
  },
};

const techniqueFields = {
  name: z.string().openapi({ description: "Up to 200 characters, no markup." }),
  principle: z.string().openapi({ description: "Why the technique works, in your own words." }),
  parameters: z
    .record(z.string(), z.looseObject({ description: z.string() }))
    .openapi({ description: "What a step may set, by name: a description, and a unit (°C, min, h, %, g, ml or bar) and its usual range, or a list of values." }),
  needs: z.array(z.string()).openapi({ description: "The capabilities a kitchen needs for it, such as core-reading." }),
  heats: z.boolean().openapi({ description: "Its steps heat food." }),
  failure_modes: z
    .array(z.looseObject({ id: z.string(), symptoms: z.array(z.string()), cause: z.string(), fix: z.string() }))
    .openapi({ description: "What goes wrong: an id, symptoms in lowercase words, the cause and the fix." }),
  grade_hints: z.record(z.string(), z.string()).openapi({ description: "A hint per ingredient id, for a pantry grade below a recipe's." }),
  attachment_ids: z.array(z.uuid({ error: "attachment_ids holds attachment ids, UUIDs." })).openapi({ description: "Its photos: ids of your confirmed uploads." }),
};
const createTechniqueBody = z.strictObject({
  ...techniqueFields,
  parameters: techniqueFields.parameters.optional(),
  needs: techniqueFields.needs.optional(),
  heats: techniqueFields.heats.optional(),
  failure_modes: techniqueFields.failure_modes.optional(),
  grade_hints: techniqueFields.grade_hints.optional(),
  attachment_ids: techniqueFields.attachment_ids.optional(),
});
const updateTechniqueBody = z.strictObject(
  Object.fromEntries(Object.entries(techniqueFields).map(([key, field]) => [key, field.optional()])) as {
    [Key in keyof typeof techniqueFields]: z.ZodOptional<(typeof techniqueFields)[Key]>;
  },
);
const techniqueEtag = { ETag: { description: "The technique's version; send it back as If-Match.", schema: { type: "string" as const } } };
const techniqueResponse = (description: string) => ({
  description,
  headers: techniqueEtag,
  content: { "application/json": { schema: techniqueSchema } },
});

export const createTechnique = createRoute({
  ...draftWrite,
  method: "post",
  path: "/techniques",
  operationId: "create_technique",
  summary: "Send a technique",
  description:
    "Sends a technique as a draft: its name, principle, parameters, the capabilities it needs, whether it heats food, its failure modes and hints. " +
    "The server gives it an id; anyone with the id reads it, marked draft. The owner publishes or rejects it. " +
    `${photoPlaces.technique} Needs a sudo.food sign-in.`,
  request: { body: { required: true, content: { "application/json": { schema: createTechniqueBody } } } },
  responses: {
    201: techniqueResponse("The draft."),
    400: errorResponse("The body is not a technique. The detail names the field."),
    422: errorResponse("attachment_ids names a file that is not yours, or not yet confirmed."),
    ...draftResponses,
  },
});

export const updateTechnique = createRoute({
  ...draftWrite,
  method: "patch",
  path: "/techniques/{id}",
  operationId: "update_technique",
  summary: "Change a technique draft",
  description:
    "Changes the fields it is sent of your technique draft (a JSON Merge Patch at the top level: a field sent replaces the one before). " +
    "A published technique answers 409: the owner edits it. With If-Match, it changes only the draft of that ETag. " +
    `${photoPlaces.technique} Needs a sudo.food sign-in.`,
  request: {
    params: idParam("draft-0b7f6c1e-8d1a-4c5e-9a43-2f1d5e6b7c80"),
    headers: ifMatch,
    body: { required: true, content: { "application/merge-patch+json": { schema: updateTechniqueBody }, "application/json": { schema: updateTechniqueBody } } },
  },
  responses: {
    200: techniqueResponse("The changed draft."),
    400: errorResponse("The body is not a technique patch. The detail names the field."),
    404: errorResponse("No technique of yours has that id."),
    409: errorResponse("The technique is published (the owner edits it) or was rejected."),
    412: errorResponse("The draft changed since the ETag in If-Match. Read it again and send the change again."),
    422: errorResponse("attachment_ids names a file that is not yours, or not yet confirmed."),
    ...draftResponses,
  },
});

export const catalogRoutes = [listTechniques, getTechnique, createTechnique, updateTechnique, listEquipment, getEquipment, listCapabilities, listIngredients];

// The caller's own technique draft by its slug or uuid: what update_technique and add_photo may change.
export async function ownTechniqueDraft(c: Context<ApiEnv>, write: Read, idOrUuid: string) {
  const id = await idOf(write, "techniques", idOrUuid);
  const notYours = new ApiError(404, "not-found", `No technique of yours '${clip(id)}'.`);
  if (!slug.test(id)) throw notYours;
  const [row] = await readRows<z.infer<typeof techniqueSchema> & { author_id: string | null }>(write, `/techniques?select=${techniqueColumns},author_id&id=eq.${id}`);
  if (row === undefined || row.author_id !== c.get("cook").userId) throw notYours;
  if (row.status === "published") throw new ApiError(409, "published-technique", "A published technique is the owner's to change. Send a new draft instead.");
  if (row.status !== "draft") throw draftRejected();
  return row;
}

const defaults = { parameters: {}, needs: [], heats: false, failure_modes: [], grade_hints: {} };
function checkRanges(draft: Record<string, unknown>) {
  const found = parameterRangeProblems(draft as Pick<Technique, "parameters">);
  if (found.length > 0) throw new ApiError(400, "bad-request", `The draft is not valid: ${found.map(clip).join("; ")}.`);
}
const authored = (row: Record<string, unknown>) => Object.fromEntries(authorFields.filter((key) => key in row).map((key) => [key, row[key]]));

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
      const row = await readOne<z.infer<typeof techniqueSchema>>(c.env, await reader(c), "techniques", techniqueColumns, "technique", c.req.valid("param").id);
      c.header("etag", await etagOf(row));
      if (c.req.valid("query").expand === undefined) return c.json(row, 200);
      return c.json({ ...row, attachments: await expandAttachments(c.env, byLink(c.env), row.attachment_ids) }, 200);
    })
    .openapi(createTechnique, async (c) => {
      const draft = { ...defaults, ...c.req.valid("json") };
      checkDraft(draftTechniqueSchema, draft);
      checkRanges(draft);
      const res = await db(c.env, c.get("cook").token)(`/techniques?select=${techniqueColumns}`, {
        method: "POST",
        headers: { prefer: "return=representation" },
        body: JSON.stringify(draft),
      });
      if (!res.ok) throw await draftError(res, "a technique draft");
      const [row] = (await res.json()) as z.infer<typeof techniqueSchema>[];
      c.header("etag", await etagOf(row));
      return c.json(row!, 201);
    })
    .openapi(updateTechnique, async (c) => {
      const patch = c.req.valid("json");
      const wanted = c.req.valid("header")["if-match"];
      const write = db(c.env, c.get("cook").token);
      const { author_id, ...shown } = await ownTechniqueDraft(c, write, c.req.valid("param").id);
      if (wanted !== undefined && !ifMatches(wanted, await etagOf(shown))) throw draftChanged();
      const next = merged(authored(shown), patch);
      checkDraft(draftTechniqueSchema, next);
      checkRanges(next);

      const unchanged = wanted === undefined ? "" : `&updated_at=eq.${encodeURIComponent(shown.updated_at)}`;
      const res = await write(`/techniques?id=eq.${shown.id}&status=eq.draft${unchanged}&select=${techniqueColumns}`, {
        method: "PATCH",
        headers: { prefer: "return=representation" },
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw await draftError(res, "a technique change");
      const [row] = (await res.json()) as z.infer<typeof techniqueSchema>[];
      if (row === undefined) throw draftChanged();
      c.header("etag", await etagOf(row));
      return c.json(row, 200);
    })
    .openapi(listEquipment, async (c) => {
      const page = await readList<z.infer<typeof equipmentSchema>>(await reader(c), "equipment", c.req.valid("query"), equipment, {
        select: equipmentColumns,
        ...published,
      });
      return c.json(page, 200);
    })
    .openapi(getEquipment, async (c) => {
      const row = await readOne<z.infer<typeof equipmentSchema>>(c.env, await reader(c), "equipment", equipmentColumns, "equipment", c.req.valid("param").id);
      c.header("etag", await etagOf(row));
      if (c.req.valid("query").expand === undefined) return c.json(row, 200);
      return c.json({ ...row, attachments: await expandAttachments(c.env, byLink(c.env), row.attachment_ids) }, 200);
    })
    .openapi(listCapabilities, async (c) => {
      const page = await readList<z.infer<typeof capabilitySchema>>(await reader(c), "capabilities", c.req.valid("query"), capabilities, {
        select: "id,name,ask,verify",
      });
      return c.json(page, 200);
    })
    .openapi(listIngredients, async (c) => {
      const read = await reader(c);
      type Row = Omit<z.infer<typeof ingredientSchema>, "codes" | "grade_codes" | "credit"> & { link_ids: string[]; grade_link_ids: Record<string, string[]> };
      const page = await readList<Row>(read, "ingredients", c.req.valid("query"), ingredients, {
        select: "id,name,tags,grade_scale,link_ids,grade_link_ids",
      });
      const code = await codesOf(read, page.items.flatMap((row) => [...row.link_ids, ...Object.values(row.grade_link_ids).flat()]));
      const items = page.items.map(({ link_ids, grade_link_ids, ...row }) => {
        const codes = link_ids.map(code);
        const grade_codes = Object.fromEntries(Object.entries(grade_link_ids).map(([grade, ids]) => [grade, ids.map(code)]));
        const any = codes.length > 0 || Object.values(grade_codes).some((list) => list.length > 0);
        return { ...row, codes, grade_codes, ...(any && { credit: offCredit }) };
      });
      return c.json({ items, next: page.next }, 200);
    });
}
