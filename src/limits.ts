// Rate limits. Writes: hourly and daily per cook, and daily pools for everyone, all enforced by the
// database (migration 0007, limits in private.settings), which this file turns into answers.
// Reads, pages, their files and web forms: per minute with Cloudflare's rate-limit bindings
// (wrangler.jsonc), keyed by the cook with a checked sign-in, else by the network address. Photos: UPLOADS_PER_DAY (wrangler.jsonc).
import type { MiddlewareHandler } from "hono";
import { ApiError, unavailable } from "./api/errors.ts";
import { authenticate } from "./auth/verify.ts";
import { privileged } from "./store/privileged.ts";

export const networkMessage = "Too many requests from your network. Try again in a minute.";
export const cookReadMessage = "Too many requests from your account in the last minute. Try again in a minute.";
export const readLimitMessage = (cookId: string | undefined) => (cookId === undefined ? networkMessage : cookReadMessage);
export const breatherMessage = "sudo.food is taking a breather. Try again tomorrow.";

// The most JSON-RPC messages /mcp takes in one POST: each counts against the minute's reads.
export const maxBatch = 20;
export const batchMessage = `Send at most ${maxBatch} calls in one batch.`;

// The address is only a key of the binding's counter at the edge; it is never stored.
// Cloudflare sets CF-Connecting-IP on every request from outside, so a request without it comes from
// inside the Worker (an MCP tool calling the API in-process) and was counted where it came in.
async function allowed(limiter: RateLimit, request: Request, cookId: string | undefined, calls: number): Promise<boolean> {
  const address = request.headers.get("cf-connecting-ip");
  if (!address || calls === 0) return true;
  // The binding takes a call while the count is below its limit, whatever the call's delta, so a
  // delta larger than a batch may be is never sent.
  if (calls > maxBatch) return false;
  return (await limiter.limit({ key: cookId === undefined ? address : `cook:${cookId}`, delta: calls })).success;
}

// Reads per minute: a signed-in cook's count is their own, so cooks behind one address never share it.
export const readAllowed = (env: Env, request: Request, cookId: string | undefined, calls = 1) =>
  allowed(env.READ_LIMIT, request, cookId, calls);

export const formAllowed = (env: Env, request: Request) => allowed(env.FORM_LIMIT, request, undefined, 1);

// A page's files (scripts, styles, fonts, recipe photos): one page view loads several, so they have a
// higher limit of their own. A cook's photo is a read: each one not in the cache is Supabase egress.
export const assetAllowed = (env: Env, request: Request, cookId: string | undefined) => allowed(env.ASSET_LIMIT, request, cookId, 1);

// Public REST reads. A token, when sent, only decides whose count this is; a bad one counts as none.
export const readLimit: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  const authorization = c.req.header("authorization");
  const access = authorization === undefined ? undefined : await authenticate(authorization, c.env, false);
  const cookId = access && "cook" in access ? access.cook.userId : undefined;
  if (!(await readAllowed(c.env, c.req.raw, cookId))) throw new ApiError(429, "rate_limited", readLimitMessage(cookId));
  return next();
};

// The database's refusal of a write, as PostgREST answers it (a PTxxx error): the cook's own limits,
// in the database's words, or a daily pool for everyone.
export async function writeRefusal(res: Response): Promise<ApiError | undefined> {
  if (res.status !== 429 && res.status !== 503) return undefined;
  const { code, message } = (await res
    .clone()
    .json()
    .catch(() => ({}))) as { code?: string; message?: string };
  if (code === "PT429" && message) return new ApiError(429, "rate_limited", message);
  if (code !== "PT503") return undefined;
  console.error("daily cap: a public write was refused; a daily pool in private.settings is reached");
  return new ApiError(503, "daily_limit", breatherMessage);
}

// Whether a photo may be added to this log now: the day's uploads for everyone, then the cook's shares.
export async function uploadRefusal(env: Env, logId: string): Promise<{ status: 429 | 503; message: string } | undefined> {
  let res: Response;
  try {
    res = await privileged(env, "/rpc/upload_refusal", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ log: logId, uploads_per_day: Number(env.UPLOADS_PER_DAY) }),
    });
  } catch (err) {
    console.error("uploads: the database did not answer", err);
    throw unavailable();
  }
  if (!res.ok) {
    console.error("uploads: the database answered", res.status, await res.text());
    throw unavailable();
  }
  const { code, message } = (await res.json()) as { code: string | null; message: string | null };
  if (code === "PT429" && message) return { status: 429, message };
  if (code !== "PT503") return undefined;
  console.error("daily cap: a photo upload was refused; UPLOADS_PER_DAY or limit_public_writes_per_day is reached");
  return { status: 503, message: breatherMessage };
}
