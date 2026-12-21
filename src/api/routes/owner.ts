// The owner's tools on the REST API and in the chat: the account whose email is OWNER_EMAIL reviews
// drafts and reports with its own sudo.food sign-in. The /admin page keeps Cloudflare Access.
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import { type ApiEnv, cookAccess, signInUnavailable } from "../../auth/verify.ts";
import { asciiLower, readHosts } from "../../config.ts";
import { resetExemptions } from "../../limits.ts";
import { privileged } from "../../store/privileged.ts";
import { ApiError, errorResponse, serverErrorResponse, strictQuery } from "../errors.ts";
import type { FieldList } from "../filter.ts";
import { type ListQuery, listItems, listPage, listParams, listQuery, listRows, listSchema } from "../list.ts";
import { deleteCook, draftTitle, drafts, hideCook, noSuchCook, publish, reject, reports, suggestedSlug } from "./admin.ts";
import { byLink, listResponses, readRows, slug } from "./catalog.ts";
import { forgetAtEdge } from "./cooks.ts";

export const ownerOnlyMessage = "Only sudo.food's owner can do this.";

// The owner's account id by the lowered OWNER_EMAIL: a found account for the isolate's life, "no
// account" for a minute, so an owner who signs up later is found without a new isolate. Only an answer
// is kept: a failed lookup throws, and the next request asks again.
const owners = new Map<string, { id: string | null; at: number }>();
const noOwnerMs = 60_000;

export async function ownerId(env: Env): Promise<string | undefined> {
  const email = asciiLower(env.OWNER_EMAIL ?? "");
  if (email === "") return undefined;
  const known = owners.get(email);
  if (known !== undefined && (known.id !== null || Date.now() - known.at < noOwnerMs)) return known.id ?? undefined;
  try {
    const res = await privileged(env, "/rpc/admin_owner_id", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ owner_email: email }),
    });
    if (!res.ok) throw new Error(`the database answered ${res.status}`);
    const id = (await res.json()) as string | null;
    owners.set(email, { id, at: Date.now() });
    return id ?? undefined;
  } catch (err) {
    console.error("owner: the owner lookup failed", err instanceof Error ? err.message : err);
    throw new ApiError(503, "sign-in-unavailable", signInUnavailable);
  }
}

export async function isOwnerCaller(env: Env, cookId: string): Promise<boolean> {
  const owner = await ownerId(env);
  return owner !== undefined && owner === cookId;
}

const ownerCheck: MiddlewareHandler<ApiEnv> = async (c, next) => {
  if (!(await isOwnerCaller(c.env, c.get("cook").userId))) throw new ApiError(403, "owner-only", ownerOnlyMessage);
  return next();
};

type AccessRoute = { method: string; path: string; "x-access": string };

// Puts the cook's live sign-in check, then the owner check, in front of every route marked x-access
// owner. Call it before the routes are added.
export function addOwnerAccess(app: OpenAPIHono<ApiEnv>, routes: AccessRoute[]): OpenAPIHono<ApiEnv> {
  for (const route of routes.filter((candidate) => candidate["x-access"] === "owner")) {
    app.on(route.method.toUpperCase(), route.path.replace(/\{(\w+)\}/g, ":$1"), cookAccess, ownerCheck);
  }
  return app;
}

const ownerResponses = {
  401: errorResponse("No sign-in, or one that is not valid for sudo.food. The WWW-Authenticate header says where to sign in."),
  403: errorResponse("The sign-in is not the owner's."),
  500: serverErrorResponse,
  503: errorResponse("Sign-in is unavailable, or sudo.food is not answering. Try again in a few minutes."),
};
const ownerRead = { method: "get", "x-access": "owner", "x-effect": "read" } as const;
const ownerWrite = { method: "post", "x-access": "owner", "x-effect": "write" } as const;

const kind = z.enum(["recipe", "technique", "equipment"], { error: "kind is recipe, technique or equipment." });
const draftId = z.string().regex(slug, { error: "id is the draft's id, as list_drafts gives it." });
const draftVersion = z
  .int({ error: "version is the draft's version, as list_drafts gives it." })
  .min(0, { error: "version is the draft's version, as list_drafts gives it." })
  .nullable()
  .openapi({ description: "The draft's version, as list_drafts gives it: null for a technique or equipment." });
