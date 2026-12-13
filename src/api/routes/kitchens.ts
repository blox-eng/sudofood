import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { ApiEnv } from "../../auth/verify.ts";
import { offCredit } from "../../domain/links.ts";
import { closest } from "../../domain/text.ts";
import { db } from "../../store/db.ts";
import { etagOf, ifMatches } from "../etag.ts";
import { ApiError, clip, errorResponse, serverErrorResponse, unavailable } from "../errors.ts";
import { codesOf, linkIdsFor, missingDetail, offCode, type Read, readRows, slug } from "./catalog.ts";

const id = z
  .string()
  .max(63, "An id is at most 63 characters.")
  .regex(slug, "An id is lowercase words joined by hyphens, such as cast-iron-pan.");

const fields = {
  equipment_ids: z
    .array(id)
    .max(200, "A kitchen holds at most 200 pieces of equipment.")
    .openapi({ description: "The equipment the cook has, by id (GET /v1/equipment).", example: ["oven", "cast-iron-pan"] }),
  pantry: z
    .array(
      z.strictObject({
        ingredient_id: id.openapi({ description: "An ingredient kind (GET /v1/ingredients)." }),
        grade: id.optional().openapi({ description: "One of the ingredient's grades, when the cook knows it." }),
        grams: z.number().positive().max(100_000).optional().openapi({ description: "How much is on hand, when known." }),
        codes: z
          .array(offCode)
          .max(10, "A pantry item holds at most 10 codes.")
          .optional()
          .openapi({
            description: "Open Food Facts codes for this item: a barcode, or a category such as en:eggs. sudo.food stores the codes only.",
            example: ["3017620422003"],
          }),
      }),
    )
    .max(200, "A pantry holds at most 200 ingredients.")
    // Each new code is a row the Worker writes for the cook, so a pantry holds few.
    .refine((pantry) => pantry.flatMap((item) => item.codes ?? []).length <= 50, "A pantry holds at most 50 codes.")
    .openapi({ description: "Ingredients on hand.", example: [{ ingredient_id: "egg", grade: "supermarket" }] }),
  avoided_technique_ids: z
    .array(id)
    .max(50, "A kitchen avoids at most 50 techniques.")
    .openapi({ description: "Techniques the cook will not use, by id (GET /v1/techniques).", example: ["deep-fry"] }),
};

const kitchenSchema = z
  .object({
    ...fields,
    updated_at: z.string(),
    credit: z.string().optional().openapi({ description: `With any code, "${offCredit}": show it wherever you show a code.` }),
  })
  .openapi("Kitchen", { description: "The signed-in cook's kitchen. Only its cook reads or changes it." });

export type KitchenRow = z.infer<typeof kitchenSchema>;
type KitchenFields = Partial<Omit<KitchenRow, "updated_at" | "credit">>;
type PantryItem = KitchenRow["pantry"][number];
// As stored: a pantry item keeps the ids of its links (0029), never the codes themselves.
type StoredItem = Omit<PantryItem, "codes"> & { link_ids?: string[] };
type StoredRow = Omit<KitchenRow, "pantry" | "credit"> & { pantry: StoredItem[] };

export const kitchenColumns = "equipment_ids,pantry,avoided_technique_ids,updated_at";

const putBody = z.strictObject({
  equipment_ids: fields.equipment_ids.default([]),
  pantry: fields.pantry.default([]),
  avoided_technique_ids: fields.avoided_technique_ids.default([]),
});

const patchBody = z.strictObject({
  equipment_ids: fields.equipment_ids.optional(),
  pantry: fields.pantry.optional(),
  avoided_technique_ids: fields.avoided_technique_ids.optional(),
});

const etagHeader = { ETag: { description: "The kitchen's version; send it back as If-Match.", schema: { type: "string" as const } } };

const kitchenResponse = (description: string) => ({
  description,
  headers: etagHeader,
  content: { "application/json": { schema: kitchenSchema } },
});

const signInResponses = {
  401: errorResponse("No sign-in, or one that is not valid for sudo.food. The WWW-Authenticate header says where to sign in."),
  500: serverErrorResponse,
  503: errorResponse("Sign-in is unavailable, or sudo.food is not answering. Try again in a few minutes."),
};

const cookRoute = { path: "/v1/kitchens/me", "x-access": "cook" } as const;

export const getKitchen = createRoute({
  ...cookRoute,
  method: "get",
  operationId: "get_kitchen",
  summary: "Get my kitchen",
  description:
    "Returns the signed-in cook's kitchen: equipment, pantry and avoided techniques, with its ETag. " +
    "Recipes and cooks fit it. Needs a sudo.food sign-in.",
  "x-effect": "read",
  responses: {
    200: kitchenResponse("The cook's kitchen."),
    404: errorResponse("No kitchen saved yet. Save one with PUT /v1/kitchens/me."),
    ...signInResponses,
  },
});

