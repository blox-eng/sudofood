import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { api } from "./api/app.ts";
import { apiNotFound } from "./api/errors.ts";
import { linkPages } from "./auth/link.ts";
import { metadataPaths, protectedResource } from "./auth/metadata.ts";
import { authPages } from "./auth/pages.ts";
import { photosReady, readHosts } from "./config.ts";
import { assetAllowed, formAllowed, readAllowed } from "./limits.ts";
import { mcpFetch } from "./mcp/http.ts";
import { photoPages } from "./photos/link.ts";
import { privileged } from "./store/privileged.ts";
import { storageFetch } from "./storage.ts";
import { cookieCook } from "./auth/session.ts";
import { limitPage, notFoundPage, pageError, webPages } from "./web/pages.ts";

const app = new Hono<{ Bindings: Env }>();

const apiPath = /^\/v1(\/|$)/;
// A page: a path whose last part has no extension, or an .html file.
const sitePage = /(^|\/)[^./]*$|\.html$/;

// Every GET that REST and MCP do not count themselves counts here, per minute: a page's files against
// ASSET_LIMIT, anything else (pages, redirects, the 404 page) against READ_LIMIT.
async function getLimit(c: Context<{ Bindings: Env }>, path: string): Promise<Response | undefined> {
  const cookId = await cookieCook(c);
  const file = !sitePage.test(path);
  const allowed = file ? await assetAllowed(c.env, c.req.raw, cookId) : await readAllowed(c.env, c.req.raw, cookId);
  return allowed ? undefined : limitPage(c, cookId);
}

// Browsers hold to https for a year on every host, subdomains included.
app.use(async (c, next) => {
  await next();
  c.header("strict-transport-security", "max-age=31536000; includeSubDomains");
});

// One Worker answers on up to three hosts (src/config.ts readHosts). With hosts of their own, REST
// answers only on its host, MCP only on its own, and the site sends /v1 and /mcp on with a 308, which
// keeps the method and is never handled here. Only the site serves the site's files. A host the Worker
// does not know is the site. Paths are matched as the router sees them, percent-decoded, so an encoded
// /v1 cannot slip past.
app.use(async (c, next) => {
  const hosts = readHosts(c.env);
  const api = new URL(hosts.api).origin;
  const mcp = new URL(hosts.mcp);
  const url = new URL(c.req.url);
  // mcp.sudo.food. is the same host as mcp.sudo.food.
  if (url.hostname.endsWith(".")) url.hostname = url.hostname.slice(0, -1);
  const { origin, pathname, search } = url;
  const path = c.req.path;
  const ownApiHost = api !== hosts.site;
  const ownMcpHost = mcp.origin !== hosts.site;
  const toApi = apiPath.test(path) && (!ownApiHost || origin === api);
  const toMcp = ownMcpHost ? origin === mcp.origin && path === "/" : path === "/mcp";
  if ((c.req.method === "GET" || c.req.method === "HEAD") && !toApi && !toMcp) {
    const limited = await getLimit(c, path);
    if (limited) return limited;
  }

  // A connector list or a browser tab asks the host it knows for its icon: each host answers with the site's.
  if (path === "/favicon.ico" && (c.req.method === "GET" || c.req.method === "HEAD")) {
    return c.env.ASSETS.fetch(new Request(new URL(path, hosts.site), c.req.raw));
  }
  if (ownMcpHost && origin === mcp.origin) {
    if (path === "/") return mcpFetch(c.req.raw, c.env, c.executionCtx);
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
// Pages on the site may read the API host: GET only, never with credentials.
app.use("/v1/*", (c, next) => cors({ origin: readHosts(c.env).site, allowMethods: ["GET"], allowHeaders: ["Accept"], maxAge: 600 })(c, next));
app.get("/health", (c) => c.json({ ok: true }));
// Every web form, signed in or not: sign-in, consent, the photo link and the report form.
for (const forms of ["/auth/*", "/photos/*", "/report/*"]) {
  app.on("POST", forms, async (c, next) => ((await formAllowed(c.env, c.req.raw)) ? next() : limitPage(c)));
}
for (const path of metadataPaths) app.get(path, protectedResource);
app.route("/", authPages);
app.route("/", linkPages);
app.route("/", photoPages);
app.route("/", api);
app.route("/", webPages);
// /mcp on the site, or the root of a host of its own (above).
app.all("/mcp", (c) => mcpFetch(c.req.raw, c.env, c.executionCtx));
app.onError(pageError);
app.notFound((c) => (apiPath.test(c.req.path) ? apiNotFound(c) : notFoundPage(c)));

// The hourly cron. Its query keeps the free Supabase project from pausing, prunes the wrong-code
// counter and the attachments still pending after an hour, and names the stored files no attachment
// needs, which it deletes here. Workers Free allows 50 subrequests a run: the query and 40 deletes.
// Any failure is logged and thrown, so Cloudflare marks the run failed.
const filesPerRun = 40;

async function upkeep(env: Env): Promise<void> {
  const res = await privileged(env, "/rpc/upkeep", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ max_files: filesPerRun }),
  });
  if (!res.ok) throw new Error(`the database answered ${res.status}: ${await res.text()}`);
  // Before photos are switched on, Storage holds nothing the Worker could delete.
  if (!photosReady(env)) return;
  for (const { key } of (await res.json()) as { key: string }[]) {
    const removed = await storageFetch(env, "DELETE", key);
    if (!removed.ok && removed.status !== 404) throw new Error(`Storage answered ${removed.status} to deleting ${key}`);
  }
}

export default {
  fetch: app.fetch,
  async scheduled(_controller, env) {
    try {
      await upkeep(env);
    } catch (err) {
      console.error("cron: the hourly upkeep failed", err);
      throw err;
    }
  },
} satisfies ExportedHandler<Env>;
