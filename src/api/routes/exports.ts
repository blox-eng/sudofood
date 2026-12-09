import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { ApiEnv } from "../../auth/verify.ts";
import { ApiError, errorResponse, strictQuery } from "../errors.ts";
import type { FieldList } from "../filter.ts";
import { listQuery, listSchema } from "../list.ts";
import { listResponses, publicRead } from "./catalog.ts";

const dumps: FieldList = {
  noun: "exports",
  fields: {
    id: { column: "id", type: "enum" },
    format: { column: "format", type: "enum" },
    created_at: { column: "created_at", type: "date", sort: true },
  },
};

const dumpSchema = z
  .object({
    id: z.string(),
    name: z.string().openapi({ description: "The file's name, such as sudo-food-2026-12-09.jsonl.gz." }),
    format: z.string().openapi({ description: "jsonl.gz: one JSON object per line, gzipped." }),
    bytes: z.int(),
    url: z.url().openapi({ description: "Where to download the file." }),
    created_at: z.string(),
  })
  .openapi("Export");

export const listExports = createRoute({
  ...publicRead,
  path: "/v1/exports",
  operationId: "list_exports",
  summary: "List the data exports",
  description:
    "Not built yet: answers 501. Once built, it lists the dump files of every published recipe, technique, piece of equipment and done cook, newest first. " +
    "Until then, every list of the API reads the same data.",
  request: { query: strictQuery(listQuery(dumps).shape) },
  responses: {
    200: { description: "Not answered yet: a page of dump files.", content: { "application/json": { schema: listSchema(dumpSchema) } } },
    ...listResponses,
    501: errorResponse("Data exports are not built yet."),
  },
});

export const exportRoutes = [listExports];

export function addExportRoutes(app: OpenAPIHono<ApiEnv>) {
  return app.openapi(listExports, () => {
    throw new ApiError(501, "not-implemented", "Data exports aren't ready yet. Every list of the API reads the same data meanwhile.");
  });
}
