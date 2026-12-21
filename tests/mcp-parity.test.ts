import type { Tool } from "@modelcontextprotocol/client";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/client/validators/cf-worker";
import { describe, expect, inject, it } from "vitest";
import { routes } from "../src/api/app.ts";
import { jobs } from "../src/mcp/jobs.ts";
import { instructions } from "../src/mcp/server.ts";
import { connect, workerFetch } from "./mcp-client.ts";

const fixture = inject("auth");

// Tools with no REST operation of their own. Each needs a reason here.
const extraReasons: Record<string, string> = {
  get_me: "A job tool: who is signed in and their kitchen in one call, over me and get_kitchen (tests/mcp-jobs.test.ts).",
  find_recipes: "A job tool: finds recipes, over list_recipes (tests/mcp-jobs.test.ts).",
  look_up: "A job tool: techniques, equipment, capabilities, ingredients, standards and conversions by kind (tests/mcp-jobs.test.ts).",
  find_cooks: "A job tool: finds cooks, over list_cooks (tests/mcp-jobs.test.ts).",
  save_kitchen: "A job tool: changes the lists it is sent, and creates the kitchen on the first save, over update_kitchen and put_kitchen (tests/mcp-jobs.test.ts).",
  start_cook: "A job tool: starts a cook, over put_cook (tests/mcp-jobs.test.ts).",
  record_step:
    "A job tool: marks a step, records its checkpoint answer, measures, failure mode and note, and gives the next step, " +
    "over put_observation, update_cook_step, get_cook, list_cook_steps and list_failure_modes (tests/mcp-jobs.test.ts).",
  swap_ingredient: "A job tool: sets or clears a swap, over replace_ingredient and clear_replacement (tests/mcp-jobs.test.ts).",
  finish_cook: "A job tool: finishes a cook and takes its vote, over update_cook, with no attachment_ids (tests/mcp-jobs.test.ts).",
  delete: "A job tool: deletes a cook or a photo by kind, over delete_cook and delete_attachment (tests/mcp-jobs.test.ts).",
  save_recipe: "A job tool: sends a new recipe without id, or changes one with it, over create_recipe and update_recipe, with their ask-first form (tests/mcp-jobs.test.ts).",
  save_technique: "A job tool: sends a new technique draft without id, or changes one with it, over create_technique and update_technique (tests/mcp-jobs.test.ts).",
};
const extras = Object.keys(extraReasons);

// The owner's job tools, listed to the owner alone. Each needs a reason here.
const ownerExtraReasons: Record<string, string> = {
  review_queue: "A job tool: the drafts, the reports or the activity by kind, over list_drafts, list_reports and list_activity (tests/mcp-jobs.test.ts).",
  decide_draft: "A job tool: publishes, rejects or credits by decision, over publish_draft, reject_draft and credit_recipe, with credit's form (tests/mcp-jobs.test.ts).",
  moderate: "A job tool: hides a cook, or takes a recipe down or restores it, by action, over hide_cook, take_down_recipe and restore_recipe, with their form (tests/mcp-jobs.test.ts).",
  set_grant: "A job tool: gives or takes back limitless or the pool pass, over the four grant routes, with their form (tests/mcp-jobs.test.ts).",
};

// Tools that answer otherwise than their operation. Each needs a reason here and a test of it.
const differences: Record<string, string> = {
  get_attachment_content:
    "The operation answers with the file's bytes. A tool returns no bytes, so it returns {download_url}, the operation's own address, " +
    "after get_attachment's check (tests/mcp-cook.test.ts).",
  get_recipe:
    "A job tool of the same name: it adds version, which answers as get_recipe_version, and include, which adds the versions " +
    "and the failure modes, with its own description (tests/mcp-jobs.test.ts).",
  remove_cook:
    "A job tool of the same name, the owner's alone: it removes any cook as the operation does, with its own description, which names delete for a cook's own (tests/mcp-jobs.test.ts).",
  get_cook:
    "A job tool of the same name: it adds the cook's steps, next_step and observations, swaps_for, which adds list_replacements' swaps " +
    "for one line, and include photos, which reads the cook and its observations with their photos, with its own description (tests/mcp-jobs.test.ts).",
  update_cook_step:
    "Marking a step with a checkpoint done asks the checkpoint: a client that shows forms asks the cook and the answer is recorded " +
    "as the observation checkpoint-<step>; otherwise the question follows the cook as a second text item (tests/mcp-cook.test.ts).",
};

const attachmentOperations = [
  "prepare_attachment_upload",
  "confirm_attachment_upload",
  "list_attachments",
  "get_attachment",
  "get_attachment_content",
  "delete_attachment",
];

const effects = ["read", "write", "destroy"];

async function allOperations() {
  const spec = (await (await workerFetch("http://api.localhost:8787/openapi.json")).json()) as any;
  return Object.values(spec.paths).flatMap((path: any) =>
    Object.entries(path).map(([method, op]: [string, any]) => ({ method, ...op })),
  );
}

async function operations() {
  return (await allOperations()).filter((op: any) => op["x-access"] !== "owner");
}

