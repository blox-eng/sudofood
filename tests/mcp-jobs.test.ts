import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/client/validators/cf-worker";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { answerOf, connect, mcpUrl, modernTool, workerFetch } from "./mcp-client.ts";

const fixture = inject("auth");
const [withKitchen, noKitchen] = fixture.jobsCooks as [string, string];
const readsPerMinute = inject("readsPerMinute");

const rest = async (token: string, method: string, path: string, body?: unknown) => {
  const res = await workerFetch(`http://api.localhost:8787${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  expect(res.ok, `${method} ${path}: ${res.status}`).toBe(true);
  return (await res.json()) as Record<string, unknown>;
};

describe("get_me", () => {
  let kitchen: unknown;

  beforeAll(async () => {
    kitchen = await rest(withKitchen, "PUT", "/kitchens/me", { equipment_ids: ["oven"] });
  });

  it("answers who is signed in with their kitchen, as me and get_kitchen answer them, inside its outputSchema", async () => {
    const { client } = await connect(withKitchen);
    const schema = (await client.listTools()).tools.find((tool) => tool.name === "get_me")?.outputSchema;
    const result: any = await client.callTool({ name: "get_me", arguments: {} });

    expect(result.isError, result.content[0].text).toBeFalsy();
    expect(answerOf({ result })).toEqual({ ...(await rest(withKitchen, "GET", "/me")), kitchen });
    expect(result.structuredContent.kitchen.equipment_ids).toEqual(["oven"]);
    expect(schema, "outputSchema").toBeDefined();
    const check = new CfWorkerJsonSchemaValidator().getValidator(schema!)(result.structuredContent);
    expect(check.valid, check.errorMessage).toBe(true);
  });

  it("gives kitchen: null to a cook with no kitchen, not an error", async () => {
    const reply = await modernTool(noKitchen, "get_me", {});

    expect(reply.result.isError, reply.result.content[0].text).toBeFalsy();
    expect(answerOf(reply)).toMatchObject({ handle: expect.stringMatching(/^jobs-/), kitchen: null });
  });

  it("is a read that repeats safely", async () => {
    const { client } = await connect(withKitchen);
    const tool = (await client.listTools()).tools.find((listed) => listed.name === "get_me");

    expect(tool?.title).toBeTruthy();
    expect(tool?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });

  it("refuses an unknown input and says what it takes", async () => {
    const reply = await modernTool(withKitchen, "get_me", { foo: 1 });

    expect(reply.result.isError).toBe(true);
    expect(answerOf(reply).message).toBe("Unknown input 'foo'. get_me takes no input.");
  });

  // http.ts reads the job's access: a cook's job counts against the cook's own minute, not the minute's
  // reads. Only a request from outside, with CF-Connecting-IP, is counted.
  it("counts as a cook call, not a read", async () => {
    const headers = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      authorization: `Bearer ${noKitchen}`,
      "cf-connecting-ip": "198.51.100.200",
      "mcp-protocol-version": "2025-11-25",
    };
    const post = (body: unknown) => workerFetch(mcpUrl, { method: "POST", headers, body: JSON.stringify(body) });
    const initialize = { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } };
    await (await post({ jsonrpc: "2.0", id: 0, method: "initialize", params: initialize })).body?.cancel();
    const call = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "get_me", arguments: {} } });

    // The binding takes a request while the count is below its limit, so a minute's worth first, then one more.
    for (const body of [Array.from({ length: readsPerMinute }, (_, i) => call(i + 1)), call(100)]) {
      const res = await post(body);
      expect(res.status, await res.clone().text()).toBe(200);
      await res.body?.cancel();
    }
  });
});
