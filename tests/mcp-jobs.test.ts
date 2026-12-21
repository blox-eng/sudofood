import { env } from "cloudflare:workers";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/client/validators/cf-worker";
import { inputRequired, type ServerContext } from "@modelcontextprotocol/server";
import { decodeJwt } from "jose";
import { beforeAll, describe, expect, inject, it, vi } from "vitest";
import { done, failed } from "../src/mcp/errors.ts";
import { type Job, type JobTools, ownRoutes, strictInput, withParts } from "../src/mcp/jobs.ts";
import { stateCodec } from "../src/mcp/server.ts";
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

// A state signed for this account, as the retry of a form echoes it.
const signedState = async (token: string) => {
  const ctx = { mcpReq: { method: "tools/call" }, http: { authInfo: { extra: { caller: { cookId: decodeJwt(token).sub } } } } };
  return (await stateCodec(env)).mint({ kind: "confirm", tool: "publish_recipe", argsHash: "x" }, ctx as unknown as ServerContext);
};

describe("a job's request state", () => {
  it("refuses an expired state in the words of an expired form", async () => {
    const requestState = await signedState(noKitchen);
    // Past the state's 10 minutes on the clock the state reads, Date.now. The sign-in's check reads new Date(), so it stays real.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 660_000);
    const reply = await modernTool(noKitchen, "get_me", {}, { requestState });
    clock.mockRestore();

    expect(reply.result?.isError, JSON.stringify(reply)).toBe(true);
    expect(answerOf(reply).message).toBe("This confirm form expired. Call the tool again to be asked again.");
  });

  it("refuses a state on a job that asks no form, as the state is for another call", async () => {
    const reply = await modernTool(noKitchen, "get_me", {}, { requestState: await signedState(noKitchen) });

    expect(reply.result?.isError, JSON.stringify(reply)).toBe(true);
    expect(answerOf(reply).message).toBe("This answer is for another call. Call the tool again.");
  });
});

describe("a job's tools", () => {
  const job: Job = {
    name: "tiny",
    title: "Tiny",
    description: "A job for this test.",
    effect: "read",
    idempotent: true,
    access: "public",
    input: strictInput("tiny", {}),
    routes: ["list_recipes"],
    run: async () => done([]),
  };
  const tools: JobTools = { state: undefined, answer: async () => done([]), read: async () => new Response("{}") };

  it("call only the routes the job names", async () => {
    const own = ownRoutes(job, tools);

    expect(() => own.answer("delete_cook", {})).toThrow("tiny calls delete_cook, which its routes do not name");
    expect(() => own.read("delete_cook", {})).toThrow("tiny calls delete_cook, which its routes do not name");
    expect((await own.answer("list_recipes", {})).outcome).toBe("ok");
    expect((await own.read("list_recipes", {})).ok).toBe(true);
  });
});

describe("withParts", () => {
  it("adds the parts to the answer's JSON and keeps its other content, such as a cover link", () => {
    const link = { type: "resource_link" as const, uri: "https://example.test/cover", name: "cover of carbonara" };
    const answer = withParts(done([{ type: "text", text: JSON.stringify({ id: "carbonara" }) }, link]), { versions: { items: [] } });

    expect(answer.outcome).toBe("ok");
    expect(answer.result).toEqual({
      content: [{ type: "text", text: JSON.stringify({ id: "carbonara", versions: { items: [] } }) }, link],
      structuredContent: { id: "carbonara", versions: { items: [] } },
    });
  });

  it("passes a tool error and a form through untouched", () => {
    const error = failed(404, "No recipe has that id.");
    const form = { result: inputRequired({ inputRequests: {}, requestState: "s" }), outcome: "input_required" as const };

    expect(withParts(error, { versions: null })).toBe(error);
    expect(withParts(form, { versions: null })).toBe(form);
  });
});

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

