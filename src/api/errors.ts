import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { readHosts } from "../config.ts";
import { ConvertError } from "../domain/convert.ts";
import { ServingsError } from "../domain/scale.ts";
import { MalformedRecipe } from "../domain/version.ts";
import { clip } from "../domain/text.ts";

export { clip };

// An RFC 9457 type slug, in hyphens: bad-request, not-found, sign-in-required.
export class ApiError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly slug: string,
    detail: string,
    readonly extra: Record<string, unknown> = {},
    readonly headers: Record<string, string> = {},
  ) {
    super(detail);
  }
}

export const problemType = (slug: string) => `https://sudo.food/problems/${slug}`;

const problemTitle = (slug: string) => slug.charAt(0).toUpperCase() + slug.slice(1).replaceAll("-", " ");

export const downMessage =
  "sudo.food is not answering. Try again in a few minutes; Cloudflare's status is at https://www.cloudflarestatus.com";

// The database did not answer, or answered with an error the request cannot fix.
export const unavailable = () => new ApiError(503, "unavailable", downMessage);

// save_cook_as_recipe takes no steps: the way through a stale step is to save, then rewrite it with
// update_recipe. Here, as MCP swaps the tool's name in it (src/mcp/renamed.ts) and loads before the routes.
export const rewriteAfterSave = "Ask the cook. To save it, call again with confirm: true, then rewrite them with update_recipe.";

// Before Storage's S3 key is set (src/config.ts, photosReady).
export const photosMessage = "Photos aren't switched on yet. Everything else works.";
export const photosNotReady = () => new ApiError(503, "photos-not-ready", photosMessage);

export const problemSchema = z
  .looseObject({
    type: z.url(),
    title: z.string(),
    status: z.int(),
    detail: z.string(),
    resets: z.literal("tomorrow").optional().openapi({ description: "Present on a 429 that a retry cannot fix today: the limit resets tomorrow, so stop and try again then." }),
  })
  .openapi("Problem", {
    description: "An RFC 9457 problem. The last segment of type names the problem; detail says what to do.",
    example: {
      type: problemType("not-found"),
      title: "Not found",
      status: 404,
      detail: "No recipe 'porchetto'. Did you mean 'porchetta'?",
    },
  });

export const errorResponse = (description: string) => ({
  description,
  content: { "application/problem+json": { schema: problemSchema } },
});

export const serverErrorResponse = errorResponse("sudo.food failed to answer. Try again in a few minutes.");

export const networkLimitResponse = errorResponse(
  "Too many requests in the last minute: from this network address without a sign-in, or from this account with one. Try again in a minute.",
);

function problemJson(
  c: Context,
  status: ContentfulStatusCode,
  slug: string,
  detail: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  const body = { ...extra, type: problemType(slug), title: problemTitle(slug), status, detail };
  return c.body(JSON.stringify(body), status, { ...headers, "content-type": "application/problem+json" });
}

export function onError(err: Error, c: Context) {
  if (err instanceof ApiError) return problemJson(c, err.status, err.slug, err.message, err.extra, err.headers);
  if (err instanceof ServingsError) return problemJson(c, 400, "bad-request", err.message);
  if (err instanceof MalformedRecipe) {
    console.error("a published recipe is malformed:", err.message);
    return problemJson(c, 422, "recipe-malformed", "This recipe cannot be cooked: its published text is not valid. Try another recipe.");
  }
  if (err instanceof ConvertError) return problemJson(c, 422, "cannot-convert", err.message);
  if (err instanceof HTTPException && err.message.startsWith("Malformed JSON")) {
    return problemJson(c, 400, "bad-request", "The request body is not valid JSON.");
  }
  if (err instanceof HTTPException && err.status === 415) {
    return problemJson(c, 415, "unsupported-media-type", "Send the body as JSON, with Content-Type: application/json.");
  }
  console.error(err);
  return problemJson(c, 500, "internal", "Something went wrong on sudo.food. Try again in a few minutes.");
}

export function apiNotFound(c: Context<{ Bindings: Env }>) {
  return problemJson(c, 404, "not-found", `No API path '${clip(c.req.path)}'. See the operations at ${readHosts(c.env).api}/openapi.json.`);
}

// Every field carries its own plain-words message, so the first issue is the answer.
export function validationHook(result: { success: true } | { success: false; error: z.ZodError }, c: Context) {
  if (!result.success) return problemJson(c, 400, "bad-request", result.error.issues[0]?.message ?? "That request is not valid.");
}

// A query that names the keys it takes when it gets one it doesn't. The unknown key is never repeated:
// it may be where the cook is (?42.69,23.32=1 or ?x42.69=1).
export function strictQuery<Shape extends z.ZodRawShape>(shape: Shape) {
  const allowed = Object.keys(shape).join(", ");
  return z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== "unrecognized_keys") return undefined;
      const noun = issue.keys.length === 1 ? "parameter" : "parameters";
      return `Unknown query ${noun}. This operation takes: ${allowed}.`;
    },
  });
}