const sha256 = z.string().regex(/^[0-9a-f]{64}$/, { error: "sha256 is the draft's sha256, as list_drafts gives it." });
const cookId = z.uuid({ error: "A cook id is a UUID." }).openapi({ param: { name: "id", in: "path" }, description: "The cook's id, a UUID." });

const draftList: FieldList = {
  noun: "drafts",
  key: "sha256",
  search: "title",
  fields: {
    kind: { column: "kind", type: "enum" },
    id: { column: "id", type: "enum" },
    version: { column: "version", type: "integer", sort: true },
    title: { column: "title", type: "text", sort: true },
    sha256: { column: "sha256", type: "enum" },
    created_at: { column: "created_at", type: "date", sort: true },
  },
};

const reportList: FieldList = {
  noun: "reports",
  search: "reason",
  fields: {
    id: { column: "id", type: "uuid" },
    cook_id: { column: "cook_id", type: "uuid" },
    reason: { column: "reason", type: "text" },
    handle: { column: "handle", type: "enum" },
    status: { column: "status", type: "enum" },
    hidden: { column: "hidden", type: "boolean" },
    created_at: { column: "created_at", type: "date", sort: true },
  },
};

const activityList: FieldList = {
  noun: "activity",
  fields: {
    id: { column: "id", type: "integer" },
    handle: { column: "handle", type: "enum" },
    tool: { column: "tool", type: "enum" },
    outcome: { column: "outcome", type: "enum" },
    at: { column: "at", type: "date", sort: true },
  },
};

// Without a sort, drafts come oldest first and reports newest first, as on /admin.
const sortedBy = (query: ListQuery, sort: string): ListQuery => ({ ...query, sort: query.sort ?? sort });

const draftSchema = z
  .object({
    kind,
    id: z.string(),
    version: z.int().nullable(),
    slug: z.string().openapi({ description: "A slug to publish it under, from its title." }),
    sha256: z.string().openapi({ description: "The hash of the content shown, which publish_draft checks." }),
    title: z.string(),
    content: z.record(z.string(), z.unknown()),
    created_at: z.string(),
  })
  .openapi("Draft");

const reportSchema = z
  .object({
    id: z.uuid(),
    cook_id: z.uuid().nullable().openapi({ description: "Null when the cook was removed." }),
    reason: z.string(),
    created_at: z.string(),
    handle: z.string().nullable(),
    title: z.string().nullable(),
    status: z.string().nullable(),
    hidden: z.boolean().nullable(),
  })
  .openapi("Report");

export const listDrafts = createRoute({
  ...ownerRead,
  path: "/admin/drafts",
  operationId: "list_drafts",
  summary: "List drafts",
  description:
    "Lists the drafts that wait for the owner, oldest first: each with its kind, id, version, a suggested slug, its sha256, title and content. " +
    "Filter with Lucene, for example kind:recipe. Only sudo.food's owner can do this.",
  request: { query: strictQuery(listQuery(draftList).shape) },
  responses: {
    200: { description: "A page of drafts.", content: { "application/json": { schema: listSchema(draftSchema) } } },
    400: listResponses[400],
    ...ownerResponses,
  },
});

const named = { kind, id: draftId, version: draftVersion };

export const publishDraft = createRoute({
  ...ownerWrite,
  path: "/admin/publications",
  operationId: "publish_draft",
  summary: "Publish a draft",
  description:
    "Publishes a draft under a slug, when its content still has the sha256 list_drafts gave. Everyone can then read it. " +
    "Only sudo.food's owner can do this.",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.strictObject({
            ...named,
            sha256,
            slug: z.string().regex(slug, { error: "slug is lowercase words joined by hyphens, such as tomato-soup." }),
          }),
        },
      },
    },
  },
  responses: {
    200: { description: "Published.", content: { "application/json": { schema: z.object({ kind, id: z.string(), status: z.literal("published") }) } } },
    400: errorResponse("The body does not name a draft, or the slug is not lowercase words joined by hyphens."),
    404: errorResponse("No draft has that kind, id and version."),
    409: errorResponse("The draft changed since list_drafts, or the slug is taken. The detail says which."),
    422: errorResponse("The draft is not valid or not safe to publish. The detail says why."),
    ...ownerResponses,
  },
});

