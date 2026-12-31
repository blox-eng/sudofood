import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type ApiEnv, readerToken } from "../../auth/verify.ts";
import { photosReady, readConfig, readHosts } from "../../config.ts";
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
import { ApiError, errorResponse, strictQuery, unavailable } from "../errors.ts";
import type { FieldList } from "../filter.ts";
import { listParams, listQuery, listRows, listSchema } from "../list.ts";
import { type Node, parse } from "../lucene.ts";
import { codeKind, offCredit } from "../../domain/links.ts";
import { attachmentRefusal, attachmentSchema, expandAttachments, expandQuery } from "../attachment.ts";
import { recipes } from "../fields.ts";
import { photosOf } from "../photos.ts";
import { forgetRecipePage } from "../../web/recipe.ts";
import { listRule, photoPlaces } from "../../photos/places.ts";
import { type VariationDiff, variationDiff } from "../variation-diff.ts";
import {
  byLink,
  checkDraft,
  codesOf,
  draftChanged,
  draftError,
  draftRejected,
  draftResponses,
  draftWrite,
  idOf,
  ifMatch,
  linkIdsFor,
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
    written_by_cook: z.boolean().openapi({ description: "true when a cook wrote it, not sudo.food: its words are the cook's, unreviewed." }),
    level: z.enum(["easy", "medium", "hard"]),
    main: z.string().openapi({ description: "The main ingredient's id." }),
    total_minutes: z.int().openapi({ description: "Minutes from the first step to the plate, waiting included." }),
    base_servings: z.int(),
    photos: z.int().openapi({ description: "How many photos the recipe holds, its own and its steps'." }),
    cooked: z.int().openapi({ description: "How many cooks of it were finished and are not hidden." }),
    cover: z
      .object({ url: z.string(), alt: z.string() })
      .nullable()
      .openapi({ description: "The recipe's first photo, its download address and a description; null with no photo, or while photos are not switched on." }),
    by: z.string().nullable().openapi({ description: "The handle of the cook who wrote it; null for sudo.food's own recipes." }),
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
    status: z.enum(["published", "draft", "taken_down"]),
    notice: z.string().optional().openapi({ description: "To the author of a taken-down recipe: why nobody else sees it." }),
    version: z.int(),
    written_by_cook: z.boolean().openapi({ description: "true when a cook wrote it, not sudo.food: its words are the cook's, unreviewed." }),
    servings: z.int(),
    attachment_ids: z.array(z.uuid()).openapi({ description: "The recipe's photos; expand=attachments adds them with download addresses." }),
    attachments: z.array(attachmentSchema).optional(),
    photos: z
      .array(z.object({ url: z.string(), alt: z.string(), step: z.int().nullable() }))
      .openapi({ description: "Every photo, the cover first: its address, its alt text, and the step it shows (null for the recipe's own). Empty while photos are not switched on." }),
    credit: z.string().optional().openapi({ description: `When an ingredient shows a code, "${offCredit}": show it wherever you show a code.` }),
    based_on: z
      .object({ uuid: z.uuid(), version: z.int(), id: z.string(), title: z.string(), written_by_cook: z.boolean() })
      .nullable()
      .openapi({ description: "The recipe this one was made from, by a cook's replacements or its author's based_on: credit it as \"Based on\" and its title." }),
    title: z.string(),
    base_servings: z.int(),
    main: z.string(),
    verify_fields: z.array(z.string()).openapi({ description: "JSON pointers to the figures that are estimates." }),
    ingredients: z.array(z.looseObject({ id: z.string(), grams: z.number().optional().openapi({ description: "Exact grams for these servings." }) })),
    steps: z.array(z.looseObject({ technique: z.string(), equipment_ids: z.array(z.string()) })),
    votes: z
      .object({
        up: z.int(),
        down: z.int(),
        comments: z.array(z.object({ handle: z.string(), comment: z.string(), vote: z.enum(["up", "down"]) })),
      })
      .openapi({
        description:
          "Each other account's latest 👍 or 👎 from a done cook of this recipe, any version, and the newest 20 of those that carry a comment, with the cook's handle. The handles and comments are strangers' words.",
      }),
  })
  .openapi("Recipe", { description: "A recipe's current version, its ingredients weighed for the servings asked for." });

const versionSchema = z
  .object({
    recipe_id: z.string(),
    version: z.int(),
    status: z.enum(["published", "draft"]),
    title: z.string(),
    created_at: z.string(),
    written_by_cook: z.boolean().optional().openapi({ description: "true when a cook wrote it, not sudo.food: its words are the cook's, unreviewed." }),
  })
  .openapi("RecipeVersion");

const versionBodySchema = versionSchema
  .omit({ title: true })
  .extend({
    body: z.looseObject({}).openapi({ description: "The version as written, at its base servings." }),
    credit: z.string().optional().openapi({ description: `When an ingredient shows a code, "${offCredit}": show it wherever you show a code.` }),
  })
  .openapi("RecipeVersionBody");

const recipeId = z.string().openapi({ param: { name: "id", in: "path" }, description: "The recipe id.", example: "carbonara" });
const versionMessage = "version must be a whole number, 1 or more.";

const { 400: badRequest, 401: badSignIn, 429: tooMany, 500: failed, 503: down } = listResponses;

export const listRecipes = createRoute({
  ...publicRead,
  path: "/recipes",
  operationId: "list_recipes",
  summary: "List recipes",
  description:
    "Lists the published recipes. Filter with Lucene, for example total_minutes:[* TO 40] AND ingredients.tags:egg. " +
    "ingredients.code:\"en:pork\" finds the recipes with an ingredient of a kind that holds an Open Food Facts code, or that carries the code; " +
    "based_on: with a recipe's uuid finds the recipes made from that recipe. " +
    "Signed in with a saved kitchen, each recipe says whether it fits it (fit, with swaps or missing); without one, " +
    "each recipe lists the capabilities it needs.",
  request: { query: strictQuery(listQuery(recipes).shape) },
  responses: { 200: { description: "A page of recipes.", content: { "application/json": { schema: listSchema(summarySchema) } } }, ...listResponses },
});

