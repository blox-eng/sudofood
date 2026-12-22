import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { api } from "./api/app.ts";
import { apiNotFound, onError } from "./api/errors.ts";
import { linkPages } from "./auth/link.ts";
import { metadataPaths, protectedResource } from "./auth/metadata.ts";
import { authPages } from "./auth/pages.ts";
import { photosReady, readHosts } from "./config.ts";
import { assetAllowed, formAllowed, publicReadRefusal, readAllowed } from "./limits.ts";
import { mcpFetch } from "./mcp/http.ts";
import { photoPages } from "./photos/link.ts";
import { privileged } from "./store/privileged.ts";
import { storageFetch } from "./storage.ts";
import { cookieCook } from "./auth/session.ts";
import { homeResponse } from "./web/home.ts";
import { limitPage, notFoundPage, pageError, webPages } from "./web/pages.ts";
import { recipeResponse } from "./web/recipe.ts";
import { keptAtEdge, recipeIndexResponse, recipesResponse } from "./web/recipes.ts";
import { robots, sitemap } from "./web/sitemap.ts";
import { siteStats } from "./web/stats.ts";

const app = new Hono<{ Bindings: Env }>();

// A page: a path whose last part has no extension, or an .html file.
const sitePage = /(^|\/)[^./]*$|\.html$/;

// A recipe's page, with the slash a visitor may add. Any other path under /recipes/ is the 404 page.
const recipePath = /^\/recipes\/([a-z0-9]+(?:-[a-z0-9]+)*)(\/?)$/;

// The recipes page and its data, whatever the query: each answer is several database reads, as an API
// list is.
const recipeData: Record<string, (c: Context<{ Bindings: Env }>) => Promise<Response>> = {
  "/recipes": recipesResponse,
  "/recipes/index.json": recipeIndexResponse,
};

// Every GET that REST and MCP do not count themselves counts here, per minute: the recipes page and its
// data as a REST read (with no sign-in, ANON_READ_LIMIT and the day's pool), a page's files against
// ASSET_LIMIT, anything else (pages, redirects, the 404 page) against READ_LIMIT. A recipes page the
// edge keeps reads no database, so it is a page view, and people behind one address still browse.
async function getLimit(c: Context<{ Bindings: Env }>, path: string): Promise<Response | undefined> {
  const cookId = await cookieCook(c);
  const pageView = path === "/recipes" && (await keptAtEdge(c));
  if (Object.hasOwn(recipeData, path) && !pageView) {
    const refusal = await publicReadRefusal(c, cookId);
    if (!refusal) return undefined;
    if (refusal.status === 429) return limitPage(c, cookId);
    return path.endsWith(".json") ? onError(refusal, c) : pageError(refusal, c);
  }
  const file = !sitePage.test(path);
  const allowed = file ? await assetAllowed(c.env, c.req.raw, cookId) : await readAllowed(c.env, c.req.raw, cookId);
  return allowed ? undefined : limitPage(c, cookId);
}

// Browsers hold to https for a year on every host, subdomains included.
app.use(async (c, next) => {
  await next();
  c.header("strict-transport-security", "max-age=31536000; includeSubDomains");
});

// One Worker answers on up to three hosts (src/config.ts readHosts). REST answers only on its own host,
// at its root, and MCP only on its own when it has one; the site sends /mcp on with a 308 then, which
// keeps the method. Only the site serves the site's files. A host the Worker does not know is the site.
app.use(async (c, next) => {
  const hosts = readHosts(c.env);
  const api = new URL(hosts.api).origin;
  const mcp = new URL(hosts.mcp);
  const url = new URL(c.req.url);
  // mcp.sudo.food. is the same host as mcp.sudo.food.
  if (url.hostname.endsWith(".")) url.hostname = url.hostname.slice(0, -1);
  const { origin } = url;
  const path = c.req.path;
  const ownMcpHost = mcp.origin !== hosts.site;
  const toApi = origin === api;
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
  if (toApi) return restApp.fetch(c.req.raw, c.env, executionContext(c));
  if (ownMcpHost && path === "/mcp") return c.redirect(mcp.href, 308);
  // The metadata names the MCP host's resource, so only that host serves it.
  if (ownMcpHost && metadataPaths.includes(path)) return notFoundPage(c);
  // The landing page's totals, on the site only.
  if (path === "/stats.json" && (c.req.method === "GET" || c.req.method === "HEAD")) return siteStats(c);
  // The search engines' two files, on the site only: the sitemap joins the built pages and the recipes.
  if (path === "/sitemap.xml" && (c.req.method === "GET" || c.req.method === "HEAD")) return sitemap(c);
  if (path === "/robots.txt" && (c.req.method === "GET" || c.req.method === "HEAD")) return robots(c);
  if (Object.hasOwn(recipeData, path) && (c.req.method === "GET" || c.req.method === "HEAD")) return recipeData[path]!(c);
  if (path === "/" && (c.req.method === "GET" || c.req.method === "HEAD")) return homeResponse(c);
  // The site's built files come first, as they would with no Worker in front of them; the build makes
  // nothing at /recipes or under /recipes/, whose pages come from the database.
  if (c.req.method === "GET" || c.req.method === "HEAD") {
    if (path === "/recipes/") return c.redirect(`/recipes${new URL(c.req.url).search}`, 308);
    const recipe = recipePath.exec(path);
    if (recipe?.[2]) return c.redirect(`/recipes/${recipe[1]}`, 308);
    const asset = await c.env.ASSETS.fetch(c.req.raw);
    if (asset.status !== 404) return asset;
    if (recipe) return recipeResponse(c, recipe[1]!);
  }
  return next();
});
// The request's execution context, when it has one: a test may call the Worker without.
function executionContext(c: Context<{ Bindings: Env }>): Parameters<typeof restApp.fetch>[2] {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

// REST on its own host. Pages on the site may read it: GET only, never with credentials.
const restApp = new Hono<{ Bindings: Env }>();
restApp.use((c, next) => cors({ origin: readHosts(c.env).site, allowMethods: ["GET"], allowHeaders: ["Accept"], maxAge: 600 })(c, next));
restApp.route("/", api);
restApp.notFound(apiNotFound);
restApp.onError(onError);
app.get("/health", (c) => c.json({ ok: true }));
// Every web form, signed in or not: sign-in, consent, the photo link and the report form.
for (const forms of ["/auth/*", "/photos/*", "/report/*"]) {
  app.on("POST", forms, async (c, next) => ((await formAllowed(c.env, c.req.raw)) ? next() : limitPage(c)));
}
for (const path of metadataPaths) app.get(path, protectedResource);
app.route("/", authPages);
app.route("/", linkPages);
app.route("/", photoPages);
app.route("/", webPages);
// /mcp on the site, or the root of a host of its own (above).
app.all("/mcp", (c) => mcpFetch(c.req.raw, c.env, c.executionCtx));
app.onError(pageError);
app.notFound(notFoundPage);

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
