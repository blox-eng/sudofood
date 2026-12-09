import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { api } from "./api/app.ts";
import { apiNotFound } from "./api/errors.ts";
import { metadataPaths, protectedResource } from "./auth/metadata.ts";
import { authPages } from "./auth/pages.ts";
import { readHosts } from "./config.ts";
import { assetAllowed, batchMessage, formAllowed, maxBatch, networkMessage, readAllowed, readLimitMessage } from "./limits.ts";
import { gate, isCookCall } from "./mcp/access.ts";
import { privileged, privilegedStorage } from "./store/privileged.ts";
import { rpcError, rpcMessages, sessionNotFound, startsSession, startWithInitialize, subjectHeader, unverified } from "./mcp/session-do.ts";
import { cookieCook } from "./auth/session.ts";
import { limitPage, notFoundPage, pageError, webPages } from "./web/pages.ts";

export { McpSession } from "./mcp/session-do.ts";

// The MCP endpoint: /mcp on the site, or the root of a host of its own.
async function mcpEndpoint(c: Context<{ Bindings: Env }>): Promise<Response> {
  const sessions = c.env.MCP_SESSION;
  const sessionId = c.req.header("mcp-session-id");
  // Server-to-client event streams would hold a Durable Object open while the assistant idles;
  // the SDK client takes 405 as "no stream" and gets its answers on the POST.
  if (c.req.method === "GET" || (sessionId === undefined && c.req.method !== "POST")) {
    if (!(await readAllowed(c.env, c.req.raw, undefined))) return rpcError(429, -32001, networkMessage);
    return c.body(null, 405, { allow: "POST" });
  }

  const messages = c.req.method === "POST" ? await rpcMessages(c.req.raw.clone()) : [];
  if (messages.length > maxBatch) return rpcError(400, ErrorCode.InvalidRequest, batchMessage);
  const forward = await gate(c.req.raw, messages, c.env);
  if (forward instanceof Response) return forward;
  // Every JSON-RPC message counts against the minute's reads, so a batch of N calls counts N: the
  // address's without a checked sign-in, the cook's own with one, where only cook tools are free.
  // A request with no message (closing a session) counts one.
  const subject = forward.headers.get(subjectHeader);
  const cookId = subject === null || subject === unverified ? undefined : subject;
  const reads =
    messages.length === 0 ? 1 : cookId === undefined ? messages.length : messages.filter((message) => !isCookCall(message)).length;
  if (!(await readAllowed(c.env, c.req.raw, cookId, reads))) {
    return rpcError(429, -32001, readLimitMessage(cookId));
  }

  if (sessionId === undefined) {
    if (!startsSession(messages)) return startWithInitialize();
    return sessions.get(sessions.newUniqueId()).fetch(forward);
  }

  let id: DurableObjectId;
  try {
    id = sessions.idFromString(sessionId);
  } catch {
    return sessionNotFound();
  }
  return sessions.get(id).fetch(forward);
}

const app = new Hono<{ Bindings: Env }>();

const apiPath = /^\/v1(\/|$)/;
// A page: a path whose last part has no extension, or an .html file. A cook's photo: /photos/<key>.
const sitePage = /(^|\/)[^./]*$|\.html$/;
const cookPhoto = /^\/photos\/[^/]+$/;

// Every GET that REST and MCP do not count themselves counts here, per minute: a page's files against
// ASSET_LIMIT, anything else (pages, cook photos, redirects, the 404 page) against READ_LIMIT.
async function getLimit(c: Context<{ Bindings: Env }>, path: string): Promise<Response | undefined> {
  const cookId = await cookieCook(c);
  const file = !sitePage.test(path) && !cookPhoto.test(path);
  const allowed = file ? await assetAllowed(c.env, c.req.raw, cookId) : await readAllowed(c.env, c.req.raw, cookId);
  return allowed ? undefined : limitPage(c, cookId);
}