export const rejectDraft = createRoute({
  ...ownerWrite,
  path: "/admin/rejections",
  operationId: "reject_draft",
  summary: "Reject a draft",
  description:
    "Rejects a draft. A recipe that was never published is rejected with it; a published recipe keeps its published versions. " +
    "Only sudo.food's owner can do this.",
  request: { body: { required: true, content: { "application/json": { schema: z.strictObject(named) } } } },
  responses: {
    200: { description: "Rejected.", content: { "application/json": { schema: z.object({ kind, id: z.string(), status: z.literal("rejected") }) } } },
    400: errorResponse("The body does not name a draft."),
    ...ownerResponses,
  },
});

export const listReports = createRoute({
  ...ownerRead,
  path: "/admin/reports",
  operationId: "list_reports",
  summary: "List reports",
  description:
    "Lists the newest 200 reports of cooks, newest first, each with the reason and the cook's handle, title, status and whether it is hidden. " +
    "Filter with Lucene, for example hidden:false. Only sudo.food's owner can do this.",
  request: { query: strictQuery(listQuery(reportList).shape) },
  responses: {
    200: { description: "A page of reports.", content: { "application/json": { schema: listSchema(reportSchema) } } },
    400: listResponses[400],
    ...ownerResponses,
  },
});

const activitySchema = z
  .object({
    id: z.int().openapi({ description: "The row's number, which only ever grows." }),
    handle: z.string().nullable().openapi({ description: "The caller's handle; null when the account has no handle or is gone." }),
    user_id: z.uuid(),
    tool: z.string(),
    at: z.string(),
    outcome: z.enum(["ok", "tool_error", "input_required", "refused"]),
    code: z.string().nullable().openapi({ description: "A tool error's HTTP status, or a refusal's JSON-RPC code, as text." }),
    ms: z.int().openapi({ description: "How long the call took, in milliseconds." }),
    era: z.enum(["modern", "legacy"]),
    client: z.string().nullable().openapi({ description: "The client's name when it sent one, cut to 64 characters." }),
  })
  .openapi("Activity");

export const listActivity = createRoute({
  ...ownerRead,
  path: "/admin/activity",
  operationId: "list_activity",
  summary: "List activity",
  description:
    "Lists who called which tool, newest first: each call with the caller's handle and account id, the tool, when, how it went " +
    "(ok, tool_error, input_required or refused), a code, how many milliseconds it took, the protocol era and the client's name. " +
    "It holds no arguments, tokens or emails, and rows go after 90 days. Filter with Lucene, for example tool:put_cook or outcome:tool_error. " +
    "Only sudo.food's owner can do this.",
  request: { query: strictQuery(listQuery(activityList).shape) },
  responses: {
    200: { description: "A page of calls.", content: { "application/json": { schema: listSchema(activitySchema) } } },
    400: listResponses[400],
    ...ownerResponses,
  },
});

export const hideCookRoute = createRoute({
  ...ownerWrite,
  path: "/admin/cooks/{id}/hide",
  operationId: "hide_cook",
  summary: "Hide a cook",
  description: "Hides any cook from everyone but its cook, at once. Only sudo.food's owner can do this.",
  request: { params: z.object({ id: cookId }) },
  responses: {
    200: { description: "Hidden.", content: { "application/json": { schema: z.object({ id: z.uuid(), hidden: z.literal(true) }) } } },
    400: errorResponse("The id is not a UUID."),
    404: errorResponse("No cook has that id."),
    ...ownerResponses,
  },
});

export const removeCook = createRoute({
  method: "delete",
  "x-access": "owner",
  "x-effect": "destroy",
  path: "/admin/cooks/{id}",
  operationId: "remove_cook",
  summary: "Remove a cook",
  description:
    "The owner removes any cook, with its observations; its reports stay. A cook deletes their own cook with delete_cook. " +
    "Only sudo.food's owner can do this.",
  request: { params: z.object({ id: cookId }) },
  responses: { 204: { description: "Removed." }, 400: errorResponse("The id is not a UUID."), 404: errorResponse("No cook has that id."), ...ownerResponses },
});