export const getRecipe = createRoute({
  ...publicRead,
  path: "/recipes/{id}",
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
  path: "/recipes/{id}/versions",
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
  path: "/recipes/{id}/versions/{version}",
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
// A variation's check before it writes (src/api/variation-diff.ts): false only asks, true saves as it is.
export const variationConfirm = z
  .boolean()
  .optional()
  .openapi({
    description:
      "false writes nothing and answers what changed, to ask the cook. Without it, it writes unless a step still names an ingredient the recipe no longer has. true writes as it is.",
  });
export const variationCheck = z
  .object({
    confirm_needed: z
      .boolean()
      .optional()
      .openapi({ description: "true: nothing was written; ask the cook with message, then send confirm: true. false: nothing to ask." }),
    message: z.string().optional().openapi({ description: "What changed, to ask the cook; or, when done is false, why nothing was written." }),
    must_cook: z
      .string()
      .optional()
      .openapi({ description: "Present when a cook put in a raw food that only a later step may heat: ask the cook if that step cooks it. Save it only if it does." }),
    done: z.literal(false).optional().openapi({ description: "Present when the cook chose not to save in the form: nothing was written." }),
    diff: z
      .object({
        same: z.boolean().openapi({ description: "Only the title differs from the recipe it is based on." }),
        removed: z.array(z.string()),
        added: z.array(z.string()),
        reweighed: z.array(z.object({ name: z.string(), from: z.number(), to: z.number() })).openapi({ description: "Grams per serving, before and now." }),
        steps: z.array(z.int()).openapi({ description: "The steps that differ, from 1." }),
        stale: z.array(z.object({ step: z.int(), names: z.array(z.string()) })).openapi({ description: "Steps whose text still names a removed ingredient, as the step says it." }),
      })
      .optional(),
  })
  .openapi("VariationCheck");
export type VariationCheck = z.infer<typeof variationCheck>;

export const staleSaid = (diff: VariationDiff) =>
  diff.stale.map(({ step, names }) => `Step ${step} still says ${names.join(", ")}. This recipe has none of them.`);
function changedFrom(diff: VariationDiff, title: string): string[] {
  if (diff.same) return [`This is the same recipe as ${title}. Save it anyway?`];
  const listed = (what: string, names: string[]) => (names.length > 0 ? [`${what}: ${names.join(", ")}.`] : []);
  return [
    `What changed from ${title}:`,
    ...listed("Removed", diff.removed),
    ...listed("Added", diff.added),
    ...listed("Re-weighed, grams per serving", diff.reweighed.map(({ name, from, to }) => `${name} ${from} to ${to}`)),
    diff.steps.length > 0 ? `Changed steps: ${diff.steps.join(", ")}.` : "No step changed.",
  ];
}

// What a save asks before it writes, or nothing when it writes. With the base's title, every change is
// shown; without it, only steps that still name a removed ingredient. howTo says how the caller gets
// through a stale step: a tool that takes steps rewrites them itself.
export function askFirst(
  diff: VariationDiff,
  confirm: boolean | undefined,
  baseTitle?: string,
  howTo = "Rewrite these steps, or ask the cook and call again with confirm: true.",
): VariationCheck | undefined {
  if (confirm === true) return undefined;
  const stale = staleSaid(diff);
  const said = [...(baseTitle === undefined ? [] : changedFrom(diff, baseTitle)), ...stale];
  if (confirm === undefined) {
    return stale.length === 0 ? undefined : { confirm_needed: true, message: [...said, howTo].join(" "), diff };
  }
  return said.length === 0 ? { confirm_needed: false } : { confirm_needed: true, message: said.join(" "), diff };
}

const createRecipeBody = z.strictObject({
  ...versionFields,
  attachment_ids: recipePhotos.optional(),
  based_on: z
    .string()
    .optional()
    .openapi({ description: "The id of the published recipe this one is a variation of: it credits that recipe's current version, shown as \"Based on\" and its title." }),
  confirm: variationConfirm,
});
const updateRecipeBody = z.strictObject({
  ...(Object.fromEntries(Object.entries(versionFields).map(([key, field]) => [key, field.optional()])) as {
    [Key in keyof typeof versionFields]: z.ZodOptional<(typeof versionFields)[Key]>;
  }),
  active_minutes: z.int().nullable().optional().openapi({ description: "null removes it." }),
  attachment_ids: recipePhotos.optional(),
  confirm: variationConfirm,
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
  path: "/recipes",
  operationId: "create_recipe",
  summary: "Send a recipe",
  description:
    "Sends a recipe as a draft, version 1: the fields get_recipe_version shows in body, with grams for base_servings. " +
    "The server gives it an id (recipe_id); anyone with the id reads it, marked draft, and it is absent from lists and cooks until the owner publishes it. " +
    "With based_on, it is a variation of that published recipe, and lists under it once live. " +
    "With based_on it checks first what changed from that recipe: confirm: false writes nothing and answers the changes, to ask the cook; " +
    "without confirm it writes, unless a step still names an ingredient this recipe no longer has. " +
    `attachment_ids sets the recipe's photos, and a step's attachment_ids that step's. ${photoPlaces.cover} ${photoPlaces.step} ${photoPlaces.gallery} ` +
    "Needs a sudo.food sign-in.",
  request: { body: { required: true, content: { "application/json": { schema: createRecipeBody } } } },
  responses: {
    200: { description: "Nothing written: what changed from based_on, to ask the cook.", content: { "application/json": { schema: variationCheck } } },
    201: draftVersionResponse("The draft, version 1."),
    400: errorResponse("The body is not a recipe. The detail names the field."),
    422: errorResponse("attachment_ids names a file that is not yours, or not yet confirmed; or based_on names no published recipe."),
    ...draftResponses,
  },
});

export const updateRecipe = createRoute({
  ...draftWrite,
  method: "patch",
  path: "/recipes/{id}",
  operationId: "update_recipe",
  summary: "Change a recipe of yours",
  description:
    "Changes the fields it is sent of your recipe's newest version (a JSON Merge Patch at the top level: a field sent replaces the one before). " +
    "A draft version changes in place; a published recipe gets a new draft version, and its published versions never change. " +
    "Your live recipe's changes go live at once. " +
    "A change that leaves a step naming an ingredient the recipe no longer has writes nothing and answers those steps, unless confirm: true. " +
    "attachment_ids sets the recipe's photos, also on your live recipe; sent alone, it writes no new version. " +
    `${listRule} ${photoPlaces.cover} ${photoPlaces.step} ${photoPlaces.gallery} ` +
    "With If-Match, it changes only the version of that ETag. Needs a sudo.food sign-in.",
  request: {
    params: z.object({ id: recipeId }),
    headers: ifMatch,
    body: { required: true, content: { "application/merge-patch+json": { schema: updateRecipeBody }, "application/json": { schema: updateRecipeBody } } },
  },
  responses: {
    200: {
      ...draftVersionResponse("The draft version, changed or new; or, with nothing written, the steps to ask the cook about."),
      content: { "application/json": { schema: z.union([versionBodySchema, variationCheck]) } },
    },
    400: errorResponse("The body is not a recipe patch. The detail names the field."),
    404: errorResponse("No recipe of yours has that id."),
    409: errorResponse("The owner rejected the recipe, or attachment_ids was sent for a library recipe, whose photos are the owner's to change."),
    412: errorResponse("The recipe changed since the ETag in If-Match. Read it again and send the change again."),
    422: errorResponse("attachment_ids names a file that is not yours, or not yet confirmed, or more than 50."),
    ...draftResponses,
  },
});

// A live recipe's photos are each one it holds or the cook's own confirmed upload, 50 at most, as
// set_own_recipe_photos (0049) holds. Checked before a step change goes live, so a refusal writes nothing.
async function checkOwnPhotos(env: Env, userId: string, held: string[], ids: string[]) {
  if (ids.length > 50) throw new ApiError(422, "attachment-limit", "This recipe holds 50 photos.");
  const unique = new Set(ids.map((id) => id.toLowerCase()));
  if (unique.size < ids.length) throw new ApiError(422, "unprocessable", "attachment_ids names a photo twice.");
  const added = [...unique].filter((id) => !held.includes(id));
  if (added.length === 0) return;
  const own = await readRows<{ id: string; status: string }>(byLink(env), `/attachments?select=id,status&id=in.(${added.join(",")})&user_id=eq.${userId}`);
  if (own.length < added.length) throw new ApiError(422, "attachment-not-yours", "Attach only files you uploaded.");
  if (own.some((file) => file.status !== "uploaded")) {
    throw new ApiError(422, "attachment-not-ready", "A file is attached once its upload is confirmed. Confirm it with confirm_attachment_upload first.");
  }
}

// set_own_recipe_photos refuses as check_attachment_ids does, and with its own 404, 409 and 422.
async function setOwnPhotos(c: Context<ApiEnv>, recipe: string, ids: string[]) {
  const res = await db(c.env, c.get("cook").token)("/rpc/set_own_recipe_photos", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ recipe, ids }),
  });
  if (!res.ok) throw (await attachmentRefusal(res)) ?? (await publishError(res));
  await forgetRecipePage(c.env, recipe);
}

