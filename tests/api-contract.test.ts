import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index.ts";
import bad from "./fixtures/openapi-bad.json";

type Schema = { properties?: Record<string, Schema>; enum?: unknown[]; const?: unknown; type?: string | string[]; [key: string]: unknown };
type Parameter = { name: string; in: string; schema?: unknown };
type Operation = {
  operationId: string;
  parameters?: Parameter[];
  requestBody?: unknown;
  responses: Record<string, { content?: Record<string, { schema?: unknown }> }>;
};
type Doc = { paths: Record<string, Record<string, Operation>>; components?: { schemas?: Record<string, unknown> } };

const incident = "The 2026-12-08 API had /cooks/{code}/next. Use resources and standard methods.";
const verbs = ["start", "finish", "next", "answer", "convert", "debug", "confirm", "upload", "search", "publish"];
const listParameters = ["filter", "sort", "limit", "next"];

// Every property named status in a schema, at any depth.
function statuses(schema: unknown, at: string, found: [string, Schema][] = []): [string, Schema][] {
  if (schema === null || typeof schema !== "object") return found;
  for (const [key, value] of Object.entries(schema)) {
    if (key === "properties") {
      for (const [name, property] of Object.entries(value as Record<string, Schema>)) {
        if (name === "status") found.push([`${at}.status`, property]);
        statuses(property, `${at}.${name}`, found);
      }
    } else statuses(value, at, found);
  }
  return found;
}

const takesPublished = (schema: Schema) =>
  schema.enum ? schema.enum.includes("published") : schema.const === undefined ? true : schema.const === "published";

// One schema with its allOf parts merged in, as a client reads it.
function flatten(schema: Schema): Schema {
  const parts = [schema, ...((schema.allOf as Schema[] | undefined) ?? []).map(flatten)];
  return { type: parts.find((part) => part.type !== undefined)?.type, properties: Object.assign({}, ...parts.map((part) => part.properties ?? {})) };
}

const isArray = (schema: Schema) => [schema.type].flat().includes("array");

// Every way an OpenAPI document breaks the REST contract, one line each.
function checkContract(doc: Doc): string[] {
  const resolve = (value: unknown): unknown => {
    if (value === null || typeof value !== "object") return value;
    const ref = (value as { $ref?: string }).$ref;
    if (ref) return resolve(doc.components?.schemas?.[ref.split("/").at(-1)!]);
    return Array.isArray(value) ? value.map(resolve) : Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, resolve(inner)]));
  };
  const failures: string[] = [];
  for (const [path, methods] of Object.entries(doc.paths)) {
    for (const word of path.split(/[/\-:._]/)) {
      if (verbs.includes(word.toLowerCase())) failures.push(`${path}: '${word}' is a verb`);
    }
    for (const [method, operation] of Object.entries(methods)) {
      const at = `${method.toUpperCase()} ${path} (${operation.operationId})`;
      const parameters = operation.parameters ?? [];

      const answer = resolve(operation.responses["200"]?.content?.["application/json"]?.schema) as Schema | undefined;
      if (method === "get" && answer !== undefined) {
        const ok = flatten(answer);
        const properties = ok.properties ?? {};
        // One resource (get_*, or a path that ends in its id) may hold arrays; anything else that answers one is a list.
        const one = operation.operationId.startsWith("get_") || path.endsWith("}");
        if (isArray(ok)) failures.push(`${at}: a list answers a bare array, not {items, next}`);
        else if (properties.items !== undefined || (!one && Object.values(properties).some(isArray))) {
          const shape = Object.keys(properties).sort().join(", ");
          if (shape !== "items, next") failures.push(`${at}: a list answers {${shape}}, not {items, next}`);
          const query = parameters.filter((parameter) => parameter.in === "query").map((parameter) => parameter.name);
          const lacking = listParameters.filter((name) => !query.includes(name));
          if (lacking.length > 0) failures.push(`${at}: a list lacks ${lacking.join(", ")}`);
        }
      }

      for (const [status, response] of Object.entries(operation.responses)) {
        const types = Object.keys(response.content ?? {});
        if (/^([45]|default$)/.test(status) && (types.length === 0 || types.some((type) => type !== "application/problem+json"))) {
          failures.push(`${at}: ${status} is not application/problem+json`);
        }
      }

      // Answer 15: a PUT creates or returns the record (cooks, observations, the kitchen), so only a PATCH needs them.
      if (method === "patch") {
        const ifMatch = parameters.some((parameter) => parameter.in === "header" && parameter.name.toLowerCase() === "if-match");
        if (!ifMatch || operation.responses["412"] === undefined) failures.push(`${at}: a change lacks If-Match and 412`);
      }

      // Spec answer 9: only the owner publishes, on /admin.
      for (const [field, schema] of statuses(resolve(operation.requestBody), operation.operationId)) {
        if (takesPublished(schema)) failures.push(`${at}: ${field} takes published`);
      }
      if (method !== "get") {
        for (const parameter of parameters) {
          const schema = (resolve(parameter.schema) ?? {}) as Schema;
          if (parameter.in === "query" && parameter.name === "status" && takesPublished(schema)) failures.push(`${at}: query status takes published`);
        }
      }
    }
  }
  return failures;
}

describe("the REST contract", () => {
  it("holds for every operation of /v1/openapi.json", async () => {
    const doc = (await (await worker.fetch(new Request("http://localhost:8787/v1/openapi.json"), env)).json()) as Doc;
    expect(Object.values(doc.paths).flatMap((methods) => Object.values(methods)).length).toBeGreaterThan(30);
    expect(checkContract(doc), incident).toEqual([]);
  });

  it("fails on a verb, a bare list, a list without its parameters, a plain error, a PATCH without If-Match and a published status", () => {
    expect(checkContract(bad as Doc)).toEqual([
      "/v1/cooks/{code}/next: 'next' is a verb",
      "GET /v1/tags (list_tags): a list answers a bare array, not {items, next}",
      "/v1/cooks/{id}/steps:next: 'next' is a verb",
      "/v1/search-recipes: 'search' is a verb",
      "GET /v1/search-recipes (search_recipes): default is not application/problem+json",
      "/v1/cooks/{id}/Start: 'Start' is a verb",
      "GET /v1/pages (list_pages): a list answers {data, next}, not {items, next}",
      "GET /v1/pages (list_pages): a list lacks filter, sort, limit, next",
      "GET /v1/labels (list_labels): a list answers a bare array, not {items, next}",
      "GET /v1/folders (list_folders): a list answers {count, items}, not {items, next}",
      "POST /v1/notes (create_note): query status takes published",
      "GET /v1/notes (list_notes): a list answers {count, items}, not {items, next}",
      "GET /v1/notes (list_notes): a list lacks filter, sort, next",
      "GET /v1/notes (list_notes): 404 is not application/problem+json",
      "PATCH /v1/notes/{id} (update_note): a change lacks If-Match and 412",
      "PATCH /v1/notes/{id} (update_note): update_note.status takes published",
    ]);
  });
});
