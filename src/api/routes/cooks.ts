import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type ApiEnv, readerCook } from "../../auth/verify.ts";
import { readConfig } from "../../config.ts";
import { changesOf } from "../../domain/changes.ts";
import { type Catalog, type Kitchen, stepNeeds } from "../../domain/fit.ts";
import { offCredit } from "../../domain/links.ts";
import { pantryMatches, type Replacement, replacementsFor, variationFromCook, withReplacements } from "../../domain/replace.ts";
import { type Cook, type Refusal, resolve } from "../../domain/resolve.ts";
import { check } from "../../domain/safety.ts";
import { closest } from "../../domain/text.ts";
import { forDisplay, servingsMessage } from "../../domain/scale.ts";
import type { Capability, Equipment, Ingredient, Technique, Version } from "../../domain/version.ts";
import { writeRefusal } from "../../limits.ts";
import { photoLink } from "../../photos/link.ts";
import { longWay, photoPlaces } from "../../photos/places.ts";
import { db } from "../../store/db.ts";
import { privileged } from "../../store/privileged.ts";
import { etagOf, ifMatches } from "../etag.ts";
import { ApiError, clip, errorResponse, problemSchema, rewriteAfterSave, serverErrorResponse, strictQuery, unavailable } from "../errors.ts";
import type { FieldList } from "../filter.ts";
import { listItems, listQuery, listSchema } from "../list.ts";
import { attachmentRefusal, attachmentSchema, expandAttachments, expandQuery } from "../attachment.ts";
import {
  byLink,
  codesOf,
  draftError,
  draftResponses,
  draftWrite,
  idOf,
  linkIdsFor,
  listResponses,
  missingDetail,
  notFound,
  offCode,
  type Read,
  readList,
  readRows,
  slug,
} from "./catalog.ts";
import { askFirst, checkRecipeDraft, freeSlug, publishError, swap, variationCheck, variationConfirm } from "./recipes.ts";
import { variationDiff } from "../variation-diff.ts";

const cooks: FieldList = {
  noun: "cooks",
  search: "search",
  fields: {
    id: { column: "id", type: "uuid" },
    recipe_id: { column: "recipe_id", type: "enum" },
    version: { column: "version", type: "integer" },
    handle: { column: "handle", type: "enum" },
    status: { column: "status", type: "enum" },
    servings: { column: "servings", type: "integer", sort: true },
    rating: { column: "rating", type: "integer", sort: true },
    created_at: { column: "created_at", type: "date", sort: true },
    updated_at: { column: "updated_at", type: "date", sort: true },
  },
};

// In memory: a bare word looks in each step's label and text.
const steps: FieldList = {
  noun: "steps",
  key: "n",
  search: "text",
  fields: {
    n: { column: "n", type: "integer", sort: true },
    label: { column: "label", type: "text" },
    text: { column: "text", type: "text" },
    technique: { column: "technique", type: "enum" },
    state: { column: "state", type: "enum" },
    part: { column: "part", type: "enum" },
    equipment_ids: { column: "equipment_ids", type: "array" },
    ingredient_ids: { column: "ingredient_ids", type: "array" },
    minutes: { column: "minutes", type: "integer", sort: true },
  },
};

const stepState = z.enum(["todo", "done"]).openapi({ description: "todo, or done once the cook finished the step." });

const stepSchema = z
  .looseObject({
    label: z.string(),
    text: z.string(),
    technique: z.string(),
    equipment_ids: z.array(z.string()).openapi({ description: "The equipment of this kitchen the step uses." }),
    ingredient_ids: z.array(z.string()),
    state: stepState,
    notes: z.array(z.string()).optional().openapi({ description: "What to know about this step in this kitchen." }),
    replacement_notes: z
      .array(z.string())
      .optional()
      .openapi({ description: "What the cook's changes mean for this step: what to use, add or leave out, and a target raised for a hotter food. Read them out." }),
    verify_fields: z
      .array(z.string())
      .optional()
      .openapi({ description: "In list_cook_steps: this step's fields that are estimates nobody has cooked and checked yet, such as target or minutes. Say so." }),
  })
  .openapi("CookStep");

const cookFields = {
  id: z.uuid(),
  handle: z.string().openapi({ description: "The cook's handle when the cook started." }),
  recipe_id: z.string(),
  version: z.int().openapi({ description: "The recipe version the cook started from. A later version never changes the cook." }),
  servings: z.int(),
  status: z.enum(["cooking", "done", "abandoned"]).openapi({ description: "A done cook is public; a cook in progress is its cook's alone." }),
  current_step: z.int().openapi({ description: "The step to cook next, from 1; one past the last once every step is done." }),
  rating: z.int().nullable(),
  notes: z.string().nullable(),
  attachment_ids: z.array(z.uuid()),
  recipe_written_by_cook: z.boolean().openapi({ description: "true when its recipe was written by a cook, not sudo.food: its steps and weights are that cook's words." }),
  vote: z
    .enum(["up", "down", "declined"])
    .nullable()
    .openapi({ description: "The cook's 👍 (up) or 👎 (down) on the recipe; declined when asked and refused, which never counts." }),
  vote_comment: z.string().nullable().openapi({ description: "What the cook said with the vote, public with the done cook." }),
  created_at: z.string(),
  updated_at: z.string(),
};

const cookSchema = z
  .object({
    ...cookFields,
    retry_of: z.uuid().nullable().optional().openapi({ description: "Only to the cook's own cook: the earlier cook this one redoes." }),
    credit: z.string().optional().openapi({ description: `When a replacement shows a code, "${offCredit}": show it wherever you show a code.` }),
    message: z.string().optional().openapi({ description: "What to ask the cook now, after a change to the ingredients. Only in the answer to that change." }),
    body: z
      .looseObject({
        title: z.string(),
        ingredients: z.array(z.looseObject({ id: z.string(), grams: z.number().optional() })),
        steps: z.array(stepSchema),
        swaps: z.array(swap),
        notes: z.array(z.string()).openapi({ description: "What the cook should read before starting." }),
        verify_fields: z.array(z.string()).openapi({
          description: "JSON pointers into body to the figures that are estimates nobody has cooked and checked yet, such as /ingredients/0/grams. Say they are not yet verified.",
        }),
      })
      .openapi({ description: "The recipe resolved for the kitchen: its own copy of the steps and the weights, and every swap with its reason." }),
  })
  .openapi("Cook");

const summarySchema = z.object({ ...cookFields, title: z.string() }).openapi("CookSummary");

type CookRow = z.infer<typeof cookSchema>;

const columns = "id,handle,recipe_id,version,servings,status,current_step,rating,notes,attachment_ids,recipe_written_by_cook,vote,vote_comment,created_at,updated_at,body";
const summaryColumns =
  "id,handle,recipe_id,version,title:body->>title,servings,status,current_step,rating,notes,attachment_ids,recipe_written_by_cook,vote,vote_comment,created_at,updated_at";
// The recipe's author beside a changed cook, read by the cook's own token: an author always reads their own recipe.
const authorEmbed = "author:recipe_versions(recipes(author_id))";

const cookId = z.uuid({ error: "A cook id is a UUID." }).openapi({ param: { name: "id", in: "path" }, description: "The cook's id, a UUID." });
const stepNumber = z.coerce
  .string()
  .regex(/^[1-9][0-9]{0,2}$/, { error: "A step is a whole number from 1, such as 2." })
  .transform(Number)
  .openapi({ param: { name: "n", in: "path" }, description: "The step's number, from 1.", example: 2 });
const ifMatch = z.object({
  "if-match": z.string().optional().openapi({ description: "The ETag the cook last read; 412 when the cook changed since." }),
});

const putBody = z.strictObject({
  recipe_id: z.string().regex(slug, "recipe_id is a recipe's id or uuid, such as carbonara.").openapi({ example: "salmon" }),
  servings: z
    .int({ error: servingsMessage })
    .min(1, { error: servingsMessage })
    .max(100, { error: servingsMessage })
    .optional()
    .openapi({ description: "Servings, 1 to 100. Defaults to the recipe's base servings.", example: 2 }),
  retry_of: z.uuid({ error: "retry_of is a cook id, a UUID." }).optional().openapi({ description: "One of your earlier cooks that this one redoes." }),
});

const ratingMessage = "rating is a whole number from 1 to 5.";
const voteMessage = "vote is up or down.";
const voteCommentMessage = "vote_comment is at most 500 characters.";

const patchBody = z.strictObject({
  status: z.enum(["done", "abandoned"]).optional().openapi({ description: "done makes the cook public; abandoned keeps it yours." }),
  rating: z
    .int({ error: ratingMessage })
    .min(1, { error: ratingMessage })
    .max(5, { error: ratingMessage })
    .nullable()
    .optional()
    .openapi({ description: "1 to 5." }),
  notes: z
    .string()
    .max(4000, "Notes are at most 4,000 characters.")
    .refine((notes) => !notes.includes("\u0000"), "Notes cannot hold a NUL character.")
    .refine((notes) => notes.isWellFormed(), "Notes cannot hold a broken character (a lone UTF-16 surrogate).")
    .nullable()
    .optional(),
  attachment_ids: z
    .array(z.uuid({ error: "attachment_ids holds attachment ids, UUIDs." }))
    .max(50, "A cook holds at most 50 files.")
    .optional()
    .openapi({ description: "The cook's files: ids of your confirmed uploads. The list replaces the one before." }),
  vote: z
    .enum(["up", "down"], { error: voteMessage })
    .optional()
    .openapi({ description: "Your 👍 (up) or 👎 (down) on the recipe, once the cook is done. Send it again to change it." }),
  vote_comment: z
    .string()
    .max(500, voteCommentMessage)
    .refine((comment) => !comment.includes("\u0000"), "vote_comment cannot hold a NUL character.")
    .refine((comment) => comment.isWellFormed(), "vote_comment cannot hold a broken character (a lone UTF-16 surrogate).")
    .nullable()
    .optional()
    .openapi({ description: "A comment with the vote, at most 500 characters. Public, with your handle." }),
});