export const putKitchen = createRoute({
  ...cookRoute,
  method: "put",
  operationId: "put_kitchen",
  summary: "Save my kitchen",
  description:
    "Saves the signed-in cook's whole kitchen, creating it or replacing it: a list left out is saved empty. " +
    "Every id must be in the catalog. Needs a sudo.food sign-in.",
  "x-effect": "write",
  request: { body: { required: true, content: { "application/json": { schema: putBody } } } },
  responses: {
    200: kitchenResponse("The saved kitchen."),
    400: errorResponse("The body is not a kitchen, or names an id the catalog does not have. The detail names it."),
    415: errorResponse("The body is not JSON."),
    ...signInResponses,
  },
});

export const updateKitchen = createRoute({
  ...cookRoute,
  method: "patch",
  operationId: "update_kitchen",
  summary: "Change my kitchen",
  description:
    "Changes the lists it is sent (a JSON Merge Patch) and keeps the others: send the whole new list, " +
    "such as every equipment id with the new one added. With If-Match, it changes only the kitchen of that ETag. " +
    "For a barcode, read the product yourself from https://world.openfoodfacts.org/api/v2/product/<code>, at most 15 requests a minute. " +
    "When Open Food Facts does not know it, say so, ask the cook what it is, and change nothing. Match its categories to list_ingredients' codes: " +
    "when several kinds match, ask which; when none, ask, and if no kind fits say sudo.food doesn't have that ingredient yet. " +
    "Take a grade only from a label that matches grade_codes; else save no grade and say: no grade on the label. " +
    "Save the kind, the grade and the barcode in the pantry item's codes. sudo.food stores codes only. " +
    "Show 'Open Food Facts codes © Open Food Facts contributors, ODbL' wherever you show a code. " +
    "Needs a sudo.food sign-in.",
  "x-effect": "write",
  request: {
    headers: z.object({
      "if-match": z.string().optional().openapi({ description: "The ETag the cook last read; 412 when the kitchen changed since." }),
    }),
    body: {
      required: true,
      content: { "application/merge-patch+json": { schema: patchBody }, "application/json": { schema: patchBody } },
    },
  },
  responses: {
    200: kitchenResponse("The changed kitchen."),
    400: errorResponse("The body is not a kitchen patch, or names an id the catalog does not have. The detail names it."),
    404: errorResponse("No kitchen saved yet. Save one with PUT /v1/kitchens/me."),
    412: errorResponse("The kitchen changed since the ETag in If-Match. Read it again and send the change again."),
    415: errorResponse("The body is not JSON."),
    ...signInResponses,
  },
});

export const kitchensRoutes = [getKitchen, putKitchen, updateKitchen];

const changed = () =>
  new ApiError(412, "precondition-failed", "Your kitchen changed since you read it. Read it again with GET /v1/kitchens/me and send the change again.");

function unknownId(noun: string, table: string, wanted: string, ids: string[]): ApiError {
  return new ApiError(400, "bad-request", missingDetail(noun, wanted, closest(wanted, ids), `See them all at /v1/${table}.`));
}

// Every id the cook sends must be in the published catalog, and a grade on its ingredient's scale.
export async function checkIds(read: Read, kitchen: KitchenFields): Promise<void> {
  const [equipment, techniques, ingredients] = await Promise.all([
    readRows<{ id: string }>(read, "/equipment?select=id&status=eq.published"),
    readRows<{ id: string }>(read, "/techniques?select=id&status=eq.published"),
    readRows<{ id: string; grade_scale: string[] }>(read, "/ingredients?select=id,grade_scale"),
  ]);
  const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
  const lacking = (wanted: string[] | undefined, known: string[]) => wanted?.find((one) => !known.includes(one));

  const equipmentId = lacking(kitchen.equipment_ids, ids(equipment));
  if (equipmentId !== undefined) throw unknownId("equipment", "equipment", equipmentId, ids(equipment));
  const techniqueId = lacking(kitchen.avoided_technique_ids, ids(techniques));
  if (techniqueId !== undefined) throw unknownId("technique", "techniques", techniqueId, ids(techniques));
  for (const { ingredient_id, grade } of kitchen.pantry ?? []) {
    const kind = ingredients.find((row) => row.id === ingredient_id);
    if (kind === undefined) throw unknownId("ingredient", "ingredients", ingredient_id, ids(ingredients));
    if (grade !== undefined && !kind.grade_scale.includes(grade)) {
      const grades = kind.grade_scale.length > 0 ? `Its grades: ${kind.grade_scale.join(", ")}.` : "It has no grades.";
      throw new ApiError(400, "bad-request", `No grade '${clip(grade)}' for ${kind.id}. ${grades}`);
    }
  }
}