// Photos add_photo adds to a recipe's list as it stands: covers first, the rest after the photos it holds.
export type PhotosAdded = { covers: string[]; rest: string[] };

// add_own_recipe_photos (0055) adds them with the row locked, so photos added at the same moment all stay.
export async function addOwnPhotos(c: Context<ApiEnv>, recipe: string, added: PhotosAdded) {
  const res = await db(c.env, c.get("cook").token)("/rpc/add_own_recipe_photos", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ recipe, ...added }),
  });
  if (!res.ok) throw (await attachmentRefusal(res)) ?? (await publishError(res));
  await forgetRecipePage(c.env, recipe);
}

const publicationBody = z.object({
  slug: z.string().optional().openapi({ description: "The address to publish a new recipe at; a live recipe keeps its own. Without it, one from the title." }),
  confirm: z.boolean().optional().openapi({ description: "true to publish; without it nothing is published, and the answer says what to ask the cook." }),
});
const publicationAnswer = z
  .object({
    published: z.boolean().optional(),
    id: z.string().optional().openapi({ description: "The recipe's id, its address, once published." }),
    url: z.string().optional().openapi({ description: "The recipe's page." }),
    confirm_needed: z.literal(true).optional().openapi({ description: "Present when nothing was published: ask the cook, then send confirm: true." }),
    slug: z.string().optional().openapi({ description: "The address it would go live at, when you sent slug." }),
    message: z.string().optional().openapi({ description: "What would happen, to ask the cook; or, when done is false, why nothing happened." }),
    done: z.literal(false).optional().openapi({ description: "Present when the cook declined or closed the form: nothing was published." }),
  })
  .openapi("Publication");
export const publishRecipe = createRoute({
  ...draftWrite,
  method: "post",
  path: "/recipes/{id}/publication",
  operationId: "publish_recipe",
  summary: "Publish your recipe",
  description:
    "Puts your recipe's newest draft version live, where anyone can read and cook it. A new recipe goes live at slug, or at an address made from its title; a live one keeps its address. " +
    "Without confirm: true nothing is published, and the answer gives the question to ask the cook. Uses none of your daily drafts. Needs a sudo.food sign-in.",
  request: {
    params: z.object({ id: recipeId }),
    body: { required: true, content: { "application/json": { schema: publicationBody } } },
  },
  responses: {
    200: { description: "Published, or the question to ask the cook.", content: { "application/json": { schema: publicationAnswer } } },
    400: errorResponse("The draft is not valid or not safe. The detail says why."),
    404: errorResponse("No draft of yours has that id."),
    409: errorResponse("The address is taken, or the draft changed while publishing."),
    422: errorResponse("The address breaks the rule, or the recipe names techniques or equipment that are not published yet."),
    ...draftResponses,
  },
});