const stepBody = z.strictObject({ state: stepState });

const etagHeader = { ETag: { description: "The cook's version; send it back as If-Match.", schema: { type: "string" as const } } };
const cookResponse = (description: string) => ({ description, headers: etagHeader, content: { "application/json": { schema: cookSchema } } });

const cookResponses = {
  401: errorResponse("No sign-in, or one that is not valid for sudo.food. The WWW-Authenticate header says where to sign in."),
  404: errorResponse("No cook of yours has that id."),
  500: serverErrorResponse,
  503: errorResponse("Sign-in is unavailable, or sudo.food is not answering. Try again in a few minutes."),
};
const conditional = {
  409: errorResponse("The cook is done or abandoned: its status and steps stay as they are."),
  412: errorResponse("The cook changed since the ETag in If-Match. Read it again and send the change again."),
  415: errorResponse("The body is not JSON."),
};
const cookWrite = { "x-access": "cook", "x-effect": "write" } as const;
const publicRead = { method: "get", "x-access": "public", "x-effect": "read" } as const;

export const putCook = createRoute({
  ...cookWrite,
  method: "put",
  path: "/cooks/{id}",
  operationId: "put_cook",
  summary: "Start a cook",
  description:
    "Starts a cook of a published recipe, resolved for the signed-in cook's kitchen and servings, under an id you choose (a new UUID). " +
    "Sending the same body again under the same id returns the same cook, so a retry is safe. " +
    "When the kitchen lacks what the recipe needs, the cook does not start: the answer names what is missing and up to two recipes that fit. " +
    "Without a saved kitchen the recipe is cooked as written. Needs a sudo.food sign-in.",
  request: {
    params: z.object({ id: cookId }),
    body: { required: true, content: { "application/json": { schema: putBody } } },
  },
  responses: {
    200: cookResponse("This cook was already started with this body."),
    201: cookResponse("The cook, started."),
    400: errorResponse("The body is not a cook to start, or retry_of names none of your cooks."),
    404: errorResponse("No published recipe has that id. The detail names the closest ids."),
    409: errorResponse("The id is in use by another cook, or you have no handle yet."),
    415: conditional[415],
    422: errorResponse("Your kitchen cannot cook this recipe: missing says what it lacks, alternatives what fits."),
    429: errorResponse("You started too many cooks in the last hour. The detail says when to try again."),
    401: cookResponses[401],
    500: cookResponses[500],
    503: cookResponses[503],
  },
});

export const listCooks = createRoute({
  ...publicRead,
  path: "/cooks",
  operationId: "list_cooks",
  summary: "List cooks",
  description:
    "Lists the done cooks of everyone and, signed in, your own cooks too. Filter with Lucene, for example recipe_id:carbonara AND rating:[4 TO 5].",
  request: { query: strictQuery(listQuery(cooks).shape) },
  responses: { 200: { description: "A page of cooks.", content: { "application/json": { schema: listSchema(summarySchema) } } }, ...listResponses },
});

export const getCook = createRoute({
  ...publicRead,
  path: "/cooks/{id}",
  operationId: "get_cook",
  summary: "Get a cook",
  description:
    "Returns a cook: a done one to anyone, one in progress to its cook alone. With Accept: text/markdown it is exported as Markdown. " +
    "expand=attachments adds its photos with their download addresses.",
  request: { params: z.object({ id: cookId }), query: strictQuery(expandQuery) },
  responses: {
    200: {
      description: "The cook.",
      headers: etagHeader,
      content: {
        "application/json": { schema: cookSchema.extend({ attachments: z.array(attachmentSchema).optional() }) },
        "text/markdown": { schema: z.string() },
      },
    },
    400: listResponses[400],
    401: listResponses[401],
    404: errorResponse("No cook you can read has that id."),
    429: listResponses[429],
    500: listResponses[500],
    503: listResponses[503],
  },
});

export const updateCook = createRoute({
  ...cookWrite,
  method: "patch",
  path: "/cooks/{id}",
  operationId: "update_cook",
  summary: "Change a cook",
  description:
    "Changes the fields it is sent (a JSON Merge Patch): status done (the cook becomes public) or abandoned, a rating of 1 to 5, notes, " +
    "attachment_ids (your confirmed uploads), and on a done cook of someone else's recipe a vote, up or down, with a vote_comment. " +
    `${photoPlaces.cook} ${photoPlaces.observation} ` +
    "With If-Match, it changes only the cook of that ETag. Needs a sudo.food sign-in.",
  request: {
    params: z.object({ id: cookId }),
    headers: ifMatch,
    body: { required: true, content: { "application/merge-patch+json": { schema: patchBody }, "application/json": { schema: patchBody } } },
  },
  responses: {
    200: {
      description: "The changed cook.",
      headers: etagHeader,
      content: {
        "application/json": {
          schema: cookSchema.extend({
            can_vote: z.boolean().openapi({ description: "true when the cook is done, has no vote yet, and its recipe is someone else's: ask the cook for one." }),
          }),
        },
      },
    },
    400: errorResponse("The body is not a cook patch, or a vote_comment comes with no vote."),
    422: errorResponse("A vote on your own recipe."),
    ...conditional,
    ...cookResponses,
  },
});

export const deleteCook = createRoute({
  method: "delete",
  "x-access": "cook",
  "x-effect": "destroy",
  path: "/cooks/{id}",
  operationId: "delete_cook",
  summary: "Delete a cook",
  description: "Deletes one of your cooks, done or not, with its observations. Needs a sudo.food sign-in.",
  request: { params: z.object({ id: cookId }) },
  responses: { 204: { description: "Deleted." }, 400: errorResponse("The id is not a UUID."), ...cookResponses },
});

export const listCookSteps = createRoute({
  ...publicRead,
  path: "/cooks/{id}/steps",
  operationId: "list_cook_steps",
  summary: "List a cook's steps",
  description: "Lists a cook's steps as resolved for its kitchen, each with its number n and state. Filter with Lucene, for example state:todo.",
  request: { params: z.object({ id: cookId }), query: strictQuery(listQuery(steps).shape) },
  responses: {
    200: {
      description: "A page of steps.",
      content: { "application/json": { schema: listSchema(stepSchema.extend({ n: z.int(), recipe_written_by_cook: cookFields.recipe_written_by_cook })) } },
    },
    ...listResponses,
    404: errorResponse("No cook you can read has that id."),
  },
});

export const updateCookStep = createRoute({
  ...cookWrite,
  method: "patch",
  path: "/cooks/{id}/steps/{n}",
  operationId: "update_cook_step",
  summary: "Mark a step",
  description:
    "Marks a step of your cook done (the cook moves on to the next step) or todo again (the cook goes back to it). " +
    "Returns the cook. With If-Match, it changes only the cook of that ETag. Needs a sudo.food sign-in.",
  request: {
    params: z.object({ id: cookId, n: stepNumber }),
    headers: ifMatch,
    body: { required: true, content: { "application/merge-patch+json": { schema: stepBody }, "application/json": { schema: stepBody } } },
  },
  responses: {
    200: cookResponse("The cook, with the step marked."),
    400: errorResponse("The body is not a step state."),
    ...conditional,
    ...cookResponses,
    404: errorResponse("No cook of yours has that id, or it has no such step."),
  },
});

export const getPhotoLink = createRoute({
  method: "get",
  "x-access": "cook",
  "x-effect": "read",
  path: "/cooks/{id}/photo-link",
  operationId: "get_photo_link",
  summary: "Get a cook's photo link",
  description:
    "Returns a private web page address where the cook adds one photo of this cook from their phone or computer. " +
    "It works for 24 hours or one photo, whichever comes first, even after the cook signs out. " +
    "Give it to the cook when you cannot send the file's bytes yourself (prepare_attachment_upload). " +
    `${longWay} Needs a sudo.food sign-in.`,
  request: { params: z.object({ id: cookId }) },
  responses: {
    200: {
      description: "The link.",
      content: { "application/json": { schema: z.object({ url: z.string(), expires_at: z.string() }).openapi("PhotoLink") } },
    },
    400: errorResponse("The id is not a UUID."),
    ...cookResponses,
  },
});

const reportBody = z.strictObject({
  reason: z
    .string()
    .min(1, "Say what is wrong with the cook, in 1 to 1,000 characters.")
    .max(1000, "Say what is wrong with the cook, in 1 to 1,000 characters.")
    .refine((reason) => !reason.includes("\u0000"), "The reason cannot hold a NUL character.")
    .refine((reason) => reason.isWellFormed(), "The reason cannot hold a broken character (a lone UTF-16 surrogate).")
    .openapi({ description: "What is wrong with the cook, for the owner.", example: "It tells you to serve the chicken pink." }),
});

export const reportCook = createRoute({
  ...cookWrite,
  method: "post",
  path: "/cooks/{id}/reports",
  operationId: "report_cook",
  summary: "Report a cook",
  description:
    "Reports a done, public cook to sudo.food's owner, who may hide or delete it. Once per cook for each account. " +
    "Someone without an assistant reports it on the web at /report/{id} on sudo.food. Needs a sudo.food sign-in.",
  request: { params: z.object({ id: cookId }), body: { required: true, content: { "application/json": { schema: reportBody } } } },
  responses: {
    201: { description: "The report, sent.", content: { "application/json": { schema: reportBody.extend({ cook_id: z.uuid() }).openapi("Report") } } },
    400: errorResponse("The id is not a UUID, or the reason is empty or too long."),
    409: errorResponse("You reported this cook already."),
    415: conditional[415],
    429: errorResponse("You sent 10 reports today. Try again tomorrow."),
    ...cookResponses,
    404: errorResponse("No done, public cook has that id."),
  },
});