async function tools(token = fixture.cookA): Promise<Tool[]> {
  const { client } = await connect(token);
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

  it("has a tool for each of the six attachment operations", async () => {
    const names = (await tools()).map((tool) => tool.name);

    for (const name of attachmentOperations) expect(names).toContain(name);
  });

  it("names each extra and each difference of a tool from its operation, and only tools that exist", async () => {
    const names = (await tools()).map((tool) => tool.name);

    for (const [name, reason] of Object.entries(extraReasons)) {
      expect(names).toContain(name);
      expect(reason.length, name).toBeGreaterThan(0);
    }

    const owners = (await tools(fixture.owner)).map((tool) => tool.name);
    for (const [name, reason] of Object.entries(differences)) {
      expect(owners).toContain(name);
      expect(reason.length, name).toBeGreaterThan(0);
    }

    for (const [name, reason] of Object.entries(ownerExtraReasons)) {
      expect(owners).toContain(name);
      expect(names).not.toContain(name);
      expect(reason.length, name).toBeGreaterThan(0);
    }
  });

  it("names every operation that answers with a file, as a tool returns the file's address in its place", async () => {
    const files = (await operations())
      .filter((op: any) => Object.entries(op.responses ?? {}).some(([status, answer]: [string, any]) => status.startsWith("2") && answer.content && !answer.content["application/json"]))
      .map((op: any) => op.operationId);

    expect(files).toEqual(["get_attachment_content"]);
    for (const name of files) expect(differences[name], name).toMatch(/bytes/);
  });

  it("every tool with a JSON response declares an outputSchema", async () => {
    const owner = await tools(fixture.owner);
    const cook = await tools();
    const validator = new CfWorkerJsonSchemaValidator();

    for (const op of await allOperations()) {
      const { outputSchema } = toolFor(op["x-access"] === "owner" ? owner : cook, op);
      const json = Object.entries(op.responses ?? {}).some(([status, answer]: [string, any]) => status.startsWith("2") && answer.content?.["application/json"]);
      if (op.operationId === "get_attachment_content") {
        expect(outputSchema).toMatchObject({ type: "object", properties: { download_url: { type: "string" } }, required: ["download_url"] });
      } else if (json) {
        expect(outputSchema?.type, op.operationId).toBe("object");
      } else {
        expect(outputSchema, op.operationId).toBeUndefined();
        continue;
      }
      expect(() => validator.getValidator(outputSchema!), op.operationId).not.toThrow();
    }
  });

  it("keeps every outputSchema open at every depth, so a new field never breaks a client", async () => {
    const closed = (schema: unknown, path: string): string[] => {
      if (Array.isArray(schema)) return schema.flatMap((item, i) => closed(item, `${path}/${i}`));
      if (typeof schema !== "object" || schema === null) return [];
      return Object.entries(schema).flatMap(([key, value]) =>
        key === "additionalProperties" && value === false ? [path] : closed(value, `${path}/${key}`),
      );
    };

    for (const tool of [...(await tools()), ...(await tools(fixture.owner))]) {
      expect(closed(tool.outputSchema, ""), tool.name).toEqual([]);
    }
  });

  // A job of an operation's name has its own description and inputs.
  it("gives each route tool the operation's description, title and inputs", async () => {
    const listed = await tools();

    for (const op of (await operations()).filter((candidate) => !jobs.some((job) => job.name === candidate.operationId))) {
      const tool = toolFor(listed, op);
      expect(tool.description, op.operationId).toBe(op.description);
      expect(tool.title, op.operationId).toBe(op.summary);
      expect(Object.keys(tool.inputSchema.properties ?? {}).sort(), op.operationId).toEqual(inputNames(op));
    }
  });

  it("states every operation's effect: read, write or destroy", async () => {
    for (const op of await allOperations()) expect(effects, op.operationId).toContain(op["x-effect"]);
  });

  it("marks each tool from the operation's effect and method", async () => {
    const owner = await tools(fixture.owner);
    const cook = await tools();

    for (const op of await allOperations()) {
      const { annotations } = toolFor(op["x-access"] === "owner" ? owner : cook, op);
      expect(annotations, op.operationId).toEqual({
        readOnlyHint: op["x-effect"] === "read",
        destructiveHint: op["x-effect"] === "destroy",
        idempotentHint: ["get", "put", "delete"].includes(op.method),
        openWorldHint: false,
      });
    }
  });

  it("gives every tool a title and a valid name", async () => {
    for (const listed of [await tools(), await tools(fixture.owner)]) {
      for (const tool of listed) {
        expect(tool.title, tool.name).toBeTruthy();
        expect(tool.name).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
      }
    }
  });

  // Job tools are not routes: until the route tools go, only the route tools' order is checked.
  it("lists the route tools in a fixed order that follows the routes, for a cook and for the owner", async () => {
    const isJob = (name: string) => jobs.some((job) => job.name === name);
    const routeTools = (listed: Tool[]) => listed.map((tool) => tool.name).filter((name) => !isJob(name) && routes.some((route) => route.operationId === name));
    for (const [token, owner] of [[undefined, false], [fixture.owner, true]] as const) {
      const first = routeTools(await tools(token ?? fixture.cookA));
      const second = routeTools(await tools(token ?? fixture.cookA));
      const expected = routes.filter((route) => (owner || route["x-access"] !== "owner") && !isJob(route.operationId)).map((route) => route.operationId);

      expect(second).toEqual(first);
      expect(first).toEqual(expected);
    }
  });

  it("declares the sign-in scheme on every tool", async () => {
    for (const tool of [...(await tools()), ...(await tools(fixture.owner))]) {
      expect(tool._meta?.securitySchemes, tool.name).toEqual([{ type: "oauth2" }]);
    }
  });

  it("keeps the instructions within 2400 characters", () => {
    expect(instructions.length).toBeLessThanOrEqual(2400);
  });
});