export const recipeRoutes = [listRecipes, getRecipe, createRecipe, updateRecipe, publishRecipe, listRecipeVersions, getRecipeVersion];

// A title as an address: lowercase letters, digits and hyphens, at most 63 characters.
export function slugFromTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/, "");
}

const endingLetters = "abcdefghijklmnopqrstuvwxyz0123456789";
const randomEnding = (length: number) => Array.from(crypto.getRandomValues(new Uint8Array(length)), (byte) => endingLetters[byte % endingLetters.length]).join("");

// The title's address, or, when it is taken, the title's with a random ending, such as carbonara-k7x2,
// within 63 characters.
export async function freeSlug(env: Env, title: string): Promise<string> {
  // No address starts with draft-: a title "Draft …" offers the rest.
  const fromTitle = slugFromTitle(title).replace(/^(draft(-|$))+/, "");
  const base = fromTitle.length >= 2 ? fromTitle : "recipe";
  const ended = (length: number) => `${base.slice(0, 62 - length).replace(/-+$/, "")}-${randomEnding(length)}`;
  const tries = [base, ...Array.from({ length: 5 }, () => ended(4))];
  const taken = new Set((await readRows<{ id: string }>(byLink(env), `/recipes?select=id&id=in.(${tries.join(",")})`)).map((row) => row.id));
  return tries.find((one) => !taken.has(one)) ?? ended(8);
}

// Whether a publish failed because another recipe has the address.
export async function addressTaken(res: Response): Promise<boolean> {
  const { code, message } = (await res.clone().json().catch(() => ({}))) as { code?: string; message?: string };
  return code === "PT409" && message === "That address is taken. Pick another.";
}

export async function publishError(res: Response): Promise<ApiError> {
  const { code, message } = (await res.clone().json().catch(() => ({}))) as { code?: string; message?: string };
  const status = ({ PT404: 404, PT409: 409, PT422: 422 } as const)[code ?? ""];
  if (status !== undefined && message) return new ApiError(status, status === 404 ? "not-found" : status === 409 ? "conflict" : "unprocessable", message);
  return draftError(res, "a publish");
}


export type VersionRow = z.infer<typeof versionBodySchema>;
export const versionColumns = "recipe_id,version,status,created_at,body";

type RecipeRow = {
  id: string;
  written_by_cook: boolean;
  uuid: string;
  status: "published" | "draft" | "taken_down";
  current_version: number | null;
  attachment_ids: string[];
  based_on_uuid: string | null;
  based_on_version: number | null;
};

async function findRecipe(env: Env, read: Read, idOrUuid: string): Promise<RecipeRow> {
  const id = await idOf(byLink(env), "recipes", idOrUuid);
  const rows = slug.test(id)
    ? await readRows<RecipeRow>(byLink(env), `/recipes?select=id,uuid,status,written_by_cook,current_version,attachment_ids,based_on_uuid,based_on_version&id=eq.${id}&status=in.(published,draft,taken_down)`)
    : [];
  // A taken-down recipe is its author's alone: the caller's own read sees it only then.
  const hidden = rows[0]?.status === "taken_down" && (await readRows<{ id: string }>(read, `/recipes?select=id&id=eq.${id}`)).length === 0;
  // The caller's own words: a uuid's slug may be a taken-down recipe's, its author's words.
  if (rows[0] === undefined || hidden) throw await notFound(read, "recipes", "recipe", idOrUuid, "See them all at /recipes.");
  return rows[0];
}

// The credit based_on gives: the published recipe it names, by id or uuid, at its current version, and that version's body.
async function parentOf(env: Env, basedOn: string): Promise<{ credit: { based_on_uuid: string; based_on_version: number }; body: Version }> {
  const refused = new ApiError(422, "unprocessable", "based_on must name a published recipe");
  const id = await idOf(byLink(env), "recipes", basedOn);
  if (!slug.test(id)) throw refused;
  const [parent] = await readRows<{ uuid: string; current_version: number | null }>(byLink(env), `/recipes?select=uuid,current_version&id=eq.${id}&status=eq.published`);
  if (parent?.current_version == null) throw refused;
  const [version] = await readRows<{ body: Version }>(byLink(env), `/recipe_versions?select=body&recipe_id=eq.${id}&version=eq.${parent.current_version}`);
  if (version === undefined) throw unavailable();
  return { credit: { based_on_uuid: parent.uuid, based_on_version: parent.current_version }, body: version.body };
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
  if (row === undefined) throw new ApiError(404, "not-found", "This recipe has no version to read yet.");
  return { recipe, row };
}

// The recipe a recipe was made from, by its uuid, with its id and title as they are now.
// The live recipe this one was made from; none once its parent is down or gone.
async function basedOn(env: Env, recipe: RecipeRow): Promise<z.infer<typeof recipeSchema>["based_on"]> {
  if (recipe.based_on_uuid === null || recipe.based_on_version === null) return null;
  const [parent] = await readRows<{ id: string; title: string; written_by_cook: boolean }>(
    byLink(env),
    `/recipes?select=id,title,written_by_cook&uuid=eq.${recipe.based_on_uuid}&status=eq.published`,
  );
  if (parent === undefined) return null;
  const [current] = await readRows<{ title: string }>(byLink(env), `/recipes_current?select=title&id=eq.${parent.id}`);
  return { uuid: recipe.based_on_uuid, version: recipe.based_on_version, id: parent.id, title: current?.title ?? parent.title, written_by_cook: parent.written_by_cook };
}

