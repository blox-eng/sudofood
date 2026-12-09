import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index.ts";

type Schema = { properties?: Record<string, Schema>; enum?: unknown[]; const?: unknown; type?: string | string[]; [key: string]: unknown };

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

describe("the API's request schemas", () => {
  it("never take status: published, so only the owner publishes, on /admin", async () => {
    const doc = (await (await worker.fetch(new Request("http://localhost:8787/v1/openapi.json"), env)).json()) as {
      paths: Record<string, Record<string, { operationId: string; requestBody?: unknown; parameters?: unknown }>>;
      components: { schemas: Record<string, unknown> };
    };
    const resolve = (value: unknown): unknown => {
      if (value === null || typeof value !== "object") return value;
      const ref = (value as { $ref?: string }).$ref;
      if (ref) return resolve(doc.components.schemas[ref.split("/").at(-1)!]);
      return Array.isArray(value) ? value.map(resolve) : Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, resolve(inner)]));
    };
    const taking: string[] = [];
    for (const methods of Object.values(doc.paths)) {
      for (const operation of Object.values(methods)) {
        for (const [at, schema] of statuses(resolve(operation.requestBody), operation.operationId)) {
          if (takesPublished(schema)) taking.push(at);
        }
      }
    }
    expect(taking).toEqual([]);
    expect(Object.values(doc.paths).flatMap((methods) => Object.values(methods)).length).toBeGreaterThan(0);
  });
});
