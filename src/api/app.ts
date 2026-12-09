import { OpenAPIHono } from "@hono/zod-openapi";
import { addCookAccess, type ApiEnv } from "../auth/verify.ts";
import { readHosts } from "../config.ts";
import { readLimit } from "../limits.ts";
import { onError, validationHook } from "./errors.ts";
import { addCookRoutes, cookRoutes } from "./routes/cooks.ts";
import { addKitchenRoutes, kitchenRoutes } from "./routes/kitchen.ts";
import { addLogRoutes, logRoutes } from "./routes/logs.ts";
import { addMeRoutes, meRoutes } from "./routes/me.ts";
import { addRecipeRoutes, recipeRoutes } from "./routes/recipes.ts";
import { addSuggestionRoutes, suggestionRoutes } from "./routes/suggestions.ts";

// The route registry: the REST API and the MCP tools are both built from it.
export const routes = [...recipeRoutes, ...kitchenRoutes, ...meRoutes, ...cookRoutes, ...logRoutes, ...suggestionRoutes];

const app = addCookAccess(new OpenAPIHono<ApiEnv>({ defaultHook: validationHook }), routes);
// Public reads are limited per minute: per cook with a token that checks out, else per network
// address (src/limits.ts). A cook's own routes have no per-minute limit: they need a live sign-in, and
// their writes have the database's limits.
for (const route of routes.filter((candidate) => candidate["x-access"] === "public")) {
  app.on(route.method.toUpperCase(), route.path.replace(/\{(\w+)\}/g, ":$1"), readLimit);
}
app.get("/v1/openapi.json", readLimit);
export const api = addSuggestionRoutes(addLogRoutes(addCookRoutes(addMeRoutes(addKitchenRoutes(addRecipeRoutes(app))))));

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