// The owner's grants (0041): limitless skips an account's own caps and the per-minute limits; the pool
// pass, held with limitless, also skips the pools for everyone. Each acts only with confirm: true;
// without it the answer is what would change, for the owner to confirm (an MCP client that shows
// forms asks in one).
type GrantKind = "limitless" | "pool_pass";
const grantBody = z.object({
  account_id: z.uuid({ error: "account_id is the account's id, a UUID: the person's me gives it." }),
  confirm: z.boolean().optional().openapi({ description: "true to act. Without it nothing changes, and the answer says what would." }),
});
const grantAnswer = z
  .object({
    account_id: z.uuid().optional(),
    handle: z.string().nullable().optional(),
    grant: z.enum(["limitless", "pool_pass"]).optional(),
    granted: z.boolean().optional().openapi({ description: "Whether the account holds the grant now." }),
    confirm_needed: z.literal(true).optional().openapi({ description: "Present when nothing changed: confirm with the owner, then send confirm: true." }),
    message: z.string().optional().openapi({ description: "What would change, to ask the owner; or, when done is false, why nothing changed." }),
    done: z.literal(false).optional().openapi({ description: "Present when the owner declined or closed the form: nothing changed." }),
  })
  .openapi("GrantAnswer");
const noAccount = "No account has that id.";
const grantRoute = (operationId: string, path: string, summary: string, description: string) =>
  createRoute({
    ...ownerWrite,
    path,
    operationId,
    summary,
    description: `${description} Send confirm: true to act; without it nothing changes. Only sudo.food's owner can do this.`,
    request: { body: { required: true, content: { "application/json": { schema: grantBody } } } },
    responses: {
      200: { description: "Done, or what would change.", content: { "application/json": { schema: grantAnswer } } },
      400: errorResponse("account_id is not a UUID."),
      404: errorResponse("No account has that id, or it has no such grant."),
      409: errorResponse("A pool pass needs limitless first."),
      ...ownerResponses,
    },
  });
export const addExemption = grantRoute("add_exemption", "/admin/grants/limitless", "Make an account limitless",
  "The account skips its own daily and hourly caps and the per-minute limits; the pools for everyone and the storage ceiling still apply.");
export const removeExemption = grantRoute("remove_exemption", "/admin/grants/limitless/removal", "Take limitless back",
  "The account is held to its own caps again; its pool pass goes too.");
export const addPoolPass = grantRoute("add_pool_pass", "/admin/grants/pool-pass", "Give a limitless account the pool pass",
  "The account also skips the daily pools for everyone; only the storage ceiling still applies. It must be limitless first.");
export const removePoolPass = grantRoute("remove_pool_pass", "/admin/grants/pool-pass/removal", "Take the pool pass back",
  "The account counts against the daily pools for everyone again.");

const limitlessFirst = "Make the account limitless first.";
const noSuchGrant = "That account has no such grant.";
const grantWords: Record<GrantKind, { add: string; remove: string }> = {
  limitless: { add: "Make %s limitless? They skip their own daily caps and the per-minute limits.", remove: "Take limitless back from %s?" },
  pool_pass: { add: "Give %s the pool pass? They skip the daily pools for everyone.", remove: "Take the pool pass back from %s?" },
};