// Where the cook shops: checked here, then never read, stored or logged.
const nearMessage = "near is a latitude and a longitude in degrees, such as 48.86,2.35.";
const near = z
  .string({ error: nearMessage })
  .refine((value) => {
    const degrees = /^(-?\d{1,2}(?:\.\d{1,8})?),(-?\d{1,3}(?:\.\d{1,8})?)$/.exec(value);
    return degrees !== null && Math.abs(Number(degrees[1])) <= 90 && Math.abs(Number(degrees[2])) <= 180;
  }, nearMessage)
  .optional()
  .openapi({ description: "Where to shop near: a latitude and a longitude in degrees. Checked, then never stored or logged.", example: "48.86,2.35" });

const missingIngredient = z
  .object({
    ingredient_id: z.string().openapi({ description: "The ingredient's id in the cook." }),
    name: z.string(),
    grams: z.number().optional().openapi({ description: "The grams to buy; absent for an ingredient the recipe does not weigh." }),
  })
  .openapi("MissingIngredient");

const shoppingListSchema = z
  .object({
    cook_id: z.uuid(),
    shops: z
      .array(
        z.object({
          stop: z.int().openapi({ description: "The shop's place on the route, from 1." }),
          name: z.string(),
          address: z.string(),
          items: z.array(
            z.object({
              ingredient_id: z.string().openapi({ description: "The ingredient's id in the cook." }),
              name: z.string().openapi({ description: "The product, as the shop names it." }),
              grams: z.number(),
              grade: z.string().openapi({ description: "The product's grade on its ingredient's scale (GET /ingredients)." }),
              price: z.number().openapi({ description: "The price of these grams." }),
              currency: z.string().openapi({ description: "The price's currency, ISO 4217, such as EUR." }),
            }),
          ),
        }),
      )
      .openapi({ description: "The shops near you that sell what you lack, in route order, with what to buy at each." }),
  })
  .openapi("ShoppingList");

export const getShoppingList = createRoute({
  ...publicRead,
  path: "/cooks/{id}/shopping-list",
  operationId: "get_shopping_list",
  summary: "Get a cook's shopping list",
  description:
    "Not built yet: answers 501 with the cook's ingredients that your pantry lacks, in grams (every ingredient without a sign-in): " +
    "in the problem's missing field on the REST API, in untrusted_text.missing in a tool's answer. " +
    "Once built, it answers what you lack split by the shops near you, in route order, with the price and grade of each item. " +
    "A done cook's list is anyone's; a cook in progress is its cook's alone. near is checked, then never stored or logged.",
  request: { params: z.object({ id: cookId }), query: strictQuery({ near }) },
  responses: {
    200: { description: "Not answered yet: the shops near you, in route order.", content: { "application/json": { schema: shoppingListSchema } } },
    400: errorResponse("The id is not a UUID, or near is not a latitude and a longitude."),
    401: listResponses[401],
    404: errorResponse("No cook you can read has that id."),
    429: listResponses[429],
    500: listResponses[500],
    501: {
      description: "Shopping lists are not built yet. missing lists what your pantry lacks, in grams.",
      content: { "application/problem+json": { schema: problemSchema.extend({ missing: z.array(missingIngredient) }).openapi("ShoppingListNotReady") } },
    },
    503: listResponses[503],
  },
});

const lineId = z.string().regex(slug, "line is an ingredient id of the cook, such as pancetta.").openapi({ param: { name: "line", in: "path" }, example: "pancetta" });
const offerSchema = z
  .object({
    n: z.int().openapi({ description: "Its place in the offers, from 1: the recipe's swaps come first." }),
    from: z.enum(["swap", "pantry", "own"]).openapi({ description: "One of the recipe's swaps, a kind from your pantry, or the cook's own words." }),
    id: z.string(),
    name: z.string(),
    tags: z.array(z.string()),
    grams: z.number().openapi({ description: "Grams for this cook's servings." }),
    grade: z.string().optional(),
    recipe_written_by_cook: cookFields.recipe_written_by_cook,
  })
  .openapi("ReplacementOffer");

const offers: FieldList = {
  noun: "replacements",
  key: "n",
  fields: {
    n: { column: "n", type: "integer", sort: true },
    id: { column: "id", type: "enum" },
    from: { column: "from", type: "enum" },
    tags: { column: "tags", type: "array" },
  },
};

export const listReplacements = createRoute({
  method: "get",
  "x-access": "cook",
  "x-effect": "read",
  path: "/cooks/{id}/ingredients/{line}/replacements",
  operationId: "list_replacements",
  summary: "List what can replace an ingredient",
  description:
    "Lists what can stand in for one ingredient of your cook: the recipe's own swaps first, then the kinds in your pantry that the ingredient shares. " +
    "With none that suits the cook, ask them what they will use, and send it to replace_ingredient as name and tags. Needs a sudo.food sign-in.",
  request: { params: z.object({ id: cookId, line: lineId }), query: strictQuery(listQuery(offers).shape) },
  responses: {
    200: { description: "The offers, swaps first.", content: { "application/json": { schema: listSchema(offerSchema) } } },
    400: listResponses[400],
    ...cookResponses,
    404: errorResponse("No cook of yours has that id, or it has no such ingredient."),
  },
});

const ownName = z.string().min(1).max(200, "A name is at most 200 characters.").regex(/^[^<>]*$/, "A name holds no < or >.");
const ownTags = z.array(z.string().min(1).max(200)).max(20).optional();

const replaceBody = z
  .strictObject({
    swap_id: z.string().regex(slug).optional().openapi({ description: "One of the recipe's swaps for this ingredient (list_replacements)." }),
    ingredient_id: z.string().regex(slug).optional().openapi({ description: "An ingredient kind (list_ingredients), in your pantry or not." }),
    name: ownName.optional().openapi({ description: "The cook's own replacement, in their words, such as chicken thigh." }),
    tags: ownTags.openapi({ description: "With name: what it is, such as chicken, so sudo.food finds its safe temperature." }),
    codes: z.array(offCode).max(10).optional().openapi({ description: "With name: its Open Food Facts codes, such as a barcode." }),
    grams: z.number().positive().max(100_000).optional().openapi({ description: "Grams for this cook's servings; else the ingredient's own. Alone, it changes only the amount." }),
    left_out: z.literal(true, "left_out is true, or left out of the body.").optional().openapi({ description: "true, alone: the cook leaves the ingredient out." }),
  })
  .refine((body) => body.left_out === undefined || Object.values(body).filter((one) => one !== undefined).length === 1, "left_out goes alone.")
  .refine((body) => {
    const named = [body.swap_id, body.ingredient_id, body.name].filter((one) => one !== undefined).length;
    return named === 1 || (named === 0 && (body.left_out ?? body.grams) !== undefined && (body.tags ?? body.codes) === undefined);
  }, "Name one of swap_id, ingredient_id or name.")
  .refine((body) => body.swap_id === undefined || (body.tags ?? body.codes ?? body.grams) === undefined, "A swap brings its own tags, codes and grams.");

export const replaceIngredient = createRoute({
  ...cookWrite,
  method: "put",
  path: "/cooks/{id}/ingredients/{line}/replacement",
  operationId: "replace_ingredient",
  summary: "Replace, re-weigh or leave out an ingredient",
  description:
    "Records what stands in for one ingredient of your cook while it cooks: a swap_id, an ingredient_id, or the cook's own name with tags. " +
    "grams alone changes only the amount, and left_out: true leaves the ingredient out, but not the recipe's main one. " +
    "Each step of that ingredient then says what to use, and a step that heats it takes the safe target of a hotter food. " +
    "Read the steps' replacement_notes to the cook. Returns the cook. Needs a sudo.food sign-in.",
  request: {
    params: z.object({ id: cookId, line: lineId }),
    headers: ifMatch,
    body: { required: true, content: { "application/json": { schema: replaceBody } } },
  },
  responses: {
    200: cookResponse("The cook, with the change."),
    400: errorResponse("The body names no change, or more than one."),
    ...conditional,
    409: errorResponse("The cook is done or abandoned: a replacement is chosen while it cooks. Or the cook added this ingredient: take it out, then add it again."),
    422: errorResponse("It is the recipe's main ingredient, which cannot be left out."),
    ...cookResponses,
    404: errorResponse("No cook of yours has that id, or it has no such ingredient, swap or kind."),
  },
});

export const clearReplacement = createRoute({
  ...cookWrite,
  method: "delete",
  path: "/cooks/{id}/ingredients/{line}/replacement",
  operationId: "clear_replacement",
  summary: "Clear a replacement",
  description: "Puts one ingredient of your cook back as the recipe has it, and its steps with it; one the cook added is taken out. Returns the cook. Needs a sudo.food sign-in.",
  request: { params: z.object({ id: cookId, line: lineId }), headers: ifMatch },
  responses: {
    200: cookResponse("The cook, as the recipe has that ingredient."),
    ...conditional,
    409: errorResponse("The cook is done or abandoned: a replacement is chosen while it cooks."),
    ...cookResponses,
    404: errorResponse("No cook of yours has that id, or it has no such ingredient."),
  },
});

const wholeStep = "step is a whole number from 1, such as 2.";

export const addIngredient = createRoute({
  ...cookWrite,
  method: "post",
  path: "/cooks/{id}/ingredients",
  operationId: "add_ingredient",
  summary: "Add an ingredient",
  description:
    "Adds an ingredient of the cook's own to your cook while it cooks, to the step it goes in. That step then says to add it, and takes its safe target when it heats it. " +
    "The same name sent again changes the one added: its grams, its tags or its step. clear_replacement takes it out. " +
    "Read the step's replacement_notes and the message to the cook. Returns the cook. Needs a sudo.food sign-in.",
  request: {
    params: z.object({ id: cookId }),
    headers: ifMatch,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.strictObject({
            name: ownName.openapi({ description: "What the cook adds, in their words, such as honey." }),
            tags: ownTags.openapi({ description: "What it is, such as chicken, so sudo.food finds its safe temperature. Send them for meat, fish, egg or dairy." }),
            grams: z
              .number("Send the grams for this cook's servings.")
              .positive()
              .max(100_000)
              .openapi({ description: "Grams for this cook's servings." }),
            step: z.int({ error: wholeStep }).min(1, wholeStep).optional().openapi({ description: "The step it goes in, from 1. Without it, the answer asks for it." }),
          }),
        },
      },
    },
  },
  responses: {
    200: cookResponse("The cook, with the ingredient it had added changed."),
    201: cookResponse("The cook, with the ingredient added."),
    400: errorResponse("The body has no name or no grams, or the recipe has no such step."),
    ...conditional,
    409: errorResponse("The cook is done or abandoned: an ingredient is added while it cooks."),
    422: errorResponse("The cook holds 100 ingredients already, or the step 50."),
    ...cookResponses,
  },
});

