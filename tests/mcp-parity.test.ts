import type { Tool } from "@modelcontextprotocol/client";
import { describe, expect, inject, it } from "vitest";
import { routes } from "../src/api/app.ts";
import { jobs } from "../src/mcp/jobs.ts";
import { instructions } from "../src/mcp/server.ts";
import { connect, workerFetch } from "./mcp-client.ts";

const fixture = inject("auth");

// The routes a cook can call that no cook job calls, each with the reason it is on the REST API only.
const restOnly: Record<string, string> = {
  get_shopping_list: "Not built yet: the route answers 501, and its old name says so over MCP (tests/mcp-renamed.test.ts).",
  list_exports: "Not built yet: the route answers 501, and its old name says so over MCP (tests/mcp-renamed.test.ts).",
  get_photo_link:
    "Its page takes one photo and puts it on no step. add_photo with upload_link: true answers the many-photo page, which places each photo, " +
    "so add_photo is the only MCP photo path (the plan's answer 16).",
  prepare_attachment_upload: "add_photo is the only MCP photo path: it takes a photo by link or as data and checks it as the upload's confirm does.",
  confirm_attachment_upload: "add_photo is the only MCP photo path: it takes a photo by link or as data and checks it as the upload's confirm does.",
  list_attachments: "get_cook with include photos gives the cook's photos and each observation's (tests/mcp-jobs.test.ts).",
  get_attachment: "get_cook with include photos gives each photo as this route does, with its download_url (tests/mcp-jobs.test.ts).",
  get_attachment_content: "A tool returns no bytes: get_cook with include photos gives each photo's download_url, this route's address (tests/mcp-jobs.test.ts).",
};

// A public job's parts that need a sign-in. Without one, such a part answers the sign-in error (tests/mcp-auth.test.ts).
const signInParts: Record<string, string[]> = { get_cook: ["list_replacements"] };

const cookJobs = jobs.filter((job) => job.access !== "owner");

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

describe("MCP tools and the API", () => {
  it("lists the 18 cook jobs to a cook and all 23 to the owner, in the jobs' order, each time the same", async () => {
    const cook = (await tools()).map((tool) => tool.name);
    const owner = (await tools(fixture.owner)).map((tool) => tool.name);

    expect(cook).toHaveLength(18);
    expect(owner).toHaveLength(23);
    expect(cook).toEqual(cookJobs.map((job) => job.name));
    expect(owner).toEqual(jobs.map((job) => job.name));
    expect((await tools()).map((tool) => tool.name)).toEqual(cook);
  });

  it("reaches every route a cook can call through a cook job, or names it REST-only with its reason", async () => {
    const reached = new Set(cookJobs.flatMap((job) => job.routes));
    const ops = (await operations()).map((op: any) => op.operationId);

    for (const name of ops) expect(reached.has(name) || Object.hasOwn(restOnly, name), name).toBe(true);
    for (const [name, reason] of Object.entries(restOnly)) {
      expect(ops, name).toContain(name);
      expect(reached.has(name), `${name} is REST-only, but a cook job calls it`).toBe(false);
      expect(reason.length, name).toBeGreaterThan(0);
    }
  });

  it("lets no cook job reach a route above its access", async () => {
    const access = new Map((await allOperations()).map((op: any) => [op.operationId, op["x-access"]]));

    for (const job of cookJobs) {
      for (const route of job.routes) {
        expect(["public", "cook"], `${job.name} calls ${route}`).toContain(access.get(route));
        if (job.access === "public" && !(signInParts[job.name] ?? []).includes(route)) expect(access.get(route), `${job.name} calls ${route}`).toBe("public");
      }
    }
  });

  it("lists no route by its own name to a cook, unless a job took the name", async () => {
    const names = (await tools()).map((tool) => tool.name);

    for (const route of routes) if (!jobs.some((job) => job.name === route.operationId)) expect(names).not.toContain(route.operationId);
  });

  it("gives every job an outputSchema that is an object, but the deletes, whose routes answer no body", async () => {
    const noBody = ["delete", "remove_cook"];
    for (const tool of await tools(fixture.owner)) {
      if (noBody.includes(tool.name)) expect(tool.outputSchema, tool.name).toBeUndefined();
      else expect(tool.outputSchema?.type, tool.name).toBe("object");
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

  it("states every operation's effect: read, write or destroy", async () => {
    for (const op of await allOperations()) expect(effects, op.operationId).toContain(op["x-effect"]);
  });

  it("marks each job from its effect", async () => {
    for (const tool of await tools(fixture.owner)) {
      const job = jobs.find((candidate) => candidate.name === tool.name)!;
      expect(tool.annotations, tool.name).toEqual({
        readOnlyHint: job.effect === "read",
        destructiveHint: job.effect === "destroy",
        idempotentHint: job.idempotent,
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

  it("declares the sign-in scheme on every tool", async () => {
    for (const tool of [...(await tools()), ...(await tools(fixture.owner))]) {
      expect(tool._meta?.securitySchemes, tool.name).toEqual([{ type: "oauth2" }]);
    }
  });

  it("keeps the instructions within 1600 characters", () => {
    expect(instructions.length).toBeLessThanOrEqual(1600);
  });
});