async function rpc<T>(env: Env, fn: string, args: Record<string, unknown>): Promise<T> {
  const res = await privileged(env, `/rpc/${fn}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) });
  if (!res.ok) throw new Error(`${fn} answered ${res.status}`);
  return (await res.json()) as T;
}

async function changeGrant(env: Env, body: z.infer<typeof grantBody>, kind: GrantKind, add: boolean) {
  const account = await rpc<{ id: string; handle: string | null; grants: GrantKind[] } | null>(env, "admin_account", { account: body.account_id });
  if (account === null) throw new ApiError(404, "not-found", noAccount);
  const named = account.handle ?? "this account";
  // Refuse what cannot happen before the owner is asked to confirm it.
  if (add && kind === "pool_pass" && !account.grants.includes("limitless")) throw new ApiError(409, "conflict", limitlessFirst);
  if (!add && !account.grants.includes(kind)) throw new ApiError(404, "not-found", noSuchGrant);
  if (body.confirm !== true) {
    let words = grantWords[kind][add ? "add" : "remove"].replace("%s", named);
    if (!add && kind === "limitless" && account.grants.includes("pool_pass")) words += " Their pool pass goes too.";
    return { confirm_needed: true as const, message: words, account_id: account.id, handle: account.handle };
  }
  const answer = await rpc<string>(env, add ? "admin_add_grant" : "admin_remove_grant", { account: account.id, kind });
  if (answer === "no-account") throw new ApiError(404, "not-found", noAccount);
  if (answer === "needs-limitless") throw new ApiError(409, "conflict", limitlessFirst);
  if (answer === "not-granted") throw new ApiError(404, "not-found", noSuchGrant);
  // Other isolates keep their answer up to a minute (src/limits.ts).
  resetExemptions();
  return { account_id: account.id, handle: account.handle, grant: kind, granted: add };
}

const recipeSlug = z.string().regex(slug, { error: "id is the recipe's id, as list_recipes gives it." }).openapi({ param: { name: "id", in: "path" } });
const confirmOnly = z.object({ confirm: z.boolean().optional().openapi({ description: "true to act. Without it nothing changes, and the answer says what would." }) });
const takeDownAnswer = z
  .object({
    id: z.string().optional(),
    title: z.string().optional(),
    status: z.enum(["published", "taken_down"]).optional().openapi({ description: "The recipe's status now." }),
    confirm_needed: z.literal(true).optional().openapi({ description: "Present when nothing changed: confirm with the owner, then send confirm: true." }),
    message: z.string().optional().openapi({ description: "What would change, to ask the owner; or, when done is false, why nothing changed." }),
    done: z.literal(false).optional().openapi({ description: "Present when the owner declined or closed the form: nothing changed." }),
  })
  .openapi("TakeDownAnswer");
const takeDownRoute = (operationId: string, path: string, summary: string, description: string) =>
  createRoute({
    ...ownerWrite,
    path,
    operationId,
    summary,
    description: `${description} Send confirm: true to act; without it nothing changes. Only sudo.food's owner can do this.`,
    request: { params: z.object({ id: recipeSlug }), body: { required: true, content: { "application/json": { schema: confirmOnly } } } },
    responses: {
      200: { description: "Done, or what would change.", content: { "application/json": { schema: takeDownAnswer } } },
      400: errorResponse("The id is not a recipe id."),
      404: errorResponse("No recipe has that id."),
      409: errorResponse("The recipe is not live, or not taken down."),
      ...ownerResponses,
    },
  });
export const takeDownRecipe = takeDownRoute("take_down_recipe", "/admin/recipes/{id}/take-down", "Take a live recipe down",
  "Nobody but its author sees the recipe then: it leaves every list, search and page, and its 👍 stop counting.");
export const restoreRecipe = takeDownRoute("restore_recipe", "/admin/recipes/{id}/restore", "Put a taken-down recipe back", "The recipe is live again.");

// A taken-down recipe leaves this data centre's edge at once: its API reads, its page and its done cooks.
// Other data centres, and lists, keep their copy up to its time: a minute for the API, five for a page.
async function forgetRecipeAtEdge(env: Env, id: string) {
  const { api, site } = readHosts(env);
  const [current] = await readRows<{ current_version: number | null }>(byLink(env), `/recipes?select=current_version&id=eq.${id}`);
  const versions = Array.from({ length: current?.current_version ?? 0 }, (_, n) => `/recipes/${id}/versions/${n + 1}`);
  const keys = [...[`/recipes/${id}`, `/recipes/${id}/versions`, ...versions].map((path) => new URL(path, api).href), `${site}/recipes/${id}`];
  // The policy already refuses fresh reads; this clears cached copies, of the first 1000 cooks. Any past
  // them leave within their minute.
  const done = await readRows<{ id: string }>(byLink(env), `/cooks?select=id&recipe_id=eq.${id}&status=eq.done&order=updated_at.desc&limit=1000`);
  await Promise.all([...keys.map((key) => caches.default.delete(new Request(key))), ...done.map((cook) => forgetAtEdge(api, cook.id))]);
}