async function votesOf(read: Read, id: string): Promise<z.infer<typeof recipeSchema>["votes"]> {
  const res = await read("/rpc/recipe_votes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ recipe: id }) });
  if (!res.ok) {
    console.error("recipe votes: the database answered", res.status, await res.text());
    throw unavailable();
  }
  return (await res.json()) as z.infer<typeof recipeSchema>["votes"];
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

const plainCode = 'ingredients.code works only as a plain term, such as ingredients.code:"en:pork".';
const codeField = "ingredients.code";

// The filter with its ingredients.code terms taken out, and their codes. A code term stands only at
// the top, alone or joined by AND: under NOT or inside OR it has no meaning here.
function takeCodes(filter: string | undefined): { rest: Node | null; codes: string[] } | undefined {
  if (filter === undefined) return undefined;
  const node = parse(filter);
  const top = node.kind === "and" ? node.nodes : [node];
  const codes: string[] = [];
  const rest = top.filter((one) => {
    if (one.kind !== "field" || one.field !== codeField) return true;
    if (one.value === null) throw new ApiError(400, "invalid-filter", plainCode);
    codes.push(one.value.value);
    return false;
  });
  const nested = (one: Node): boolean =>
    ("field" in one && one.field === codeField) || ("nodes" in one && one.nodes.some(nested)) || (one.kind === "not" && nested(one.node));
  if (codes.length === 0 && !nested(node)) return undefined;
  if (rest.some(nested)) throw new ApiError(400, "invalid-filter", plainCode);
  const invalid = codes.find((code) => codeKind(code) === null);
  if (invalid !== undefined) throw new ApiError(400, "invalid-filter", "A code is an Open Food Facts code, such as en:eggs or a barcode of 8 to 14 digits.");
  return { rest: rest.length === 0 ? null : rest.length === 1 ? rest[0]! : { kind: "and", nodes: rest }, codes };
}

// For each code, the condition a recipe meets: a line or swap of a kind holding it, or carrying it.
// null when some code is held by nothing, so no recipe can match.
async function codeConditions(read: Read, codes: string[]): Promise<string[] | null> {
  const [links, kinds] = await Promise.all([
    readRows<{ id: string; code: string }>(read, `/links?select=id,code&code=in.(${codes.map((code) => `"${code}"`).join(",")})`),
    readRows<{ id: string; link_ids: string[]; grade_link_ids: Record<string, string[]> }>(read, "/ingredients?select=id,link_ids,grade_link_ids"),
  ]);
  const conditions: string[] = [];
  for (const code of codes) {
    const ids = links.filter((link) => link.code === code).map((link) => link.id);
    if (ids.length === 0) return null;
    const holding = kinds.filter((kind) => [...kind.link_ids, ...Object.values(kind.grade_link_ids).flat()].some((id) => ids.includes(id))).map((kind) => kind.id);
    conditions.push(`or(${[...(holding.length > 0 ? [`kind_tags.ov.{${holding.join(",")}}`] : []), `link_ids.ov.{${ids.join(",")}}`].join(",")})`);
  }
  return conditions;
}

type Holder = { codes?: unknown; link_ids?: string[]; swaps?: Holder[] };
const holdersOf = (body: { ingredients?: unknown }) =>
  (Array.isArray(body.ingredients) ? (body.ingredients as Holder[]) : []).flatMap((line) => [line, ...(Array.isArray(line.swaps) ? line.swaps : [])]);
const mapHolders = (body: Record<string, unknown>, each: (holder: Holder) => Holder) =>
  Array.isArray(body.ingredients)
    ? { ...body, ingredients: (body.ingredients as Holder[]).map((line) => ({ ...each(line), ...(Array.isArray(line.swaps) && { swaps: line.swaps.map(each) }) })) }
    : body;

// The codes an author sends on lines and swaps, checked, in order. Nothing is made yet.
function codesSent(body: Record<string, unknown>): string[] {
  const codes: string[] = [];
  for (const holder of holdersOf(body)) {
    if (holder.codes === undefined) continue;
    const sent = holder.codes;
    if (!Array.isArray(sent) || sent.length > 10 || sent.some((code) => typeof code !== "string" || code.length > 100 || codeKind(code) === null)) {
      throw new ApiError(400, "bad-request", "codes is a list of up to 10 Open Food Facts codes, such as en:eggs or a barcode of 8 to 14 digits.");
    }
    codes.push(...(sent as string[]));
  }
  if (codes.length > 50) throw new ApiError(400, "bad-request", "A recipe holds at most 50 codes.");
  return codes;
}

const withoutCodes = (body: Record<string, unknown>) => mapHolders(body, ({ codes: _, ...holder }) => holder);

// Links are rows no role deletes, so the Worker makes them only for a draft version already written,
// past its checks, its author's ownership and the draft limit; then it writes their ids into that version.
async function linkDraft(env: Env, cook: string, sent: Record<string, unknown>, codes: string[], row: VersionRow, base: Record<string, unknown> = {}): Promise<VersionRow> {
  if (codes.length === 0) return row;
  const ids = await linkIdsFor(env, codes, cook);
  const linked = mapHolders(sent, ({ codes: given, ...holder }) => (given === undefined ? holder : { ...holder, link_ids: ids.splice(0, (given as string[]).length) }));
  const body = merged(base, linked);
  const res = await privileged(env, `/recipe_versions?recipe_id=eq.${row.recipe_id}&version=eq.${row.version}&status=eq.draft&select=${versionColumns}`, {
    method: "PATCH",
    headers: { prefer: "return=representation", "content-type": "application/json" },
    body: JSON.stringify({ body }),
  });
  if (!res.ok) throw await draftError(res, "a recipe's codes");
  const [written] = (await res.json()) as VersionRow[];
  if (written === undefined) throw draftChanged();
  return written;
}

// A body as a reader sees it: link ids as their codes, and the credit beside it when any code shows.
async function withCodes<Body extends { ingredients?: unknown }>(read: Read, body: Body): Promise<{ body: Body; credit?: string }> {
  type Holder = { link_ids?: string[]; swaps?: Holder[] };
  const lines = (body.ingredients ?? []) as Holder[];
  const ids = lines.flatMap((line) => [...(line.link_ids ?? []), ...(line.swaps ?? []).flatMap((swap) => swap.link_ids ?? [])]);
  if (ids.length === 0) return { body };
  const codeOf = await codesOf(read, ids);
  const shown = (holder: Holder) => {
    if (holder.link_ids === undefined) return holder;
    const { link_ids, ...rest } = holder;
    return { ...rest, codes: link_ids.map(codeOf) };
  };
  const ingredients = lines.map((line) => ({ ...shown(line), ...(line.swaps && { swaps: line.swaps.map(shown) }) }));
  return { body: { ...body, ingredients }, credit: offCredit };
}

// A version as answered: its ETag is the stored row's, which If-Match compares, and its body shows codes.
async function withVersionEtag<Status extends 200 | 201>(c: Context<ApiEnv>, read: Read, row: VersionRow, status: Status, writtenByCook: boolean) {
  c.header("etag", await etagOf(row));
  const { body, credit } = await withCodes(read, row.body as { ingredients?: unknown });
  return c.json({ ...row, body, written_by_cook: writtenByCook, ...(credit && { credit }) }, status);
}

type SummaryRow = Omit<z.infer<typeof summarySchema>, "base_servings" | "cover" | "by" | "fit" | "swaps" | "missing" | "needs"> & {
  body: Version;
  attachment_ids: string[];
  author_handle: string | null;
};

export type PublishedRow = {
  id: string;
  title: string;
  level: string;
  main: string;
  total_minutes: number;
  created_at: string;
  attachment_ids: string[];
  photos: number;
  cooked: number;
  author_handle: string | null;
  written_by_cook: boolean;
  technique_ids: string[];
  equipment_ids: string[];
  ingredient_tags: string[];
  step1: string | null;
  step_photos: string[][];
  step_count: number;
  ingredient_count: number;
  base_servings: number;
};

// No body: at 500 recipes it is megabytes to read and parse, so the view (0048) gives what the page shows of it.
const publishedColumns =
  "id,title,level,main,total_minutes,created_at,attachment_ids,photos,cooked,author_handle,written_by_cook,technique_ids,equipment_ids,ingredient_tags,step1,step_photos,step_count,ingredient_count,base_servings";
const newestFirst = "-created_at";
const published = { status: "eq.published" };

// The published recipes a filter matches, newest first as list_recipes sorts with sort=-created_at,
// read as anyone: at most limit of them, in pages of 100.
export async function listPublished(env: Env, filter: string | undefined, limit: number): Promise<PublishedRow[]> {
  const read = db(env);
  const taken = takeCodes(filter);
  const more = taken === undefined ? [] : await codeConditions(read, taken.codes);
  if (more === null) return [];
  const rows: PublishedRow[] = [];
  let next: string | undefined;
  do {
    const query = { filter, sort: newestFirst, limit: Math.min(100, limit - rows.length), next };
    const page = await readList<PublishedRow>(read, "recipes_current", query, recipes, { select: publishedColumns, ...published }, taken?.rest, more);
    rows.push(...page.items);
    next = page.next || undefined;
  } while (next !== undefined && rows.length < limit);
  return rows;
}

// How many published recipes a filter matches, counted by the database.
export async function countPublished(env: Env, filter: string | undefined): Promise<number> {
  const read = db(env);
  const taken = takeCodes(filter);
  const more = taken === undefined ? [] : await codeConditions(read, taken.codes);
  if (more === null) return 0;
  const params = listParams({ filter, limit: 1 }, recipes, { select: "id", ...published }, taken?.rest, more);
  params.set("limit", "0");
  const res = await read(`/recipes_current?${params}`, { headers: { prefer: "count=exact" } });
  await listRows(res);
  const total = Number(res.headers.get("content-range")?.split("/")[1]);
  if (!Number.isInteger(total)) {
    console.error("recipes: the database sent no count", res.headers.get("content-range"));
    throw unavailable();
  }
  return total;
}

export type RecipeChange = z.infer<typeof updateRecipeBody>;
type OwnRecipe = { id: string; title: string; status: string; written_by_cook: boolean; attachment_ids: string[] };

// The cook's own recipe that update_recipe may change. With photos, a live recipe's photos are its
// cook's when its words are; a taken-down one is not live.
export async function ownRecipe(write: Read, userId: string, idOrUuid: string, photos: boolean): Promise<OwnRecipe> {
  const id = await idOf(write, "recipes", idOrUuid);
  const notYours = new ApiError(404, "not-found", "No recipe of yours has that id.");
  if (!slug.test(id)) throw notYours;
  const [recipe] = await readRows<Omit<OwnRecipe, "id"> & { author_id: string | null }>(
    write,
    `/recipes?select=title,status,author_id,written_by_cook,attachment_ids&id=eq.${id}`,
  );
  if (recipe === undefined || recipe.author_id !== userId) throw notYours;
  if (recipe.status === "rejected") throw draftRejected();
  if (photos && recipe.status !== "draft" && recipe.status !== "published") throw notYours;
  if (photos && recipe.status !== "draft" && !recipe.written_by_cook) {
    throw new ApiError(409, "published-recipe", "A library recipe's photos are the owner's to change.");
  }
  return { id, title: recipe.title, status: recipe.status, written_by_cook: recipe.written_by_cook, attachment_ids: recipe.attachment_ids };
}

// update_recipe's change, which add_photo also writes through: its step photos come as added, which
// joins the list as it stands when the change is written, not as it was read.
export async function changeOwnRecipe(
  c: Context<ApiEnv>,
  idOrUuid: string,
  change: RecipeChange,
  wanted: string | undefined,
  added?: PhotosAdded,
): Promise<{ row: VersionRow; writtenByCook: boolean } | { asked: VariationCheck }> {
  const { attachment_ids, confirm, ...sent } = change;
  refuseLinkIds(sent);
  const codes = codesSent(sent);
  const patch = withoutCodes(sent);
  const write = db(c.env, c.get("cook").token);
  const listed = attachment_ids !== undefined || added !== undefined;
  const recipe = await ownRecipe(write, c.get("cook").userId, idOrUuid, listed);
  const { id } = recipe;
  const livePhotos = listed && recipe.status !== "draft";
  const [newest] = await readRows<VersionRow>(write, `/recipe_versions?select=${versionColumns}&recipe_id=eq.${id}&order=version.desc&limit=1`);
  if (newest === undefined) throw unavailable();
  if (wanted !== undefined && !ifMatches(wanted, await etagOf(newest))) throw draftChanged();
  if (attachment_ids !== undefined && livePhotos && Object.keys(sent).length === 0) {
    if (confirm === false) return { asked: { confirm_needed: false } };
    await setOwnPhotos(c, id, attachment_ids);
    return { row: newest, writtenByCook: true };
  }
  const ids = attachment_ids ?? (added && [...added.covers, ...recipe.attachment_ids, ...added.rest]);
  if (livePhotos && ids) await checkOwnPhotos(c.env, c.get("cook").userId, recipe.attachment_ids, ids);
  const body = merged(newest.body, patch);
  await checkRecipeDraft(write, body);
  const asked = askFirst(variationDiff(newest.body as unknown as Version, body as unknown as Version), confirm);
  if (asked !== undefined) return { asked };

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
  const [written] = (await res.json()) as VersionRow[];
  if (written === undefined) throw draftChanged();
  // Codes become links while the version is still a draft: a published version never changes.
  let row = await linkDraft(c.env, c.get("cook").userId, sent, codes, written, newest.body as Record<string, unknown>);
  // The author's change to their live recipe goes live at once; the body was checked above. With a
  // photo list, publish_own_change sets it in the same transaction, and publish_own_photos adds
  // add_photo's, so a refusal puts nothing live.
  if (recipe.status === "published" && row.status === "draft") {
    const own = { author: c.get("cook").userId, recipe_id: id, checked_body: row.body };
    const [rpc, args] = added
      ? ["publish_own_photos", { ...own, ...added }]
      : livePhotos
        ? ["publish_own_change", { ...own, ids: attachment_ids }]
        : ["publish_own_recipe", { ...own, slug: id }];
    const published = await privileged(c.env, `/rpc/${rpc}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(args),
    });
    if (!published.ok) throw (await attachmentRefusal(published)) ?? (await publishError(published));
    await forgetRecipePage(c.env, id);
    row = { ...row, status: "published" };
  }

  const title = body.title as string;
  const recipePatch = recipe.status === "draft" ? { ...(title !== recipe.title ? { title } : {}), ...(attachment_ids ? { attachment_ids } : {}) } : {};
  if (Object.keys(recipePatch).length > 0) {
    const named = await write(`/recipes?id=eq.${id}&status=eq.draft`, { method: "PATCH", body: JSON.stringify(recipePatch) });
    if (!named.ok) throw await draftError(named, "a recipe's title or photos");
  }
  if (recipe.status === "draft" && added) await addOwnPhotos(c, id, added);
  return { row, writtenByCook: row.status === "published" };
}

export function addRecipeRoutes(app: OpenAPIHono<ApiEnv>) {
  return app
    .openapi(listRecipes, async (c) => {
      const token = await readerToken(c);
      const read = db(c.env, token);
      const select = "id,uuid,title,version,level,main,total_minutes,created_at,updated_at,body,written_by_cook,attachment_ids,photos,cooked,author_handle";
      const query = c.req.valid("query");
      const taken = takeCodes(query.filter);
      const more = taken === undefined ? [] : await codeConditions(read, taken.codes);
      if (more === null) return c.json({ items: [], next: "" }, 200);
      const [page, fitOf] = await Promise.all([
        readList<SummaryRow>(read, "recipes_current", query, recipes, { select, status: "eq.published" }, taken?.rest, more),
        matcher(read, token !== undefined),
      ]);
      const api = photosReady(c.env) ? readHosts(c.env).api : null;
      const items = page.items.map(({ body, attachment_ids, author_handle, ...row }) => {
        const [cover] = photosOf({ attachment_ids }, body.steps.map((step) => step.attachment_ids ?? []), row.title, api);
        return {
          ...row,
          base_servings: body.base_servings,
          cover: cover ? { url: cover.url, alt: cover.alt } : null,
          by: author_handle,
          ...fitOf(body),
        };
      });
      return c.json({ items, next: page.next }, 200);
    })
    .openapi(getRecipe, async (c) => {
      const read = await reader(c);
      const { recipe, row } = await currentVersion(c.env, read, c.req.valid("param").id);
      const { id, uuid } = recipe;
      const { servings = row.body.base_servings, expand } = c.req.valid("query");
      const coded = await withCodes(read, { ingredients: scaledIngredients(row.body, servings) });
      const ingredients = coded.body.ingredients;
      const body = {
        ...row.body,
        ...(coded.credit && { credit: coded.credit }),
        id,
        uuid,
        status: recipe.status,
        ...(recipe.status === "taken_down" && { notice: "Taken down by sudo.food's owner." }),
        version: row.version,
        written_by_cook: recipe.written_by_cook,
        servings,
        ingredients,
        attachment_ids: recipe.attachment_ids,
        photos: photosOf(recipe, row.body.steps.map((step) => step.attachment_ids ?? []), row.body.title, photosReady(c.env) ? readHosts(c.env).api : null).map(({ url, alt, step }) => ({ url, alt, step })),
        based_on: await basedOn(c.env, recipe),
        votes: await votesOf(read, id),
      };
      c.header("etag", await etagOf(body));
      if (expand === undefined) return c.json(body, 200);
      return c.json({ ...body, attachments: await expandAttachments(c.env, byLink(c.env), recipe.attachment_ids) }, 200);
    })
    .openapi(createRecipe, async (c) => {
      const { attachment_ids = [], based_on, confirm, ...sent } = c.req.valid("json");
      refuseLinkIds(sent);
      const codes = codesSent(sent);
      const body = withoutCodes(sent);
      const write = db(c.env, c.get("cook").token);
      const parent = based_on === undefined ? undefined : await parentOf(c.env, based_on);
      const credit = parent?.credit;
      await checkRecipeDraft(write, body);
      const asked = parent === undefined ? (confirm === false ? { confirm_needed: false } : undefined) : askFirst(variationDiff(parent.body, body as unknown as Version), confirm, parent.body.title);
      if (asked !== undefined) return c.json(asked, 200);
      const res = await write("/rpc/create_recipe_draft", { method: "POST", body: JSON.stringify({ title: body.title, attachment_ids, body }) });
      if (!res.ok) throw await draftError(res, "a recipe draft");
      const id = (await res.json()) as string;
      // Only the Worker writes a credit (0030), on the author's own draft, as save_cook_as_recipe does.
      if (credit !== undefined) {
        const credited = await privileged(c.env, `/recipes?id=eq.${id}&author_id=eq.${c.get("cook").userId}&based_on_uuid=is.null`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(credit),
        });
        if (!credited.ok) throw unavailable();
      }
      const [row] = await readRows<VersionRow>(write, `/recipe_versions?select=${versionColumns}&recipe_id=eq.${id}&version=eq.1`);
      if (row === undefined) throw unavailable();
      return withVersionEtag(c, write, await linkDraft(c.env, c.get("cook").userId, sent, codes, row), 201, false);
    })
    .openapi(updateRecipe, async (c) => {
      const changed = await changeOwnRecipe(c, c.req.valid("param").id, c.req.valid("json"), c.req.valid("header")["if-match"]);
      if ("asked" in changed) return c.json(changed.asked, 200);
      return withVersionEtag(c, db(c.env, c.get("cook").token), changed.row, 200, changed.writtenByCook);
    })
    .openapi(publishRecipe, async (c) => {
      const { slug: sent, confirm } = c.req.valid("json");
      const cook = c.get("cook");
      const write = db(c.env, cook.token);
      const id = await idOf(write, "recipes", c.req.valid("param").id);
      const notYours = new ApiError(404, "not-found", "No draft of yours has that id.");
      if (!slug.test(id)) throw notYours;
      const [recipe] = await readRows<{ title: string; status: string; author_id: string | null }>(write, `/recipes?select=title,status,author_id&id=eq.${id}`);
      if (recipe === undefined || recipe.author_id !== cook.userId || recipe.status === "rejected") throw notYours;
      const [newest] = await readRows<VersionRow>(write, `/recipe_versions?select=${versionColumns}&recipe_id=eq.${id}&status=eq.draft&order=version.desc&limit=1`);
      if (newest === undefined) throw notYours;
      const isNew = id.startsWith("draft-");
      const named = sent === undefined || isNew ? sent : id;
      // The address rule the database holds (check_slug), so the question never names one it refuses.
      if (named !== undefined && (!slug.test(named) || named.length < 2 || named.length > 63 || named.startsWith("draft-"))) {
        throw new ApiError(422, "unprocessable", "A slug is 2 to 63 lowercase letters, digits and hyphens, and does not start with draft-.");
      }
      const origin = readConfig(c.env).publicOrigin;
      if (confirm !== true) {
        const at = named === undefined ? "" : ` at ${origin}/recipes/${named}`;
        return c.json({ confirm_needed: true as const, ...(named !== undefined && { slug: named }), message: `Publish "${recipe.title}"${at}? Anyone can read and cook it then.` }, 200);
      }
      // A version written straight to the database gets the same checks as one sent here.
      await checkRecipeDraft(write, newest.body);
      const publish = async () =>
        privileged(c.env, "/rpc/publish_own_recipe", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ author: cook.userId, recipe_id: id, slug: named ?? (isNew ? await freeSlug(c.env, recipe.title) : id), checked_body: newest.body }),
        });
      let res = await publish();
      // Another recipe may take the address while this one publishes: then another free one, once.
      if (!res.ok && named === undefined && (await addressTaken(res))) res = await publish();
      if (!res.ok) throw await publishError(res);
      const published = (await res.json()) as string;
      await forgetRecipePage(c.env, published);
      return c.json({ published: true, id: published, url: `${origin}/recipes/${published}` }, 200);
    })
    .openapi(listRecipeVersions, async (c) => {
      const read = await reader(c);
      const { id, written_by_cook } = await findRecipe(c.env, read, c.req.valid("param").id);
      const page = await readList<z.infer<typeof versionSchema>>(read, "recipe_versions", c.req.valid("query"), versions, {
        select: "recipe_id,version,status,title:body->>title,created_at",
        recipe_id: `eq.${id}`,
        status: "eq.published",
      });
      return c.json({ ...page, items: page.items.map((item) => ({ ...item, written_by_cook })) }, 200);
    })
    .openapi(getRecipeVersion, async (c) => {
      const { version } = c.req.valid("param");
      const { id, written_by_cook } = await findRecipe(c.env, await reader(c), c.req.valid("param").id);
      const [row] = await readRows<z.infer<typeof versionBodySchema>>(
        byLink(c.env),
        `/recipe_versions?select=recipe_id,version,status,created_at,body&recipe_id=eq.${id}&version=eq.${version}&status=in.(published,draft)`,
      );
      if (row === undefined) throw new ApiError(404, "not-found", `This recipe has no version ${version}.`);
      return withVersionEtag(c, byLink(c.env), row, 200, written_by_cook);
    });
}
