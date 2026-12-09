import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { connect, workerFetch } from "./mcp-client.ts";

// Tools with no REST operation of their own. Each needs a reason here.
const extras: string[] = [];

const effects = ["read", "write", "destroy"];

async function allOperations() {
  const spec = (await (await workerFetch("http://localhost/v1/openapi.json")).json()) as any;
  return Object.values(spec.paths).flatMap((path: any) =>
    Object.entries(path).map(([method, op]: [string, any]) => ({ method, ...op })),
  );
}

async function operations() {
  return (await allOperations()).filter((op: any) => op["x-access"] !== "owner");
}

async function tools(): Promise<Tool[]> {
  const { client } = await connect();
  return (await client.listTools()).tools;
}

function toolFor(listed: Tool[], op: any): Tool {
  const tool = listed.find((candidate) => candidate.name === op.operationId);
  if (!tool) expect.fail(`No MCP tool for the operation '${op.operationId}'.`);
  return tool;
}

function inputNames(op: any): string[] {
  // A header, such as If-Match, is not a tool input.
  const params = (op.parameters ?? []).filter((param: any) => param.in !== "header").map((param: any) => param.name);
  const body = Object.keys(op.requestBody?.content["application/json"].schema.properties ?? {});
  return [...params, ...body].sort();
}

describe("MCP tools and the API", () => {
  it("has one tool per operation that is not owner-only, plus the named extras", async () => {
    const listed = await tools();
    const ops = await operations();

    expect(listed.map((tool) => tool.name).sort()).toEqual([...ops.map((op) => op.operationId), ...extras].sort());
  });

  it("gives each tool the operation's description, title and inputs", async () => {
    const listed = await tools();

    for (const op of await operations()) {
      const tool = toolFor(listed, op);
      expect(tool.description, op.operationId).toBe(op.description);
      expect(tool.title, op.operationId).toBe(op.summary);
      expect(Object.keys(tool.inputSchema.properties ?? {}).sort(), op.operationId).toEqual(inputNames(op));
    }
  });

  it("states every operation's effect: read, write or destroy", async () => {
    for (const op of await allOperations()) expect(effects, op.operationId).toContain(op["x-effect"]);
  });

  it("marks reads read-only and destroys destructive, from the operation's effect", async () => {
    const listed = await tools();

    for (const op of await operations()) {
      const { annotations } = toolFor(listed, op);
      expect(annotations, op.operationId).toEqual({
        readOnlyHint: op["x-effect"] === "read",
        destructiveHint: op["x-effect"] === "destroy",
        openWorldHint: false,
      });
    }
  });
});
