// Rate limits. Writes: hourly and daily per cook, daily pools for everyone and a storage ceiling, all
// enforced by the database (migrations 0007 and 0018, limits in private.settings), which this file
// turns into answers.
// Reads, pages, their files, web forms and a cook's MCP tool calls: per minute with Cloudflare's
// rate-limit bindings (wrangler.jsonc), keyed by the cook with a checked sign-in, else by the network address.
import type { Context, MiddlewareHandler } from "hono";
import { ApiError } from "./api/errors.ts";
import { authenticate } from "./auth/verify.ts";
import { privileged } from "./store/privileged.ts";

export const networkMessage = "Too many requests from your network. Try again in a minute.";
export const cookReadMessage = "Too many requests from your account in the last minute. Try again in a minute.";
export const readLimitMessage = (cookId: string | undefined) => (cookId === undefined ? networkMessage : cookReadMessage);
// The database's words for an account's daily cap (migrations 0007 and 0021); it resets at midnight UTC,
// so an agent that retries now gains nothing.
export const accountDailyMessage = "You've reached today's limit for your account. Try again tomorrow.";
export const breatherMessage = "sudo.food is taking a breather. Try again tomorrow.";

// The most JSON-RPC messages /mcp takes in one POST: each counts against the minute's reads.
export const maxBatch = 20;
export const batchMessage = `Send at most ${maxBatch} calls in one batch.`;

// The address of a request from outside, or undefined for one from inside: Cloudflare sets CF-Connecting-IP
// on every request from outside, so a request without it comes from the Worker itself (an MCP tool calling
// the API in-process). The image service fetches an original back as loopback, through its proxy: the
// visitor's own request for the size was counted where it came in. No outside request carries loopback.
export function outsideAddress(request: Request): string | undefined {
  const address = request.headers.get("cf-connecting-ip") ?? undefined;
  const resizing = address === "127.0.0.1" && (request.headers.get("via") ?? "").includes("image-resizing-proxy");
  return resizing ? undefined : address;
}

// The address is only a key of the binding's counter at the edge; it is never stored.
async function allowed(env: Env, limiter: RateLimit, request: Request, cookId: string | undefined, calls: number): Promise<boolean> {
  const address = outsideAddress(request);
  if (!address || calls === 0) return true;
  // The binding takes a call while the count is below its limit, whatever the call's delta, so a
  // delta larger than a batch may be is never sent.
  if (calls > maxBatch) return false;
  if (cookId !== undefined && (await isExempt(env, cookId))) return true;
  return (await limiter.limit({ key: cookId === undefined ? address : `cook:${cookId}`, delta: calls })).success;
}

// The accounts the owner made limitless (0041) skip the per-minute limits. Each isolate keeps an answer
// for a minute; a lookup that fails counts as not exempt, so a broken lookup never lifts a limit.
const exemptFor = 60_000;
let exemptions = new Map<string, { exempt: boolean; until: number }>();

export const resetExemptions = () => {
  exemptions = new Map();
};

export async function isExempt(env: Env, cookId: string): Promise<boolean> {
  const known = exemptions.get(cookId);
  if (known && known.until > Date.now()) return known.exempt;
  let exempt = false;
  try {
    const res = await privileged(env, "/rpc/rate_exempt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ account: cookId }),
    });
    if (res.ok) exempt = (await res.json()) === true;
    else await res.body?.cancel();
  } catch (err) {
    console.error("limits: the exemption lookup failed", err instanceof Error ? err.message : err);
  }
  exemptions.set(cookId, { exempt, until: Date.now() + exemptFor });
  return exempt;
}

// Reads per minute: a signed-in cook's count is their own, so cooks behind one address never share it.
export const readAllowed = (env: Env, request: Request, cookId: string | undefined, calls = 1) =>
  allowed(env, env.READ_LIMIT, request, cookId, calls);

// Calls to a cook's or the owner's MCP tools per minute, per cook, apart from reads: each writes an
// activity row, so they need a limit, and cooking and reading never spend each other's.
export const cookCallsAllowed = (env: Env, request: Request, cookId: string, calls: number) => allowed(env, env.COOK_LIMIT, request, cookId, calls);

// REST reads with no sign-in have a lower limit of their own, per address, and so do the recipes page
// and its data when the edge keeps no answer for them. Other pages, a recipes page the edge keeps, and
// /mcp keep readAllowed's, so people behind one address still load the site.
const anonymousReadAllowed = (env: Env, request: Request) => allowed(env, env.ANON_READ_LIMIT, request, undefined, 1);