const variationAnswer = z
  .object({
    id: z.string().openapi({ description: "The variation's id, its address." }),
    url: z.string().openapi({ description: "The variation's page: give it to the cook." }),
    title: z.string(),
    note: z.string().optional().openapi({ description: "The cook's note, in their words." }),
    based_on: z.object({ id: z.string(), title: z.string() }).openapi({ description: "The recipe the cook cooked." }),
    kept: z.array(z.string()).openapi({ description: "Where the recipe's core temperature stayed, as the cook's was below the safe one." }),
    photo_note: z.string().optional().openapi({ description: "How many of the cook's photos the variation kept, when it could not take them all." }),
    rewrite: z
      .string()
      .optional()
      .openapi({ description: "The steps that still name an ingredient the variation no longer has, and that update_recipe rewrites them." }),
  })
  .openapi("Variation");

const recipeHolds = 50;
const stepHolds = 10;

// The cook's photos for its variation: each observation's onto its step (1-based), in the order recorded,
// and the cook's own onto the recipe, the first the cover. Publishing adds the step photos after the
// recipe's own, so with none of its own the first step photo is the cover. Own photos first, then the
// steps in order, within the 50 a recipe holds and the 10 a step holds.
function photosFromCook(
  body: Version,
  own: string[],
  observations: { step: number; attachment_ids: string[] }[],
): { body: Version; attachment_ids: string[]; note?: string } {
  const kept = new Set<string>();
  const offered = new Set<string>();
  let recipeFull = false;
  let stepFull = false;
  const keep = (id: string) => {
    offered.add(id);
    if (kept.has(id)) return true;
    if (kept.size >= recipeHolds) {
      recipeFull = true;
      return false;
    }
    kept.add(id);
    return true;
  };
  const attachment_ids = [...new Set(own)].filter(keep);
  const steps = body.steps.map(() => [] as string[]);
  for (const { step, attachment_ids: ids } of [...observations].sort((a, b) => a.step - b.step)) {
    const held = steps[step - 1];
    if (held === undefined) continue;
    for (const id of ids) {
      if (held.includes(id)) continue;
      if (held.length < stepHolds) {
        if (keep(id)) held.push(id);
      } else if (!kept.has(id)) {
        offered.add(id);
        stepFull = true;
      }
    }
  }
  const withPhotos = {
    ...body,
    steps: body.steps.map(({ attachment_ids: _, ...step }, n) => (steps[n]!.length > 0 ? { ...step, attachment_ids: steps[n]! } : step)),
  };
  if (kept.size === offered.size) return { body: withPhotos, attachment_ids };
  const why = [...(stepFull ? [`a step holds ${stepHolds}`] : []), ...(recipeFull ? [`a recipe holds ${recipeHolds}`] : [])].join(" and ");
  return { body: withPhotos, attachment_ids, note: `Kept ${kept.size} of ${offered.size} photos: ${why}.` };
}