async function changeLive(env: Env, id: string, confirm: boolean | undefined, down: boolean) {
  const [recipe] = await readRows<{ id: string; status: string; title: string }>(byLink(env), `/recipes_current?select=id,status,title&id=eq.${id}`);
  if (recipe === undefined) throw new ApiError(404, "not-found", "No recipe has that id.");
  if (down && recipe.status !== "published") throw new ApiError(409, "conflict", "That recipe is not live.");
  if (!down && recipe.status !== "taken_down") throw new ApiError(409, "conflict", "That recipe is not taken down.");
  if (confirm !== true) {
    const message = down
      ? `Take "${recipe.title}" down? Nobody but its author sees it then.`
      : `Put "${recipe.title}" back live? Its author may have changed it while it was down.`;
    return { confirm_needed: true as const, message, id: recipe.id, title: recipe.title };
  }
  await rpc<string>(env, down ? "admin_take_down" : "admin_restore", { recipe: recipe.id });
  await forgetRecipeAtEdge(env, recipe.id);
  return { id: recipe.id, title: recipe.title, status: down ? ("taken_down" as const) : ("published" as const) };
}

// The owner credits a library recipe, or one they wrote that does not yet read as theirs, to their own
// account (0052, 0054): the account is the owner's sign-in, never one the request names, so the body
// refuses any other key.
const creditAnswer = z
  .object({
    id: z.string().optional(),
    title: z.string().optional(),
    author_id: z.uuid().optional().openapi({ description: "The owner's account id: the recipe's author now." }),
    written_by_cook: z.literal(true).optional().openapi({ description: "The recipe reads as its author's words now." }),
    confirm_needed: z.literal(true).optional().openapi({ description: "Present when nothing changed: confirm with the owner, then send confirm: true." }),
    message: z.string().optional().openapi({ description: "What would change, to ask the owner; or, when done is false, why nothing changed." }),
    done: z.literal(false).optional().openapi({ description: "Present when the owner declined or closed the form: nothing changed." }),
  })
  .openapi("CreditAnswer");
export const creditRecipe = createRoute({
  ...ownerWrite,
  path: "/admin/recipes/{id}/credit",
  operationId: "credit_recipe",
  summary: "Credit a library recipe to the owner",
  description:
    "Makes the owner the author of a library recipe, one with no author that no cook wrote, or of one the owner wrote that does not yet read as theirs: it reads as the owner's own then, with their handle, and they edit it as its author. " +
    "Its address, versions, photos and status stay. It credits only the owner's own account. " +
    "Send confirm: true to act; without it nothing changes. Only sudo.food's owner can do this.",
  request: { params: z.object({ id: recipeSlug }), body: { required: true, content: { "application/json": { schema: confirmOnly.strict() } } } },
  responses: {
    200: { description: "Done, or what would change.", content: { "application/json": { schema: creditAnswer } } },
    400: errorResponse("The id is not a recipe id, or the body holds more than confirm."),
    404: errorResponse("No recipe has that id."),
    409: errorResponse("The recipe already has an author."),
    ...ownerResponses,
  },
});

const authored = "That recipe already has an author.";
async function credit(env: Env, ownerAccount: string, id: string, confirm: boolean | undefined) {
  const [recipe] = await readRows<{ id: string; title: string; author_id: string | null; written_by_cook: boolean }>(
    byLink(env),
    `/recipes_current?select=id,title,author_id,written_by_cook&id=eq.${id}`,
  );
  if (recipe === undefined) throw new ApiError(404, "not-found", "No recipe has that id.");
  // A cook's recipe keeps written_by_cook after their account is gone and its author_id went null.
  if (recipe.written_by_cook || (recipe.author_id !== null && recipe.author_id !== ownerAccount)) throw new ApiError(409, "conflict", authored);
  if (confirm !== true) {
    const message = `Credit "${recipe.title}" to your own account? It reads as yours then, with your handle.`;
    return { confirm_needed: true as const, message, id: recipe.id, title: recipe.title };
  }
  const answer = await rpc<string>(env, "admin_credit", { recipe: recipe.id, owner: ownerAccount });
  if (answer === "authored") throw new ApiError(409, "conflict", authored);
  if (answer === "no-recipe") throw new ApiError(404, "not-found", "No recipe has that id.");
  if (answer !== "ok") throw new Error(`admin_credit answered ${answer}`);
  await forgetRecipeAtEdge(env, recipe.id);
  return { id: recipe.id, title: recipe.title, author_id: ownerAccount, written_by_cook: true as const };
}

export const ownerRoutes = [listDrafts, publishDraft, rejectDraft, listReports, listActivity, hideCookRoute, removeCook, addExemption, removeExemption, addPoolPass, removePoolPass, takeDownRecipe, restoreRecipe, creditRecipe];

