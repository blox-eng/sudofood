import { env, exports } from "cloudflare:workers";
import { listDurableObjectIds, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { catalog } from "../src/domain/catalog.ts";
import type { McpSession } from "../src/mcp/session-do.ts";
import { connect, mcpUrl } from "./mcp-client.ts";

function json(result: any): any {
  expect(result.content[0].type).toBe("text");
  return JSON.parse(result.content[0].text);
}

async function rest(path: string): Promise<unknown> {
  return (await exports.default.fetch(`http://localhost${path}`)).json();
}

describe("/mcp", () => {
  it("tells the assistant what sudo.food is, that reads need no sign-in, and what to say when it is down", async () => {
    const { client } = await connect();
    const instructions = client.getInstructions() ?? "";

    expect(instructions).toContain("sudo.food");
    expect(instructions).toMatch(/without signing in/i);
    expect(instructions).toContain(
      "sudo.food is not answering. Try again in a few minutes; Cloudflare's status is at https://www.cloudflarestatus.com",
    );
  });

  it("finds only recipes of 40 minutes or less with max_total 40", async () => {
    const { client } = await connect();
    const body = json(await client.callTool({ name: "find_recipes", arguments: { max_total: 40 } }));

    expect(body.items.length).toBeGreaterThan(0);
    for (const item of body.items) expect(item.total_minutes, item.id).toBeLessThanOrEqual(40);
  });

  it("returns what the REST API returns, path and query in one input", async () => {
    const { client } = await connect();
    const body = json(await client.callTool({ name: "get_recipe", arguments: { id: "porchetta", serves: 4 } }));

    expect(body).toEqual(await rest("/v1/recipes/porchetta?serves=4"));
  });

  it("sends a body operation's fields as its body", async () => {
    const { client } = await connect();
    const args = { id: "porchetta", symptom: "skin went chewy" };
    const body = json(await client.callTool({ name: "debug_dinner", arguments: args }));

    expect(body.causes[0].cause).toEqual(expect.any(String));
  });

  it("returns the API's error message as a tool error", async () => {
    const { client } = await connect();
    const result: any = await client.callTool({ name: "get_recipe", arguments: { id: "porchetto" } });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("No recipe 'porchetto'. Did you mean 'porchetta'?");
  });

  it("lists the published recipes as resources and reads one as get_recipe's JSON", async () => {
    const { client } = await connect();
    const { resources } = await client.listResources();
    const published = catalog.all.filter((recipe) => recipe.status === "published").map((recipe) => recipe.id);

    expect(resources.map((resource) => resource.uri).sort()).toEqual(published.map((id) => `sudofood://recipes/${id}`).sort());

    const read = await client.readResource({ uri: "sudofood://recipes/carbonara" });
    expect(read.contents[0]).toMatchObject({ uri: "sudofood://recipes/carbonara", mimeType: "application/json" });
    expect(JSON.parse((read.contents[0] as { text: string }).text)).toEqual(await rest("/v1/recipes/carbonara"));
  });

  it("does not serve a draft as a resource", async () => {
    const { client } = await connect();

    await expect(client.readResource({ uri: "sudofood://recipes/smash-burger" })).rejects.toThrow(/smash-burger/);
  });
});

describe("MCP sessions", () => {
  it("sends every request of one session to the same Durable Object", async () => {
    const { client, transport } = await connect();
    await client.listTools();
    const sessionId = transport.sessionId!;

    const stub = env.MCP_SESSION.get(env.MCP_SESSION.idFromString(sessionId));
    expect(await runInDurableObject(stub, (instance: McpSession) => instance.sessionId)).toBe(sessionId);
  });

  it("starts a Durable Object for initialize", async () => {
    const before = (await listDurableObjectIds(env.MCP_SESSION)).length;
    await connect();

    expect((await listDurableObjectIds(env.MCP_SESSION)).length).toBe(before + 1);
  });

  it("starts no Durable Object for a request without a session that is not initialize", async () => {
    const before = (await listDurableObjectIds(env.MCP_SESSION)).length;
    const toolsList = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const posts = [
      toolsList,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      [toolsList, { jsonrpc: "2.0", id: 2, method: "resources/list" }],
      "not json",
      [],
    ];

    for (let i = 0; i < 20; i++) {
      const method = ["GET", "DELETE", "POST", "POST"][i % 4]!;
      const body = method === "POST" ? posts[i % posts.length] : undefined;
      const res = await exports.default.fetch(mcpUrl, {
        method,
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      });

      if (method === "POST") {
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(((await res.json()) as any).error.message).toBe("Start with initialize.");
      } else {
        expect(res.status, method).toBe(405);
        await res.body?.cancel();
      }
    }
    expect((await listDurableObjectIds(env.MCP_SESSION)).length).toBe(before);
  });

  it("answers 405 to a GET event stream, so an idle assistant holds no Durable Object open", async () => {
    const { transport } = await connect();
    const res = await exports.default.fetch(mcpUrl, {
      headers: { accept: "text/event-stream", "mcp-session-id": transport.sessionId! },
    });
    await res.body?.cancel();

    expect(res.status).toBe(405);
  });

  it("answers 404 to a session it does not know, so the client starts again", async () => {
    const unknown = env.MCP_SESSION.newUniqueId().toString();

    for (const sessionId of [unknown, "not-a-session"]) {
      const res = await exports.default.fetch(mcpUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(res.status, sessionId).toBe(404);
    }
  });
});