export const saveCookAsRecipe = createRoute({
  ...draftWrite,
  method: "post",
  path: "/cooks/{id}/recipe",
  operationId: "save_cook_as_recipe",
  summary: "Save a cook as your variation",
  description:
    "Saves your done cook as your own variation of its recipe, live at once for everyone at its own address, credited to your handle: " +
    "each replaced ingredient as its replacement, each time, temperature or number you recorded with put_observation, and your note. " +
    "Your photos come along: each one on an observation onto its step, and your cook's own onto the recipe, the first the cover; a recipe holds 50, and photo_note says when some stayed behind. " +
    `${photoPlaces.cover} ${photoPlaces.step} ${photoPlaces.gallery} ` +
    "A core temperature below the safe one is never published: the answer's kept says where the recipe's stayed. " +
    "It checks first what changed from the version cooked: confirm: false writes nothing and answers the changes, to ask the cook; " +
    "without confirm it saves, unless a step still names an ingredient the variation no longer has. " +
    "Saving the same cook again answers the same variation; with a new title or note it answers 409: change those with update_recipe. Uses one of your daily drafts. Give the cook the url. Needs a sudo.food sign-in.",
  request: {
    params: z.object({ id: cookId }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.strictObject({
            title: z.string().min(1).max(200).regex(/^[^<>]*$/, "A title holds no < or >.").optional(),
            note: z.string().min(1).max(4000).optional(),
            confirm: variationConfirm,
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "The variation this cook already became; or, with nothing written, what changed, to ask the cook.",
      content: { "application/json": { schema: z.union([variationAnswer, variationCheck]) } },
    },
    201: { description: "The variation, live.", content: { "application/json": { schema: variationAnswer } } },
    400: errorResponse("The title is not plain text of up to 200 characters, or the note is not 1 to 4000 characters."),
    404: errorResponse("No cook of yours has that id."),
    409: errorResponse(
      "The cook is not done or is hidden, its recipe was taken down, the address was taken while saving, or it is already a variation and the title or note sent is new.",
    ),
    ...draftResponses,
  },
});

export const cookRoutes = [
  putCook,
  listCooks,
  getCook,
  updateCook,
  deleteCook,
  listCookSteps,
  updateCookStep,
  listReplacements,
  replaceIngredient,
  clearReplacement,
  addIngredient,
  saveCookAsRecipe,
  getPhotoLink,
  reportCook,
  getShoppingList,
];

export const cookFull = "This cook holds 50 photos already.";
export const noCook = (id: string) => new ApiError(404, "not-found", `No cook '${id}'.`);
const idInUse = () => new ApiError(409, "id-in-use", "Another cook has this id. Start this cook under a new UUID.");
const notCooking = () => new ApiError(409, "cook-not-cooking", "A cook that is no longer cooking keeps its status and steps.");
const changed = () => new ApiError(412, "precondition-failed", "Your cook changed since you read it. Read it again and send the change again.");

export async function dbError(res: Response, where: string): Promise<ApiError> {
  const refused = (await writeRefusal(res)) ?? (await attachmentRefusal(res));
  if (refused) return refused;
  const { code, message } = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
  if (code === "PT409" && message?.startsWith("Choose a handle")) return new ApiError(409, "handle-required", message);
  if (code === "PT409" && message) return new ApiError(409, "cook-not-cooking", message);
  if (code === "PT422" && message) return new ApiError(422, "own-recipe", message);
  if (code === "23514" && message?.includes("cooks_vote_comment_check")) {
    return new ApiError(400, "bad-request", "A comment comes with a vote, up or down.");
  }
  if (code === "23514" && message?.includes("attachment_ids")) return new ApiError(422, "attachment-limit", cookFull);
  if (code === "23505") return idInUse();
  console.error(`cooks: the database answered ${where}`, res.status, code, message);
  return unavailable();
}

async function written(res: Response, where: string): Promise<Omit<CookRow, "retry_of">[]> {
  if (!res.ok) throw await dbError(res, where);
  return (await res.json()) as Omit<CookRow, "retry_of">[];
}

// A decline is stored by the server alone, since a client's vote is up or down: on the caller's done cook
// with no vote yet, so it never replaces a vote.
export async function declineVote(env: Env, token: string, id: string): Promise<void> {
  const res = await db(env, token)(`/cooks?id=eq.${id}&status=eq.done&vote=is.null`, {
    method: "PATCH",
    body: JSON.stringify({ vote: "declined" }),
  });
  if (!res.ok) throw await dbError(res, "a decline");
}

// The caller's own cook with retry_of, which no API role reads: through the service key, filtered to
// the caller. user_id is never selected.
export async function ownCook(env: Env, id: string, userId: string): Promise<CookRow | undefined> {
  const res = await privileged(env, `/cooks?select=${columns},retry_of&id=eq.${id}&user_id=eq.${userId}`);
  if (!res.ok) {
    console.error("cooks: the database answered an owner read", res.status, await res.text());
    throw unavailable();
  }
  return ((await res.json()) as CookRow[])[0];
}

// A cook as the caller may see it: retry_of only for its own cook.
async function readCook(c: Context<ApiEnv>, id: string): Promise<{ read: Read; cook: CookRow; own: boolean; signedIn: boolean }> {
  const caller = await readerCook(c);
  const read = db(c.env, caller?.token);
  const [row] = await readRows<CookRow>(read, `/cooks?select=${columns}&id=eq.${id}`);
  if (row === undefined) throw noCook(id);
  const own = caller === undefined ? undefined : await ownCook(c.env, id, caller.userId);
  return { read, cook: own ?? row, own: own !== undefined, signedIn: caller !== undefined };
}

// The cook's ingredients that the pantry lacks. A pantry entry holds an ingredient that names its kind
// in its tags; with grams, it holds that many, shared by the ingredients of its kind in recipe order.
function lacking(cook: CookRow, pantry: Kitchen["pantry"]): z.infer<typeof missingIngredient>[] {
  const left = new Map(pantry.map((entry) => [entry.ingredient_id, entry.grams]));
  return (cook.body.ingredients as Version["ingredients"]).flatMap(({ id, name, tags, grams }) => {
    const kind = tags.find((tag) => left.has(tag));
    if (kind === undefined) return [{ ingredient_id: id, name, ...(grams !== undefined && { grams: forDisplay(grams) }) }];
    const had = left.get(kind);
    if (had === undefined || grams === undefined) return [];
    left.set(kind, Math.max(0, had - grams));
    return grams > had ? [{ ingredient_id: id, name, grams: forDisplay(grams - had) }] : [];
  });
}

// An anonymous read of a cook is kept at the edge for a minute (src/api/app.ts): a deleted or hidden
// one leaves at once. apiUrl is any address on the API's host.
// A taken-down recipe's text stays down: no variation is built from a cook of it.
const parentTakenDown = () => new ApiError(409, "recipe-taken-down", "Its recipe was taken down, so nothing can be built on this cook.");

// A variation goes live with exactly the version 1 body the Worker checks here: a write to the draft
// after the check makes publish_own_recipe refuse it (0043). Another recipe may take the address while it
// publishes: then the next free one, once. Undefined when the draft is no longer one, as another save of
// the same cook published it first.
async function publishVariation(env: Env, read: Read, author: string, draftId: string): Promise<{ id: string; body: Version } | undefined> {
  const [row] = await readRows<{ body: Version }>(byLink(env), `/recipe_versions?select=body&recipe_id=eq.${draftId}&version=eq.1`);
  if (row === undefined) return undefined;
  await checkRecipeDraft(read, row.body);
  const publish = async () =>
    privileged(env, "/rpc/publish_own_recipe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ author, recipe_id: draftId, slug: await freeSlug(env, row.body.title), checked_body: row.body }),
    });
  let res = await publish();
  if (!res.ok && (await addressTaken(res))) res = await publish();
  if (!res.ok && (await databaseCode(res)) === "PT404") return undefined;
  if (!res.ok) throw await publishError(res);
  return { id: (await res.json()) as string, body: row.body };
}

const databaseCode = async (res: Response) => ((await res.clone().json().catch(() => ({}))) as { code?: string }).code;

async function addressTaken(res: Response): Promise<boolean> {
  const { code, message } = (await res.clone().json().catch(() => ({}))) as { code?: string; message?: string };
  return code === "PT409" && message === "That address is taken. Pick another.";
}

export async function forgetAtEdge(apiUrl: string, id: string) {
  const paths = [`/cooks/${id}`, `/cooks/${id}/steps`, `/cooks/${id}/observations`];
  await Promise.all(paths.map((path) => caches.default.delete(new Request(new URL(path, apiUrl)))));
}

async function withEtag(c: Context<ApiEnv>, cook: CookRow) {
  c.header("etag", await etagOf(cook));
  return c.json(await withCodes(db(c.env), cook), 200);
}

type WithAuthor = Omit<CookRow, "retry_of"> & { author?: { recipes: { author_id: string | null } | null } | null };

// Whether to ask the cook for a vote: done, none yet, and a recipe the cook can read that is someone
// else's. A recipe whose author's account is gone reads with author_id null.
function voteAsked({ author, ...cook }: WithAuthor, userId: string) {
  const recipe = author?.recipes;
  return { cook, can_vote: cook.status === "done" && cook.vote === null && recipe != null && recipe.author_id !== userId };
}

type CookLine = Cook["ingredients"][number];

// The cook as answered: a replacement's link ids as their codes, and the credit when any code shows.
async function withCodes(read: Read, cook: CookRow): Promise<CookRow> {
  const lines = cook.body.ingredients as CookLine[];
  const ids = lines.flatMap((line) => line.replacement?.link_ids ?? []);
  if (ids.length === 0) return cook;
  const codeOf = await codesOf(read, ids);
  const ingredients = lines.map((line) => {
    if (line.replacement?.link_ids === undefined) return line;
    const { link_ids, ...replacement } = line.replacement;
    return { ...line, replacement: { ...replacement, codes: link_ids.map(codeOf) } };
  });
  return { ...cook, body: { ...cook.body, ingredients }, credit: offCredit } as CookRow;
}

// A cook-written recipe's line ids are its author's words, and an added line's the cook's, so no message
// names one; sudo.food's own are listed.
function noLine(cook: CookRow, lineId: string) {
  const lines = cook.body.ingredients as CookLine[];
  const detail = cook.recipe_written_by_cook || lines.some((one) => one.added !== undefined)
    ? `The cook has no line with that id. It has ${lines.length} lines; get_cook lists them.`
    : `The cook has no line '${clip(lineId)}'. Its lines: ${lines.map((one) => one.id).join(", ")}.`;
  return new ApiError(404, "not-found", detail);
}

function noSwap(cook: CookRow, line: CookLine, n: number, swapId: string) {
  const swaps = (line.swaps ?? []).map((one) => one.id);
  if (cook.recipe_written_by_cook) {
    return new ApiError(404, "not-found", swaps.length === 0 ? `Line ${n} has no swaps.` : `Line ${n} has no swap with that id. list_replacements lists its ${swaps.length}.`);
  }
  return new ApiError(404, "not-found", swaps.length === 0 ? `The line '${line.id}' has no swaps.` : `The line '${line.id}' has no swap '${clip(swapId)}'. Its swaps: ${swaps.join(", ")}.`);
}

const notReplacing = () => new ApiError(409, "cook-not-cooking", "A replacement is chosen while the cook is cooking.");

const differs = "This cook now differs from the recipe. When it is finished, it becomes the cook's own variation. Ask the cook now if they want that.";
const whichStep = "The ingredient you added is in no step yet. Which step does it go in?";

const cookHolds = 100;
const cookStepHolds = 50;

const changesIn = (cook: CookRow) => changesOf(cook.body as unknown as Cook);

// A line's id for the cook's own name: Latin letters and digits, or "own" when it has none.
const ownId = (name: string) => name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replaceAll(/^-|-$/g, "") || "own";

// An added line's id, never one the cook has, within the 63 characters of an id.
function addedId(lines: CookLine[], name: string): string {
  const base = `added-${ownId(name)}`.slice(0, 60).replace(/-$/, "");
  let id = base;
  for (let n = 2; lines.some((line) => line.id === id); n++) id = `${base}-${n}`;
  return id;
}

// The caller's own cook, to change.
async function cookToChange(c: Context<ApiEnv>, id: string) {
  const { read, cook, own } = await readCook(c, id);
  if (!own) throw noCook(id);
  return { read, cook };
}

// The cook's own cook and the line asked for, ready for a replacement.
async function cookLine(c: Context<ApiEnv>, id: string, lineId: string) {
  const { read, cook } = await cookToChange(c, id);
  const lines = cook.body.ingredients as CookLine[];
  const line = lines.find((one) => one.id === lineId);
  if (line === undefined) throw noLine(cook, lineId);
  return { read, cook, line, n: lines.indexOf(line) + 1 };
}

// One line changed, the others as they are. A change replaces the one before it.
const changing = (lineId: string, change: Pick<CookLine, "replacement" | "left_out">) => (lines: CookLine[]) =>
  lines.map((line) => {
    if (line.id !== lineId) return line;
    const { replacement: _, left_out: __, ...rest } = line;
    return { ...rest, ...change };
  });

// Changes the cook's lines, replays every change from the version's own targets, checks the result and
// writes it as the Worker, for the caller's own cooking cook alone. The answer's message, which is never
// stored, asks what the cook must now decide.
async function changeLines(c: Context<ApiEnv>, before: CookRow, change: (lines: CookLine[]) => CookLine[], ask?: string): Promise<CookRow> {
  const wanted = c.req.header("if-match");
  if (wanted !== undefined && !ifMatches(wanted, await etagOf(before))) throw changed();
  if (before.status !== "cooking") throw notReplacing();
  const read = db(c.env, c.get("cook").token);
  const [catalog, [version]] = await Promise.all([
    readCatalog(read),
    readRows<{ body: Version }>(byLink(c.env), `/recipe_versions?select=body&recipe_id=eq.${before.recipe_id}&version=eq.${before.version}`),
  ]);
  if (version === undefined) throw unavailable();
  const ingredients = change(before.body.ingredients as CookLine[]);
  const heats = (technique: string) => catalog.techniques.find((t) => t.id === technique)?.heats ?? true;
  const cook = withReplacements(version.body, { ...(before.body as unknown as Cook), ingredients }, heats);
  // The equipment is the one the cook started with: a change of ingredients changes no step's equipment.
  check(version.body, cook, null, catalog);
  const [row] = await written(
    await privileged(
      c.env,
      `/cooks?id=eq.${before.id}&user_id=eq.${c.get("cook").userId}&status=eq.cooking&hidden=is.false` +
        `&updated_at=eq.${encodeURIComponent(before.updated_at)}&select=${columns}`,
      { method: "PATCH", headers: { prefer: "return=representation", "content-type": "application/json" }, body: JSON.stringify({ body: cook }) },
    ),
    "a replacement",
  );
  if (row === undefined) throw changed();
  const after = { ...row, retry_of: before.retry_of };
  c.header("etag", await etagOf(after));
  const message = [ask, changesIn(before).length === 0 && changesIn(after).length > 0 && differs].filter(Boolean).join(" ");
  return { ...(await withCodes(read, after)), ...(message !== "" && { message }) };
}

// The cook's own cook while it cooks: each line says what the caller's pantry holds for it, read now
// and never stored, so a done cook, which anyone may read, holds no pantry (spec, Surfaces).
async function withPantry(read: Read, cook: CookRow): Promise<CookRow> {
  const [[kitchen], ingredients] = await Promise.all([
    readRows<Pick<Kitchen, "pantry">>(read, "/kitchens?select=pantry"),
    readRows<Ingredient>(read, "/ingredients?select=id,name,tags,grade_scale"),
  ]);
  const matches = pantryMatches({ ingredients: cook.body.ingredients as Version["ingredients"] }, kitchen?.pantry ?? [], { ingredients });
  const lines = (cook.body.ingredients as Version["ingredients"]).map((line) => (matches[line.id] ? { ...line, pantry: matches[line.id] } : line));
  return { ...cook, body: { ...cook.body, ingredients: lines } };
}

async function readCatalog(read: Read): Promise<Catalog> {
  const [recipes, techniques, equipment, capabilities, ingredients] = await Promise.all([
    readRows<Catalog["recipes"][number] & { version: number }>(read, "/recipes_current?select=id,status,written_by_cook,version,body&status=eq.published"),
    readRows<Technique>(read, "/techniques?select=id,name,needs,heats,grade_hints&status=eq.published"),
    readRows<Equipment>(read, "/equipment?select=id,name,capability_ids,basic&status=eq.published"),
    readRows<Capability>(read, "/capabilities?select=id,name,ask"),
    readRows<Ingredient>(read, "/ingredients?select=id,name,tags,grade_scale"),
  ]);
  return { recipes, techniques, equipment, capabilities, ingredients };
}

const and = (items: string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

// "The porchetta must reach 70 °C core, then rest 20 minutes, and your kitchen can't measure core
// temperature. Add one with 'I have a meat thermometer', or try: carbonara, salmon."
// A cook-written recipe's address is its author's words: the message names it by none.
function cannotCook(recipe: Catalog["recipes"][number], refusal: Refusal, catalog: Catalog): ApiError {
  const name = recipe.written_by_cook ? "recipe" : recipe.id.replaceAll("-", " ");
  const asks = refusal.missing.flatMap((m) => ("capability" in m ? [m] : []));
  const sentences: string[] = [];
  const subject = () => (sentences.length === 0 ? `The ${name}` : "It also");
  if (asks.some((m) => m.capability === "core-reading")) {
    const target = recipe.body.steps.find((step) => step.target && stepNeeds(step, catalog).includes("core-reading"))?.target;
    sentences.push(
      target
        ? `The ${name} must reach ${target.core_c} °C core, then rest ${target.rest_minutes} minutes, and your kitchen can't measure core temperature.`
        : `The ${name} needs its core temperature read, and your kitchen can't measure core temperature.`,
    );
  }
  const others = asks.filter((m) => m.capability !== "core-reading").map((m) => m.ask);
  if (others.length > 0) sentences.push(`${subject()} needs ${and(others)}, which your kitchen lacks.`);
  for (const m of refusal.missing) if ("reason" in m) sentences.push(`${subject()} ${m.reason}.`);

  const add = asks.length === 0 ? "" : `Add ${asks.length === 1 ? "one" : "them"} with ${and(asks.map((m) => `'I have ${m.ask}'`))}`;
  const ids = refusal.alternatives.map((a) => a.id).join(", ");
  const offer =
    ids === "" ? `${add ? `${add}. ` : ""}No other recipe fits your kitchen yet.` : add ? `${add}, or try: ${ids}.` : `Try: ${ids}.`;
  return new ApiError(422, "kitchen-cannot-cook", `${sentences.join(" ")} ${offer}`, {
    missing: refusal.missing,
    alternatives: refusal.alternatives,
  });
}

const grams = (value: number | undefined) => (value === undefined ? "" : `${forDisplay(value)} g `);

// The fields of one step or ingredient that verify_fields flags, such as ["target", "minutes"].
const flagged = (verify: string[], prefix: string) => verify.filter((pointer) => pointer.startsWith(prefix)).map((pointer) => pointer.slice(prefix.length));

function markdown(cook: CookRow): string {
  const { body } = cook;
  const estimate = (fields: string[]) => (fields.length === 0 ? "" : ` (not yet verified: ${fields.join(", ")})`);
  const lines = [
    `# ${body.title}`,
    "",
    `Cooked by @${cook.handle}: ${cook.servings} servings of ${cook.recipe_id}, version ${cook.version}. ` +
      `Status: ${cook.status}.${cook.rating === null ? "" : ` Rating: ${cook.rating}/5.`}`,
    "",
    "## Ingredients",
    "",
    ...body.ingredients.map(
      (ingredient, n) =>
        `- ${grams(ingredient.grams)}${String(ingredient.name ?? ingredient.id)}` +
        (ingredient.grams !== undefined && body.verify_fields.includes(`/ingredients/${n}/grams`) ? " (not yet verified)" : ""),
    ),
    "",
    "## Steps",
    "",
    ...body.steps.flatMap((step, n) => [
      `${n + 1}. ${step.label}${step.state === "done" ? " (done)" : ""}${estimate(flagged(body.verify_fields, `/steps/${n}/`))}`,
      `   ${step.text}`,
      ...(step.notes ?? []).map((note) => `   ${note}`),
    ]),
    ...(body.swaps.length > 0
      ? ["", "## Swaps", "", ...body.swaps.map((s) => `- Step ${s.step + 1}: ${s.from.join(", ")} to ${s.to.join(", ")}. ${s.reason}`)]
      : []),
    ...(body.notes.length > 0 ? ["", "## Notes", "", ...body.notes.map((note) => `- ${note}`)] : []),
    // The cook's words come last and quoted, so no heading or step of theirs reads as the recipe's.
    ...(cook.notes ? ["", "## Notes from the cook", "", ...cook.notes.split(/\r?\n|\r/).map((line) => `> ${line.replace(/^(\s*)#/, "$1\\#")}`)] : []),
  ];
  return `${lines.join("\n")}\n`;
}

const wantsMarkdown = (c: Context) => /\btext\/markdown\b/.test(c.req.header("accept") ?? "");

export function addCookRoutes(app: OpenAPIHono<ApiEnv>) {
  return app
    .openapi(putCook, async (c) => {
      const { userId, token } = c.get("cook");
      const { id } = c.req.valid("param");
      const asked = c.req.valid("json");
      const wanted = { ...asked, recipe_id: await idOf(db(c.env, token), "recipes", asked.recipe_id) };
      const same = (cook: CookRow) =>
        cook.recipe_id === wanted.recipe_id &&
        (wanted.servings === undefined || wanted.servings === cook.servings) &&
        (wanted.retry_of ?? null) === cook.retry_of;
      const startedBefore = (cook: CookRow | undefined) => {
        if (cook === undefined || !same(cook)) throw idInUse();
        return withEtag(c, cook);
      };

      const existing = await ownCook(c.env, id, userId);
      if (existing) return startedBefore(existing);
      if (wanted.retry_of !== undefined && !(await ownCook(c.env, wanted.retry_of, userId))) {
        throw new ApiError(400, "bad-request", "retry_of names none of your cooks.");
      }
      const read = db(c.env, token);
      const [catalog, [kitchen]] = await Promise.all([
        readCatalog(read),
        readRows<Kitchen>(read, "/kitchens?select=equipment_ids,pantry,avoided_technique_ids"),
      ]);
      const recipe = catalog.recipes.find((r) => r.id === wanted.recipe_id) as (Catalog["recipes"][number] & { version: number }) | undefined;
      if (recipe === undefined) {
        throw await notFound(read, "recipes", "recipe", wanted.recipe_id, "See them all at /recipes.");
      }
      const result = resolve(recipe.body, kitchen ?? null, wanted.servings ?? recipe.body.base_servings, catalog);
      if (!result.ok) throw cannotCook(recipe, result, catalog);

      const body = { ...result.cook, steps: result.cook.steps.map((step) => ({ ...step, state: "todo" })) };
      // Only the Worker writes a resolved body, the one the safety check passed (migration 0013).
      const res = await privileged(c.env, `/cooks?select=${columns}`, {
        method: "POST",
        headers: { prefer: "return=representation", "content-type": "application/json" },
        body: JSON.stringify({
          id,
          user_id: userId,
          recipe_id: recipe.id,
          version: recipe.version,
          servings: body.servings,
          body,
          retry_of: wanted.retry_of ?? null,
        }),
      });
      if (!res.ok) {
        const refused = await dbError(res, "a start");
        if (refused.slug === "id-in-use") return startedBefore(await ownCook(c.env, id, userId));
        throw refused;
      }
      const [row] = (await res.json()) as Omit<CookRow, "retry_of">[];
      if (row === undefined) throw unavailable();
      const cook = { ...row, retry_of: wanted.retry_of ?? null };
      c.header("etag", await etagOf(cook));
      return c.json({ ...cook, ...(changesIn(cook).length > 0 && { message: differs }) }, 201);
    })
    .openapi(listCooks, async (c) => {
      const caller = await readerCook(c);
      const page = await readList<z.infer<typeof summarySchema>>(db(c.env, caller?.token), "cooks", c.req.valid("query"), cooks, {
        select: summaryColumns,
      });
      return c.json(page, 200);
    })
    .openapi(getCook, async (c) => {
      const { read, cook, own } = await readCook(c, c.req.valid("param").id);
      c.header("vary", "Accept", { append: true });
      if (wantsMarkdown(c)) return c.body(markdown(cook), 200, { "content-type": "text/markdown; charset=utf-8" });
      // The ETag is the stored cook's, so an If-Match from this read still matches it.
      c.header("etag", await etagOf(cook));
      const shown = await withCodes(read, own && cook.status === "cooking" ? await withPantry(read, cook) : cook);
      if (c.req.valid("query").expand === undefined) return c.json(shown, 200);
      return c.json({ ...shown, attachments: await expandAttachments(c.env, read, cook.attachment_ids) }, 200);
    })
    .openapi(updateCook, async (c) => {
      const { id } = c.req.valid("param");
      const patch = c.req.valid("json");
      const wanted = c.req.valid("header")["if-match"];
      const { userId } = c.get("cook");
      const { read, cook: before, own } = await readCook(c, id);
      if (!own) throw noCook(id);
      if (wanted !== undefined && !ifMatches(wanted, await etagOf(before))) throw changed();

      const unchanged = wanted === undefined ? "" : `&updated_at=eq.${encodeURIComponent(before.updated_at)}`;
      const [row] =
        Object.keys(patch).length === 0
          ? await readRows<WithAuthor>(read, `/cooks?id=eq.${id}&select=${columns},${authorEmbed}`)
          : ((await written(
              await read(`/cooks?id=eq.${id}${unchanged}&select=${columns},${authorEmbed}`, {
                method: "PATCH",
                headers: { prefer: "return=representation" },
                body: JSON.stringify(patch),
              }),
              "a change",
            )) as WithAuthor[]);
      if (row === undefined) throw wanted === undefined ? noCook(id) : changed();
      const { cook, can_vote } = voteAsked(row, userId);
      const answered = { ...cook, retry_of: before.retry_of };
      // can_vote is not the cook's: the ETag stays the one every read of the cook gives.
      c.header("etag", await etagOf(answered));
      return c.json({ ...(await withCodes(db(c.env), answered)), can_vote }, 200);
    })
    .openapi(deleteCook, async (c) => {
      const { id } = c.req.valid("param");
      const read = db(c.env, c.get("cook").token);
      const rows = await written(
        await read(`/cooks?id=eq.${id}&select=id`, { method: "DELETE", headers: { prefer: "return=representation" } }),
        "a delete",
      );
      if (rows.length === 0) throw noCook(id);
      await forgetAtEdge(c.req.url, id);
      return c.body(null, 204);
    })
    .openapi(listCookSteps, async (c) => {
      const { cook } = await readCook(c, c.req.valid("param").id);
      const items = cook.body.steps.map((step, n) => ({
        n: n + 1,
        ...step,
        verify_fields: flagged(cook.body.verify_fields, `/steps/${n}/`),
        recipe_written_by_cook: cook.recipe_written_by_cook,
      }));
      return c.json(listItems(items, c.req.valid("query"), steps), 200);
    })
    .openapi(updateCookStep, async (c) => {
      const { id, n } = c.req.valid("param");
      const { state } = c.req.valid("json");
      const wanted = c.req.valid("header")["if-match"];
      const { userId } = c.get("cook");
      const { cook: before, own } = await readCook(c, id);
      if (!own) throw noCook(id);
      if (n > before.body.steps.length) throw new ApiError(404, "not-found", `The cook has ${before.body.steps.length} steps, not ${n}.`);
      if (wanted !== undefined && !ifMatches(wanted, await etagOf(before))) throw changed();
      if (before.status !== "cooking") throw notCooking();

      const body = { ...before.body, steps: before.body.steps.map((step, at) => (at === n - 1 ? { ...step, state } : step)) };
      // Only the Worker writes a body (migration 0013), so the service key writes it, for the caller's
      // own cook alone, and only if nobody changed the cook since it was read.
      const [row] = await written(
        await privileged(
          c.env,
          `/cooks?id=eq.${id}&user_id=eq.${userId}&status=eq.cooking&hidden=is.false` +
            `&updated_at=eq.${encodeURIComponent(before.updated_at)}&select=${columns}`,
          {
            method: "PATCH",
            headers: { prefer: "return=representation", "content-type": "application/json" },
            body: JSON.stringify({ body, current_step: state === "done" ? n + 1 : n }),
          },
        ),
        "a step",
      );
      if (row === undefined) throw changed();
      return withEtag(c, { ...row, retry_of: before.retry_of });
    })
    .openapi(listReplacements, async (c) => {
      const { id, line } = c.req.valid("param");
      const { read, cook } = await cookLine(c, id, line);
      const [[kitchen], ingredients] = await Promise.all([
        readRows<Pick<Kitchen, "pantry">>(read, "/kitchens?select=pantry"),
        readRows<Ingredient>(read, "/ingredients?select=id,name,tags,grade_scale"),
      ]);
      const offered = replacementsFor({ ingredients: cook.body.ingredients as Version["ingredients"] }, line, kitchen?.pantry ?? [], { ingredients });
      const items = offered.map(({ link_ids: _, ...offer }, at) => ({ n: at + 1, ...offer, recipe_written_by_cook: cook.recipe_written_by_cook }));
      return c.json(listItems(items, c.req.valid("query"), offers), 200);
    })
    .openapi(replaceIngredient, async (c) => {
      const { id, line: lineId } = c.req.valid("param");
      const sent = c.req.valid("json");
      const { read, cook, line, n } = await cookLine(c, id, lineId);
      // Before any link is made: a link is a row no role deletes.
      if (cook.status !== "cooking") throw notReplacing();
      if (line.added !== undefined) throw new ApiError(409, "added-ingredient", "Take it out, then add it again.");
      if (sent.left_out) {
        if (line.id === cook.body.main) throw new ApiError(422, "main-ingredient", "That is what this recipe is. Find another recipe with find_recipes.");
        return c.json(await changeLines(c, cook, changing(lineId, { left_out: true })), 200);
      }
      const grams = sent.grams ?? line.grams ?? 0;
      let replacement: Replacement | undefined;
      if (sent.swap_id !== undefined) {
        const swap = replacementsFor({ ingredients: [line] }, lineId, [], { ingredients: [] }).find((offer) => offer.id === sent.swap_id);
        if (swap === undefined) throw noSwap(cook, line, n, sent.swap_id);
        replacement = swap;
      } else if (sent.ingredient_id !== undefined) {
        const [ingredients, [kitchen]] = await Promise.all([
          readRows<Ingredient>(read, "/ingredients?select=id,name,tags,grade_scale"),
          readRows<Pick<Kitchen, "pantry">>(read, "/kitchens?select=pantry"),
        ]);
        const kind = ingredients.find((one) => one.id === sent.ingredient_id);
        if (kind === undefined) {
          const ids = ingredients.map((one) => one.id);
          throw new ApiError(404, "not-found", missingDetail("ingredient", sent.ingredient_id, closest(sent.ingredient_id, ids), "See them all at /ingredients."));
        }
        const grade = kitchen?.pantry.find((item) => item.ingredient_id === kind.id)?.grade;
        replacement = { from: "pantry", id: kind.id, name: kind.name, tags: kind.tags, ...(grade !== undefined && { grade }), grams };
      } else if (sent.name === undefined) {
        const swapped = line.replacement !== undefined && line.replacement.from !== "amount";
        // The amount the cook was shown is the recipe's own, and no change.
        const own = line.grams !== undefined && forDisplay(grams) === forDisplay(line.grams);
        if (swapped) replacement = { ...line.replacement!, grams };
        else if (!own) replacement = { from: "amount", id: line.id, name: line.name, tags: line.tags, grams };
      } else {
        const { name } = sent;
        const link_ids = sent.codes && sent.codes.length > 0 ? await linkIdsFor(c.env, sent.codes, c.get("cook").userId) : undefined;
        replacement = { from: "own", id: ownId(name), name, tags: sent.tags ?? [], grams, ...(link_ids !== undefined && { link_ids }) };
      }
      return c.json(await changeLines(c, cook, changing(lineId, replacement === undefined ? {} : { replacement })), 200);
    })
    .openapi(clearReplacement, async (c) => {
      const { id, line } = c.req.valid("param");
      const { cook, line: { added } } = await cookLine(c, id, line);
      const back = added === undefined ? changing(line, {}) : (lines: CookLine[]) => lines.filter((one) => one.id !== line);
      return c.json(await changeLines(c, cook, back), 200);
    })
    .openapi(addIngredient, async (c) => {
      const { name, tags, grams, step } = c.req.valid("json");
      const { cook } = await cookToChange(c, c.req.valid("param").id);
      if (cook.status !== "cooking") throw notReplacing();
      const lines = cook.body.ingredients as CookLine[];
      // The same name again is the same ingredient: what is not sent stays, its tags for its safe temperature.
      const had = lines.find((line) => line.added !== undefined && line.name.toLowerCase() === name.toLowerCase());
      if (had === undefined && lines.length >= cookHolds) throw new ApiError(422, "cook-full", `This cook holds ${cookHolds} ingredients already. Take one out first.`);
      const into = step ?? had?.added?.step;
      if (into !== undefined) {
        const holds = cook.body.steps[into - 1]?.ingredient_ids;
        if (holds === undefined) throw new ApiError(400, "bad-request", `Step ${into} does not exist. This recipe has ${cook.body.steps.length} steps.`);
        if (holds.filter((id) => id !== had?.id).length >= cookStepHolds) {
          throw new ApiError(422, "step-full", `Step ${into} holds ${cookStepHolds} ingredients already. Add it to another step.`);
        }
      }
      const line: CookLine = {
        id: had?.id ?? addedId(lines, name),
        name,
        tags: tags ?? had?.tags ?? [],
        grams,
        part: "added",
        role: "seasoning",
        added: into === undefined ? {} : { step: into },
      };
      const answer = await changeLines(
        c,
        cook,
        (all) => (had === undefined ? [...all, line] : all.map((one) => (one.id === had.id ? line : one))),
        into === undefined ? whichStep : undefined,
      );
      return had === undefined ? c.json(answer, 201) : c.json(answer, 200);
    })
    .openapi(saveCookAsRecipe, async (c) => {
      const { id } = c.req.valid("param");
      const { title, note, confirm } = c.req.valid("json");
      const { userId, token } = c.get("cook");
      const cook = await ownCook(c.env, id, userId);
      if (cook === undefined) throw noCook(id);
      const service = byLink(c.env);
      const linkOf = async () => {
        const [row] = await readRows<{ recipe_draft_id: string | null; hidden: boolean }>(service, `/cooks?select=recipe_draft_id,hidden&id=eq.${id}&user_id=eq.${userId}`);
        if (row === undefined) throw noCook(id);
        return row;
      };
      const made = await linkOf();
      if (made.hidden) throw new ApiError(409, "cook-hidden", "sudo.food's owner hid this cook, so it cannot be saved.");
      if (cook.status !== "done") throw new ApiError(409, "not-done", "Finish the cook first, then save it.");
      // Before the variation it may already have made: nothing is built on a taken-down recipe.
      const [parent] = await readRows<{ uuid: string; status: string; title: string }>(service, `/recipes?select=uuid,status,title&id=eq.${cook.recipe_id}`);
      if (parent?.status === "taken_down") throw parentTakenDown();
      if (parent === undefined) throw unavailable();
      const [current] = await readRows<{ title: string }>(service, `/recipes_current?select=title&id=eq.${cook.recipe_id}`);
      const origin = readConfig(c.env).publicOrigin;
      const variation = (recipeId: string, body: Version, kept: string[], photoNote?: string, stale: number[] = []) => ({
        id: recipeId,
        url: `${origin}/recipes/${recipeId}`,
        title: body.title,
        ...(body.note !== undefined && { note: body.note }),
        based_on: { id: cook.recipe_id, title: current?.title ?? parent.title },
        kept,
        ...(photoNote !== undefined && { photo_note: photoNote }),
        ...(stale.length > 0 && {
          rewrite: `Steps that still name an ingredient this recipe no longer has: ${stale.join(", ")}. update_recipe on ${recipeId} rewrites them.`,
        }),
      });
      const write = db(c.env, token);
      const patch = (path: string, body: unknown, prefer?: string) =>
        privileged(c.env, path, { method: "PATCH", headers: { "content-type": "application/json", ...(prefer && { prefer }) }, body: JSON.stringify(body) });
      const credit = { based_on_uuid: parent.uuid, based_on_version: cook.version };

      const liveBody = async (recipeId: string) => {
        const [row] = await readRows<{ body: Version }>(service, `/recipes_current?select=body&id=eq.${recipeId}`);
        if (row === undefined) throw unavailable();
        return row.body;
      };
      const live = async (recipeId: string, kept: string[] = [], photoNote?: string, stale?: number[]) =>
        c.json(variation(recipeId, await liveBody(recipeId), kept, photoNote, stale), 200);
      const goLive = async (draftId: string, kept: string[], photoNote?: string, stale?: number[]) => {
        const published = await publishVariation(c.env, write, userId, draftId);
        if (published !== undefined) return c.json(variation(published.id, published.body, kept, photoNote, stale), 201);
        // Another save of this cook published it first: answer that one. The cook links one draft only,
        // so after this save linked its own the one published is this save's body, and its kept and photo note hold.
        const { recipe_draft_id: now } = await linkOf();
        const [recipe] = now ? await readRows<{ status: string }>(service, `/recipes?select=status&id=eq.${now}`) : [];
        if (now === null || recipe?.status !== "published") throw unavailable();
        return live(now, kept, photoNote, stale);
      };
      // The variation an earlier save of this cook made: answered as it is, or published now. A new
      // title or note is refused, never dropped: a save does not change a live variation.
      const resave = async (linked: string) => {
        const recipeAt = async (recipeId: string) =>
          (await readRows<{ status: string; based_on_uuid: string | null }>(service, `/recipes?select=status,based_on_uuid&id=eq.${recipeId}`))[0];
        let draftId = linked;
        let recipe = await recipeAt(draftId);
        // Publishing moves a draft to its address, and the cook's link moves with it: another save may
        // have published it since this one read the link.
        if (recipe === undefined) {
          const { recipe_draft_id: moved } = await linkOf();
          if (moved !== null && moved !== draftId) {
            draftId = moved;
            recipe = await recipeAt(draftId);
          }
        }
        if (recipe?.status === "published") {
          const body = await liveBody(draftId);
          if ((title !== undefined && title !== body.title) || (note !== undefined && note !== body.note)) {
            throw new ApiError(409, "already-a-variation", `This cook is already the variation '${draftId}'. Change its title or note with update_recipe.`);
          }
          return c.json(variation(draftId, body, []), 200);
        }
        if (recipe?.status === "taken_down") throw new ApiError(409, "variation-taken-down", `Your variation '${draftId}' was taken down by sudo.food's owner.`);
        if (recipe?.status === "rejected") throw new ApiError(409, "already-a-recipe", `This cook became the recipe '${draftId}' already.`);
        if (recipe?.status !== "draft") throw unavailable();
        // A waiting draft goes live only crediting the recipe it came from.
        if (recipe.based_on_uuid === null && !(await patch(`/recipes?id=eq.${draftId}&author_id=eq.${userId}&based_on_uuid=is.null`, credit)).ok) throw unavailable();
        return goLive(draftId, []);
      };

      if (made.recipe_draft_id) return confirm === false ? c.json({ confirm_needed: false }, 200) : resave(made.recipe_draft_id);

      const [version] = await readRows<{ body: Version }>(service, `/recipe_versions?select=body&recipe_id=eq.${cook.recipe_id}&version=eq.${cook.version}`);
      if (version === undefined) throw unavailable();
      // Every observation, a photo-only one too; in the order recorded, which orders a step's photos.
      const observations = await readRows<Parameters<typeof variationFromCook>[2][number] & { attachment_ids: string[] }>(
        write,
        `/observations?select=step,actual,attachment_ids,created_at&cook_id=eq.${id}&order=created_at,id`,
      );
      const { body: variant, kept } = variationFromCook(version.body, cook.body as unknown as Cook, observations, { title, note });
      // Only files still there: a deleted one stays listed on the cook, and would refuse the whole save.
      const listed = [...new Set([...cook.attachment_ids, ...observations.flatMap((o) => o.attachment_ids)])];
      const there = new Set(
        listed.length === 0
          ? []
          : (await readRows<{ id: string }>(write, `/attachments?select=id&status=eq.uploaded&id=in.(${listed.join(",")})`)).map((file) => file.id),
      );
      const photos = photosFromCook(
        variant,
        cook.attachment_ids.filter((photo) => there.has(photo)),
        observations.map((o) => ({ step: o.step, attachment_ids: o.attachment_ids.filter((photo) => there.has(photo)) })),
      );
      const built = photos.body;
      // The cook's own token makes the draft, so the draft limit and the author are as for create_recipe.
      await checkRecipeDraft(write, built);
      const diff = variationDiff(version.body, built);
      const asked = askFirst(diff, confirm, version.body.title, rewriteAfterSave);
      if (asked !== undefined) return c.json(asked, 200);
      const res = await write("/rpc/create_recipe_draft", {
        method: "POST",
        body: JSON.stringify({ title: built.title, attachment_ids: photos.attachment_ids, body: built }),
      });
      if (!res.ok) throw await draftError(res, "a recipe draft");
      const draftId = (await res.json()) as string;
      const reject = () => patch(`/recipes?id=eq.${draftId}`, { status: "rejected" });
      // Only the Worker writes where a draft came from (0030). The link holds only while the cook has
      // none, so two saves at once link one draft.
      const credited = await patch(`/recipes?id=eq.${draftId}`, credit);
      const linked = credited.ok
        ? await patch(`/cooks?id=eq.${id}&user_id=eq.${userId}&recipe_draft_id=is.null&select=id`, { recipe_draft_id: draftId }, "return=representation")
        : credited;
      if (!linked.ok) {
        // A draft without its credit must never go live: reject it, and say to try again.
        console.error("cooks: a recipe from a cook lost its credit", linked.status, await linked.text());
        await reject();
        throw unavailable();
      }
      if (((await linked.json()) as unknown[]).length === 0) {
        // Another save of this cook linked its draft first: this one never goes live, and the answer is that one's.
        await reject();
        const { recipe_draft_id: winner } = await linkOf();
        if (winner === null) throw unavailable();
        return resave(winner);
      }
      // A draft that fails to go live stays linked: the cook's next save publishes it.
      return goLive(draftId, kept, photos.note, diff.stale.map(({ step }) => step));
    })
    .openapi(getPhotoLink, async (c) => {
      const { id } = c.req.valid("param");
      const res = await privileged(c.env, `/cooks?id=eq.${id}&user_id=eq.${c.get("cook").userId}&hidden=is.false&select=id`);
      if (!res.ok) {
        console.error("cooks: the database answered a photo link read", res.status, await res.text());
        throw unavailable();
      }
      if (((await res.json()) as unknown[]).length === 0) throw noCook(id);
      return c.json(await photoLink(c.env, id), 200);
    })
    .openapi(getShoppingList, async (c) => {
      const { read, cook, signedIn } = await readCook(c, c.req.valid("param").id);
      const [kitchen] = signedIn ? await readRows<Pick<Kitchen, "pantry">>(read, "/kitchens?select=pantry") : [];
      // A cook-written recipe's ingredient names and ids are its author's words: the message names its lines by number.
      const missing = lacking(cook, kitchen?.pantry ?? []).map((item) => (cook.recipe_written_by_cook ? { ...item, name: item.ingredient_id } : item));
      const lineIds = (cook.body.ingredients as CookLine[]).map((line) => line.id);
      const need = missing.map(({ ingredient_id, name, grams }) => {
        if (!cook.recipe_written_by_cook) return grams === undefined ? name : `${grams} g ${name}`;
        const line = `line ${lineIds.indexOf(ingredient_id) + 1}`;
        return grams === undefined ? line : `${grams} g of ${line}`;
      });
      const detail = need.length === 0 ? "Your pantry holds everything this cook needs." : `You need: ${need.join(", ")}.`;
      throw new ApiError(501, "not-implemented", `Shopping lists aren't ready yet. ${detail}`, { missing });
    })
    .openapi(reportCook, async (c) => {
      const { id } = c.req.valid("param");
      const { reason } = c.req.valid("json");
      const res = await db(c.env, c.get("cook").token)("/reports", { method: "POST", body: JSON.stringify({ cook_id: id, reason }) });
      if (!res.ok) {
        const refused = await writeRefusal(res);
        if (refused) throw refused;
        const { code, message } = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
        if (code === "PT404") throw new ApiError(404, "not-found", `No done, public cook '${id}'.`);
        if (code === "23505") throw new ApiError(409, "already-reported", "You reported this cook already. The owner reads every report.");
        console.error("cooks: the database answered a report", res.status, code, message);
        throw unavailable();
      }
      return c.json({ cook_id: id, reason }, 201);
    });
}
