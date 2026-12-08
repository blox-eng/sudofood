import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { readConfig } from "../config.ts";
import { ConvertError } from "../domain/convert.ts";
import { ServingsError } from "../domain/scale.ts";
import { CookError } from "../domain/session.ts";
import { clip } from "../domain/text.ts";

export { clip };

const errorCodes = [
  "bad_request",
  "not_found",
  "cannot_convert",
  "conflict",
  "session_expired",
  "rate_limited",
  "daily_limit",
  "sign_in_required",
  "sign_in_unavailable",
  "unavailable",
  "internal",
] as const;

export type ErrorCode = (typeof errorCodes)[number];

export class ApiError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: ErrorCode,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

export const downMessage =
  "sudo.food is not answering. Try again in a few minutes; Cloudflare's status is at https://www.cloudflarestatus.com";

// The database did not answer, or answered with an error the request cannot fix.
export const unavailable = () => new ApiError(503, "unavailable", downMessage);

export const errorSchema = z
  .object({ error: z.object({ code: z.enum(errorCodes), message: z.string() }) })
  .openapi("Error", {
    example: { error: { code: "not_found", message: "No recipe 'porchetto'. Did you mean 'porchetta'?" } },
  });

export const errorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: errorSchema } },
});

export const serverErrorResponse = errorResponse("sudo.food failed to answer. Try again in a few minutes.");

export const networkLimitResponse = errorResponse(
  "Too many requests in the last minute: from this network address without a sign-in, or from this account with one. Try again in a minute.",
);
export const writeLimitResponses = {
  429: errorResponse("The cook sent too many of these in the last hour. The message says how many, and when to try again."),
  503: errorResponse("Sign-in or the database is unavailable, or sudo.food reached its daily limit on public writes."),
};

function errorJson(c: Context, status: ContentfulStatusCode, code: ErrorCode, message: string, headers: Record<string, string> = {}) {
  return c.json({ error: { code, message } }, status, headers);
}

export function onError(err: Error, c: Context) {
  if (err instanceof ApiError) return errorJson(c, err.status, err.code, err.message, err.headers);
  if (err instanceof ServingsError) return errorJson(c, 400, "bad_request", err.message);
  if (err instanceof ConvertError) return errorJson(c, 422, "cannot_convert", err.message);
  if (err instanceof CookError) return errorJson(c, ...cookStatus[err.kind], err.message);
  if (err instanceof HTTPException && err.message.startsWith("Malformed JSON")) {
    return errorJson(c, 400, "bad_request", "The request body is not valid JSON.");
  }
  console.error(err);
  return errorJson(c, 500, "internal", "Something went wrong on sudo.food. Try again in a few minutes.");
}

const cookStatus: Record<CookError["kind"], [ContentfulStatusCode, ErrorCode]> = {
  not_found: [404, "not_found"],
  expired: [410, "session_expired"],
  no_question: [409, "conflict"],
  draft: [409, "conflict"],
  bad_answer: [400, "bad_request"],
  broken: [409, "conflict"],
};

export function apiNotFound(c: Context<{ Bindings: Env }>) {
  const origin = readConfig(c.env).publicOrigin;
  return errorJson(c, 404, "not_found", `No API path '${clip(c.req.path)}'. See the operations at ${origin}/v1/openapi.json.`);
}

// Every field carries its own plain-words message, so the first issue is the answer.
export function validationHook(result: { success: true } | { success: false; error: z.ZodError }, c: Context) {
  if (!result.success) return errorJson(c, 400, "bad_request", result.error.issues[0]?.message ?? "That request is not valid.");
}

// A query that names the keys it takes when it gets one it doesn't.
export function strictQuery<Shape extends z.ZodRawShape>(shape: Shape) {
  const allowed = Object.keys(shape).join(", ");
  return z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== "unrecognized_keys") return undefined;
      const names = issue.keys.map((key) => `'${clip(key)}'`).join(", ");
      const noun = issue.keys.length === 1 ? "parameter" : "parameters";
      return `Unknown query ${noun} ${names}. This operation takes: ${allowed}.`;
    },
  });
}
