import { OpenAPIHono } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import { addCookAccess, type ApiEnv } from "../auth/verify.ts";
import { photosReady, readHosts } from "../config.ts";
import { readLimit } from "../limits.ts";
import { onError, photosNotReady, validationHook } from "./errors.ts";
import { addAttachmentRoutes, attachmentRoutes } from "./routes/attachments.ts";
import { addCatalogRoutes, catalogRoutes } from "./routes/catalog.ts";
import { addCookRoutes, cookRoutes } from "./routes/cooks.ts";
import { addExportRoutes, exportRoutes } from "./routes/exports.ts";
import { addKitchensRoutes, kitchensRoutes } from "./routes/kitchens.ts";
import { addMeRoutes, meRoutes } from "./routes/me.ts";
import { addObservationRoutes, observationRoutes } from "./routes/observations.ts";
import { addOwnerAccess, addOwnerRoutes, ownerRoutes } from "./routes/owner.ts";
import { addPhotoRoutes, photoRoutes } from "./routes/photos.ts";
import { addRecipeRoutes, recipeRoutes } from "./routes/recipes.ts";
import { addReferenceRoutes, referenceRoutes } from "./routes/reference.ts";

// The route registry: the REST API and the MCP tools are both built from it.
export const routes = [
  ...recipeRoutes,
  ...catalogRoutes,
  ...referenceRoutes,
  ...kitchensRoutes,
  ...cookRoutes,
  ...observationRoutes,
  ...attachmentRoutes,
  ...photoRoutes,
  ...exportRoutes,
  ...meRoutes,
  ...ownerRoutes,
];

// An anonymous read is kept at the edge for a minute, keyed by its full URL; a signed-in one holds
// the cook's fit, drafts and own cooks, so it is never stored nor served from the cache. The key holds
// no Accept header, so a Markdown export is never stored either.
const edgeCache: MiddlewareHandler = async (c, next) => {
  if (c.req.header("authorization") !== undefined || /\btext\/markdown\b/.test(c.req.header("accept") ?? "")) {
    await next();
    c.header("cache-control", "private, no-store");
    c.header("vary", "Authorization", { append: true });
    return;
  }
  const key = new Request(c.req.url);
  const hit = await caches.default.match(key);
  if (hit) {
    const res = new Response(hit.body, hit);
    res.headers.set("x-cache", "hit");
    return res;
  }
  await next();
  if (!c.res.ok) return;
  c.header("cache-control", "public, max-age=60");
  c.header("vary", "Authorization", { append: true });
  if (c.res.status === 200) await caches.default.put(key, c.res.clone());
};

// The shopping list's URL holds `near`, where the cook is: no cache keeps it, whatever it answers.
const neverKept = new Set(["get_shopping_list"]);
// A file's bytes keep their own cache and limits, by file (src/api/routes/attachments.ts).
const ownCache = new Set(["get_attachment_content"]);
const noStore: MiddlewareHandler = async (c, next) => {
  await next();
  c.header("cache-control", "private, no-store");
};

const app = new OpenAPIHono<ApiEnv>({ defaultHook: validationHook });
// A browser never reads an answer, a Markdown export or a problem as anything but its content type.
app.use(async (c, next) => {
  await next();
  c.header("x-content-type-options", "nosniff");
});
// Before the sign-in check, so the answer is the same for everyone (src/config.ts, photosReady).
const photoOperations = new Set(["prepare_attachment_upload", "confirm_attachment_upload", "add_photo", "delete_attachment", "get_attachment_content", "get_photo_link"]);
const photosGate: MiddlewareHandler<ApiEnv> = async (c, next) => {
  if (!photosReady(c.env)) throw photosNotReady();
  await next();
};
for (const route of routes.filter((candidate) => photoOperations.has(candidate.operationId))) {
  app.on(route.method.toUpperCase(), route.path.replace(/\{(\w+)\}/g, ":$1"), photosGate);
}
addCookAccess(app, routes);
addOwnerAccess(app, routes);
// Public reads are limited per minute: per cook with a token that checks out, else per network
// address (src/limits.ts). A cook's own routes have no per-minute limit: they need a live sign-in, and
// their writes have the database's limits.
for (const route of routes.filter((candidate) => candidate["x-access"] === "public")) {
  if (ownCache.has(route.operationId)) continue;
  app.on(route.method.toUpperCase(), route.path.replace(/\{(\w+)\}/g, ":$1"), readLimit);
  if (route.method === "get") app.on("GET", route.path.replace(/\{(\w+)\}/g, ":$1"), neverKept.has(route.operationId) ? noStore : edgeCache);
}
app.get("/openapi.json", readLimit);
export const api = addOwnerRoutes(
  addMeRoutes(
    addExportRoutes(
      addPhotoRoutes(addAttachmentRoutes(addObservationRoutes(addCookRoutes(addKitchensRoutes(addReferenceRoutes(addCatalogRoutes(addRecipeRoutes(app)))))))),
    ),
  ),
);

api.onError(onError);

// Shared with the site's API docs (scripts/build-site.ts).
export const openApiInfo = {
  title: "sudo.food",
  version: "1",
  description: "Recipes in grams that scale, step by step, for cooks and their assistants.",
  "x-data-license": {
    database: { name: "ODbL-1.0", url: "https://opendatacommons.org/licenses/odbl/1-0/" },
    contents: { name: "DbCL-1.0", url: "https://opendatacommons.org/licenses/dbcl/1-0/" },
    photos: { name: "CC-BY-SA-4.0", url: "https://creativecommons.org/licenses/by-sa/4.0/" },
  },
};

api.doc31("/openapi.json", (c) => ({
  openapi: "3.1.0",
  info: openApiInfo,
  servers: [{ url: new URL(readHosts(c.env).api).origin }],
}));