// An id sent twice is held once.
export function once<Fields extends KitchenFields>(kitchen: Fields): Fields {
  return {
    ...kitchen,
    ...(kitchen.equipment_ids && { equipment_ids: [...new Set(kitchen.equipment_ids)] }),
    ...(kitchen.avoided_technique_ids && { avoided_technique_ids: [...new Set(kitchen.avoided_technique_ids)] }),
  };
}

async function written(res: Response): Promise<StoredRow[]> {
  if (!res.ok) {
    console.error("kitchens: the database answered", res.status, await res.text());
    throw unavailable();
  }
  return (await res.json()) as StoredRow[];
}

// Each item's codes become link ids, made by the Worker: no cook may write the links table.
async function stored(env: Env, pantry: PantryItem[], cook: string): Promise<StoredItem[]> {
  const ids = await linkIdsFor(env, pantry.flatMap((item) => item.codes ?? []), cook);
  return pantry.map(({ codes: given, ...item }) => (given === undefined ? item : { ...item, link_ids: ids.splice(0, given.length) }));
}

// The kitchen as the cook reads it: codes in place of link ids, and the credit when any code shows.
async function shown(read: Read, row: StoredRow): Promise<KitchenRow> {
  const codeOf = await codesOf(read, row.pantry.flatMap((item) => item.link_ids ?? []));
  const pantry: PantryItem[] = row.pantry.map(({ link_ids, ...item }) => (link_ids === undefined ? item : { ...item, codes: link_ids.map(codeOf) }));
  return { ...row, pantry, ...(pantry.some((item) => (item.codes ?? []).length > 0) && { credit: offCredit }) };
}

async function withEtag(c: Context<ApiEnv>, row: KitchenRow) {
  c.header("etag", await etagOf(row));
  return c.json(row, 200);
}

export function addKitchensRoutes(app: OpenAPIHono<ApiEnv>) {
  // Row-level security keeps each cook to their own row; the user_id filter says so again.
  const own = (c: Context<ApiEnv>) => ({ read: db(c.env, c.get("cook").token), userId: c.get("cook").userId });
  const current = async (read: Read, userId: string) => {
    const [row] = await readRows<StoredRow>(read, `/kitchens?select=${kitchenColumns}&user_id=eq.${userId}`);
    if (row === undefined) throw new ApiError(404, "not-found", "You have no kitchen saved yet. Save one with PUT /v1/kitchens/me.");
    return shown(read, row);
  };

  return app
    .openapi(getKitchen, async (c) => {
      const { read, userId } = own(c);
      return withEtag(c, await current(read, userId));
    })
    .openapi(putKitchen, async (c) => {
      const { read } = own(c);
      const kitchen = once(c.req.valid("json"));
      await checkIds(read, kitchen);
      const [row] = await written(
        await read(`/kitchens?on_conflict=user_id&select=${kitchenColumns}`, {
          method: "POST",
          headers: { prefer: "resolution=merge-duplicates,return=representation" },
          body: JSON.stringify({ ...kitchen, pantry: await stored(c.env, kitchen.pantry, c.get("cook").userId) }),
        }),
      );
      if (row === undefined) throw unavailable();
      return withEtag(c, await shown(read, row));
    })
    .openapi(updateKitchen, async (c) => {
      const { read, userId } = own(c);
      const patch = once(c.req.valid("json"));
      const wanted = c.req.valid("header")["if-match"];
      await checkIds(read, patch);
      const before = await current(read, userId);
      if (wanted !== undefined && !ifMatches(wanted, await etagOf(before))) throw changed();
      if (Object.keys(patch).length === 0) return withEtag(c, before);

      // With If-Match, the write goes through only if nobody changed the kitchen since it was read.
      const unchanged = wanted === undefined ? "" : `&updated_at=eq.${encodeURIComponent(before.updated_at)}`;
      const [row] = await written(
        await read(`/kitchens?user_id=eq.${userId}${unchanged}&select=${kitchenColumns}`, {
          method: "PATCH",
          headers: { prefer: "return=representation" },
          body: JSON.stringify(patch.pantry === undefined ? patch : { ...patch, pantry: await stored(c.env, patch.pantry, userId) }),
        }),
      );
      if (row === undefined) throw changed();
      return withEtag(c, await shown(read, row));
    });
}
