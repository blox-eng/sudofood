import { OpenAPIHono } from "@hono/zod-openapi";
import { addCookAccess, type ApiEnv } from "../auth/verify.ts";
import { readConfig } from "../config.ts";
import { onError, validationHook } from "./errors.ts";
import { addCookRoutes, cookRoutes } from "./routes/cooks.ts";
import { addKitchenRoutes, kitchenRoutes } from "./routes/kitchen.ts";
import { addLogRoutes, logRoutes } from "./routes/logs.ts";
import { addMeRoutes, meRoutes } from "./routes/me.ts";
import { addRecipeRoutes, recipeRoutes } from "./routes/recipes.ts";

// The route registry: the REST API and the MCP tools are both built from it.
export const routes = [...recipeRoutes, ...kitchenRoutes, ...meRoutes, ...cookRoutes, ...logRoutes];

const app = addCookAccess(new OpenAPIHono<ApiEnv>({ defaultHook: validationHook }), routes);
export const api = addLogRoutes(addCookRoutes(addMeRoutes(addKitchenRoutes(addRecipeRoutes(app)))));

api.onError(onError);

api.doc31("/v1/openapi.json", (c) => ({
  openapi: "3.1.0",
  info: {
    title: "sudo.food",
    version: "1",
    description: "Recipes in grams that scale, step by step, for cooks and their assistants.",
  },
  servers: [{ url: readConfig(c.env).publicOrigin }],
}));