// A technique or equipment draft has no version; publish and reject read it as 0.
function draftNamed(body: { kind: "recipe" | "technique" | "equipment"; id: string; version: number | null }) {
  if (body.kind === "recipe" && body.version === null) throw new ApiError(400, "bad-request", "version is required for a recipe draft, as list_drafts gives it.");
  return { kind: body.kind, id: body.id, version: body.version ?? 0 };
}

export function addOwnerRoutes(app: OpenAPIHono<ApiEnv>) {
  return app
    .openapi(listDrafts, async (c) => {
      const items = (await drafts(c.env)).map((draft) => ({
        kind: draft.kind,
        id: draft.id,
        version: draft.version,
        slug: suggestedSlug(draft),
        sha256: draft.sha256,
        title: draftTitle(draft),
        content: draft.content,
        created_at: draft.created_at,
      }));
      return c.json(listItems(items, sortedBy(c.req.valid("query"), "created_at"), draftList), 200);
    })
    .openapi(publishDraft, async (c) => {
      const body = c.req.valid("json");
      const draft = draftNamed(body);
      const refused = await publish(c.env, { ...draft, sha256: body.sha256, slug: body.slug });
      if (refused) throw new ApiError(refused.status, refused.status === 404 ? "not-found" : refused.status === 409 ? "conflict" : "unprocessable", refused.message);
      return c.json({ kind: draft.kind, id: body.slug, status: "published" as const }, 200);
    })
    .openapi(rejectDraft, async (c) => {
      const draft = draftNamed(c.req.valid("json"));
      await reject(c.env, draft);
      return c.json({ kind: draft.kind, id: draft.id, status: "rejected" as const }, 200);
    })
    .openapi(listReports, async (c) => {
      const items = (await reports(c.env)).map((report) => ({
        id: report.id,
        cook_id: report.cook_id,
        reason: report.reason,
        created_at: report.created_at,
        handle: report.cooks?.handle ?? null,
        title: report.cooks?.title ?? null,
        status: report.cooks?.status ?? null,
        hidden: report.cooks?.hidden ?? null,
      }));
      return c.json(listItems(items, sortedBy(c.req.valid("query"), "-created_at"), reportList), 200);
    })
    .openapi(listActivity, async (c) => {
      const query = sortedBy(c.req.valid("query"), "-at");
      const rows = await listRows<Record<string, unknown>>(await privileged(c.env, `/admin_activity?${listParams(query, activityList, {})}`));
      return c.json(listPage(rows, query, activityList) as z.infer<ReturnType<typeof listSchema<typeof activitySchema>>>, 200);
    })
    .openapi(hideCookRoute, async (c) => {
      const { id } = c.req.valid("param");
      if (!(await hideCook(c.env, id))) throw new ApiError(404, "not-found", noSuchCook);
      await forgetAtEdge(readHosts(c.env).api, id);
      return c.json({ id, hidden: true as const }, 200);
    })
    .openapi(removeCook, async (c) => {
      const { id } = c.req.valid("param");
      if (!(await deleteCook(c.env, id))) throw new ApiError(404, "not-found", noSuchCook);
      await forgetAtEdge(readHosts(c.env).api, id);
      return c.body(null, 204);
    })
    .openapi(addExemption, async (c) => c.json(await changeGrant(c.env, c.req.valid("json"), "limitless", true), 200))
    .openapi(removeExemption, async (c) => c.json(await changeGrant(c.env, c.req.valid("json"), "limitless", false), 200))
    .openapi(addPoolPass, async (c) => c.json(await changeGrant(c.env, c.req.valid("json"), "pool_pass", true), 200))
    .openapi(removePoolPass, async (c) => c.json(await changeGrant(c.env, c.req.valid("json"), "pool_pass", false), 200))
    .openapi(takeDownRecipe, async (c) => c.json(await changeLive(c.env, c.req.valid("param").id, c.req.valid("json").confirm, true), 200))
    .openapi(restoreRecipe, async (c) => c.json(await changeLive(c.env, c.req.valid("param").id, c.req.valid("json").confirm, false), 200))
    .openapi(creditRecipe, async (c) => c.json(await credit(c.env, c.get("cook").userId, c.req.valid("param").id, c.req.valid("json").confirm), 200));
}
