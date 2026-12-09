import { OpenAPIHono } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import { addCookAccess, type ApiEnv } from "../auth/verify.ts";
import { readHosts } from "../config.ts";
import { readLimit } from "../limits.ts";
import { onError, validationHook } from "./errors.ts";
import { addCatalogRoutes, catalogRoutes } from "./routes/catalog.ts";
import { addKitchenRoutes, kitchenRoutes } from "./routes/kitchen.ts";
import { addMeRoutes, meRoutes } from "./routes/me.ts";
import { addRecipeRoutes, recipeRoutes } from "./routes/recipes.ts";

// The route registry: the REST API and the MCP tools are both built from it.
export const routes = [...recipeRoutes, ...catalogRoutes, ...kitchenRoutes, ...meRoutes];

// An anonymous read may be kept for a minute; a signed-in one holds the cook's fit and drafts, so never.
const cacheControl: MiddlewareHandler = async (c, next) => {
  await next();
  if (c.req.header("authorization") !== undefined) c.header("cache-control", "private, no-store");
  else if (c.res.ok) c.header("cache-control", "public, max-age=60");
};

const app = addCookAccess(new OpenAPIHono<ApiEnv>({ defaultHook: validationHook }), routes);
// Public reads are limited per minute: per cook with a token that checks out, else per network
// address (src/limits.ts). A cook's own routes have no per-minute limit: they need a live sign-in, and
// their writes have the database's limits.
for (const route of routes.filter((candidate) => candidate["x-access"] === "public")) {
  app.on(route.method.toUpperCase(), route.path.replace(/\{(\w+)\}/g, ":$1"), readLimit);
  if (route.method === "get") app.on("GET", route.path.replace(/\{(\w+)\}/g, ":$1"), cacheControl);
}
app.get("/v1/openapi.json", readLimit);
export const api = addMeRoutes(addKitchenRoutes(addCatalogRoutes(addRecipeRoutes(app))));

api.onError(onError);

// Shared with the site's API docs (scripts/build-site.ts).
export const openApiInfo = {
  title: "sudo.food",
  version: "1",
  description: "Recipes in grams that scale, step by step, for cooks and their assistants.",
};

api.doc31("/v1/openapi.json", (c) => ({
  openapi: "3.1.0",
  info: openApiInfo,
  servers: [{ url: new URL(readHosts(c.env).api).origin }],
}));