// Anonymous reads share a pool for the day, so they cannot use up the Free plan's 100,000 requests
// and leave signed-in cooks none (a refusal inside the Worker costs a request too). The database
// keeps the count (limit_anonymous_reads_daily); this isolate asks once for every 50 reads, after the
// answer, and once refused answers false until the next UTC midnight. A call that fails leaves the
// day open: the pool is a backstop, and a reader never waits on it.
const anonymousBatch = 50;
let anonymousUncounted = 0;
let anonymousClosedUntil = 0;

export const resetAnonymousReads = () => {
  anonymousUncounted = 0;
  anonymousClosedUntil = 0;
};

async function countAnonymousReads(env: Env, reads: number): Promise<void> {
  try {
    const res = await privileged(env, "/rpc/count_anonymous_reads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ n: reads }),
    });
    if (!res.ok) {
      console.error(`anonymous reads: the database answered ${res.status} to the daily count`);
      await res.body?.cancel();
      return;
    }
    if ((await res.json()) === false) {
      const now = new Date();
      anonymousClosedUntil = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
      console.error("daily cap: anonymous reads are refused until midnight UTC; limit_anonymous_reads_daily in private.settings is reached");
    }
  } catch {
    console.error("anonymous reads: the daily count failed");
  }
}

// Called for each anonymous read that the minute's limit allowed. False: the day's pool is empty.
// The count starts again before the batch is sent, so a send that fails never adds its reads to the next.
export async function anonymousDayOpen(env: Env, waitUntil: (promise: Promise<unknown>) => void): Promise<boolean> {
  if (Date.now() < anonymousClosedUntil) return false;
  if (++anonymousUncounted >= anonymousBatch) {
    const reads = anonymousUncounted;
    anonymousUncounted = 0;
    waitUntil(countAnonymousReads(env, reads));
  }
  return true;
}

export const formAllowed = (env: Env, request: Request) => allowed(env, env.FORM_LIMIT, request, undefined, 1);

// A page's files (scripts, styles, fonts, recipe photos, a shared photo on the API): one page view loads
// several, so they have a higher limit of their own, and never draw on the anonymous day's pool.
export const assetAllowed = (env: Env, request: Request, cookId: string | undefined) => allowed(env, env.ASSET_LIMIT, request, cookId, 1);

// A public read's refusal, if any: the minute's reads of the cook, or with no sign-in of the address
// under the anonymous limit, then the day's pool. A read from inside (no outside address)
// was counted where it came in and has no execution context of its own, so it never reaches the pool.
export async function publicReadRefusal<E extends { Bindings: Env }>(c: Context<E>, cookId: string | undefined): Promise<ApiError | undefined> {
  const within = cookId === undefined ? await anonymousReadAllowed(c.env, c.req.raw) : await readAllowed(c.env, c.req.raw, cookId);
  if (!within) return new ApiError(429, "rate-limited", readLimitMessage(cookId));
  const outside = outsideAddress(c.req.raw) !== undefined;
  if (cookId === undefined && outside && !(await anonymousDayOpen(c.env, (promise) => c.executionCtx.waitUntil(promise)))) {
    return new ApiError(503, "daily-limit", breatherMessage);
  }
  return undefined;
}

// Public REST reads. A token, when sent, only decides whose count this is; a bad one counts as none.
export async function restReadRefusal<E extends { Bindings: Env }>(c: Context<E>): Promise<ApiError | undefined> {
  const authorization = c.req.header("authorization");
  const access = authorization === undefined ? undefined : await authenticate(authorization, c.env, false);
  return publicReadRefusal(c, access && "cook" in access ? access.cook.userId : undefined);
}

export const readLimit: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  const refusal = await restReadRefusal(c);
  if (refusal) throw refusal;
  return next();
};

// The database's refusal of a write, as PostgREST answers it (a PTxxx error): the cook's own limits
// and the storage ceiling, in the database's words, or a daily pool for everyone.
export async function writeRefusal(res: Response): Promise<ApiError | undefined> {
  if (res.status !== 429 && res.status !== 503 && res.status !== 507) return undefined;
  const { code, message } = (await res
    .clone()
    .json()
    .catch(() => ({}))) as { code?: string; message?: string };
  if (code === "PT429" && message) return new ApiError(429, "rate-limited", message, message.startsWith(accountDailyMessage) ? { resets: "tomorrow" } : {});
  if (code === "PT507" && message) {
    console.error("storage ceiling: an upload was refused; stored files are over limit_storage_bytes in private.settings");
    return new ApiError(507, "storage-full", message);
  }
  if (code !== "PT503") return undefined;
  console.error("daily cap: a public write was refused; a daily pool in private.settings is reached");
  return new ApiError(503, "daily-limit", breatherMessage);
}