// One Worker answers on up to three hosts (src/config.ts readHosts). With hosts of their own, REST
// answers only on its host, MCP only on its own, and the site sends /v1 and /mcp on with a 308, which
// keeps the method and is never handled here. Only the site serves the site's files. A host the Worker
// does not know is the site. Paths are matched as the router sees them, percent-decoded, so an encoded
// /v1 cannot slip past.
app.use(async (c, next) => {
  const hosts = readHosts(c.env);
  const api = new URL(hosts.api).origin;
  const mcp = new URL(hosts.mcp);
  const { origin, pathname, search } = new URL(c.req.url);
  const path = c.req.path;
  const ownApiHost = api !== hosts.site;
  const ownMcpHost = mcp.origin !== hosts.site;
  const toApi = apiPath.test(path) && (!ownApiHost || origin === api);
  const toMcp = ownMcpHost ? origin === mcp.origin && path === "/" : path === "/mcp";
  if ((c.req.method === "GET" || c.req.method === "HEAD") && !toApi && !toMcp) {
    const limited = await getLimit(c, path);
    if (limited) return limited;
  }

  if (ownMcpHost && origin === mcp.origin) {
    if (path === "/") return mcpEndpoint(c);
    if (path === metadataPaths[0] && c.req.method === "GET") return protectedResource(c);
    return c.text(`Not found. Assistants connect to ${mcp.href}`, 404);
  }
  if (ownApiHost && origin === api) return apiPath.test(path) ? next() : apiNotFound(c);
  if (ownApiHost && apiPath.test(path)) return c.redirect(`${api}${pathname}${search}`, 308);
  if (ownMcpHost && path === "/mcp") return c.redirect(mcp.href, 308);
  // The metadata names the MCP host's resource, so only that host serves it.
  if (ownMcpHost && metadataPaths.includes(path)) return notFoundPage(c);
  // The site's built files come first, as they would with no Worker in front of them.
  if (c.req.method === "GET" || c.req.method === "HEAD") {
    const asset = await c.env.ASSETS.fetch(c.req.raw);
    if (asset.status !== 404) return asset;
  }
  return next();
});
// The site's script reads cook logs from the API host: GET only, never with credentials.
app.use("/v1/*", (c, next) => cors({ origin: readHosts(c.env).site, allowMethods: ["GET"], allowHeaders: ["Accept"], maxAge: 600 })(c, next));
app.get("/health", (c) => c.json({ ok: true }));
// Every web form, signed in or not: sign-in, consent, photo upload, report and suggest.
app.on("POST", ["/auth/*", "/photos/*", "/forms/*"], async (c, next) =>
  (await formAllowed(c.env, c.req.raw)) ? next() : limitPage(c),
);
for (const path of metadataPaths) app.get(path, protectedResource);
app.route("/", authPages);
app.route("/", api);
app.route("/", webPages);
app.all("/mcp", mcpEndpoint);
app.onError(pageError);
app.notFound((c) => (apiPath.test(c.req.path) ? apiNotFound(c) : notFoundPage(c)));

// The daily cron. Its one query keeps the free Supabase project from pausing; the same call prunes the
// wrong-code counter and names stored photos that no cook log points at, which storage then removes.
// Any failure is logged and thrown, so Cloudflare marks the run failed.
async function upkeep(env: Env): Promise<void> {
  const maxPhotos = Number(env.PHOTOS_SWEPT_PER_RUN);
  if (!Number.isInteger(maxPhotos) || maxPhotos < 1) throw new Error("PHOTOS_SWEPT_PER_RUN must be a whole number above 0.");
  const res = await privileged(env, "/rpc/upkeep", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ max_photos: maxPhotos }),
  });
  if (!res.ok) throw new Error(`the database answered ${res.status}: ${await res.text()}`);
  const orphans = ((await res.json()) as { photo_key: string }[]).map((row) => row.photo_key);
  if (orphans.length === 0) return;
  const removed = await privilegedStorage(env, "/object/photos", {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prefixes: orphans }),
  });
  if (!removed.ok) throw new Error(`storage answered ${removed.status}: ${await removed.text()}`);
  // Storage answers with the objects it removed. Fewer means some stay; the next run names them again.
  const count = ((await removed.json()) as unknown[]).length;
  if (count < orphans.length) console.warn(`cron: storage removed ${count} of ${orphans.length} photos`);
}

export default {
  fetch: app.fetch,
  async scheduled(_controller, env) {
    try {
      await upkeep(env);
    } catch (err) {
      console.error("cron: the daily upkeep failed", err);
      throw err;
    }
  },
} satisfies ExportedHandler<Env>;
