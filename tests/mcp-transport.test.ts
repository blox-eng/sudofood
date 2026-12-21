import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { routes } from "../src/api/app.ts";
import { authenticate } from "../src/auth/verify.ts";
import worker from "../src/index.ts";
import { readAllowed } from "../src/limits.ts";
import { jobs } from "../src/mcp/jobs.ts";
import { connect } from "./mcp-client.ts";

vi.mock("../src/auth/verify.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/auth/verify.ts")>();
  return { ...original, authenticate: vi.fn(original.authenticate) };
});

vi.mock("../src/limits.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/limits.ts")>();
  return { ...original, readAllowed: vi.fn(original.readAllowed) };
});

const fixture = inject("auth");
const modern = "2026-07-28";
const accept = { accept: "application/json, text/event-stream", "content-type": "application/json" };
const bearer = { authorization: `Bearer ${fixture.cookA}` };
// A job of a route's name replaces that route's tool.
const toolCount = new Set([...routes.filter((route) => route["x-access"] !== "owner").map((route) => route.operationId), ...jobs.filter((job) => job.access !== "owner").map((job) => job.name)]).size;

const send = (init: RequestInit) => worker.fetch(new Request("http://localhost/mcp", init), env, createExecutionContext());
const rpc = (body: unknown, headers: Record<string, string> = {}) =>
  send({ method: "POST", headers: { ...accept, ...bearer, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

async function messages(res: Response): Promise<any[]> {
  const text = await res.text();
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) return [JSON.parse(text)].flat();
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)));
}

const initialize = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};
const legacyCall = (id: number, name: string, args: object = {}) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

// A 2026-07-28 request: the revision, the client and its capabilities ride in every request's _meta.
function modernRequest(method: string, params: Record<string, unknown> = {}, version = modern) {
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": version,
    "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  return { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta } };
}

const modernHeaders = (method: string, version = modern, name?: string): Record<string, string> => ({
  "mcp-protocol-version": version,
  "mcp-method": method,
  ...(name === undefined ? {} : { "mcp-name": name }),
});

const hsts = "max-age=31536000; includeSubDomains";
function expectSealed(res: Response, origin: string) {
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("strict-transport-security")).toBe(hsts);
  expect(res.headers.get("access-control-allow-origin")).toBe(origin);
}

afterEach(() => vi.restoreAllMocks());

describe("MCP over HTTP, with no sessions", () => {
  it("lets a 2025-11-25 client initialize and list tools with no session id", async () => {
    const init = await rpc(initialize);
    expect(init.status).toBe(200);
    expect((await messages(init))[0].result.serverInfo.name).toBe("sudo.food");
    expect(init.headers.get("mcp-session-id")).toBeNull();

    const list = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "mcp-protocol-version": "2025-11-25" });
    expect(list.status).toBe(200);
    expect((await messages(list))[0].result.tools).toHaveLength(toolCount);
  });

  it("names sudo.food's title, site and icons in its serverInfo, so a connector list can show them", async () => {
    const init = await rpc(initialize);
    const site = "http://localhost:8787";

    expect((await messages(init))[0].result.serverInfo).toMatchObject({
      name: "sudo.food",
      title: "sudo.food",
      websiteUrl: `${site}/`,
      icons: [
        { src: `${site}/favicon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
        { src: `${site}/icon-512.png`, mimeType: "image/png", sizes: ["512x512"] },
      ],
    });
  });

  it("lets a 2026-07-28 client discover the server", async () => {
    const res = await rpc(modernRequest("server/discover"), modernHeaders("server/discover"));

    expect(res.status).toBe(200);
    const [answer] = await messages(res);
    expect(answer.result.resultType).toBe("complete");
    // 2026-07-28 names the server in the result's _meta.
    expect(answer.result._meta["io.modelcontextprotocol/serverInfo"].name).toBe("sudo.food");
  });

  it("lists every tool to a 2026-07-28 client", async () => {
    const res = await rpc(modernRequest("tools/list"), modernHeaders("tools/list"));

    expect(res.status).toBe(200);
    expect((await messages(res))[0].result.tools).toHaveLength(toolCount);
  });

  it("serves the SDK's own 2026-07-28 client a tool call", async () => {
    const { client } = await connect(fixture.cookA, "modern");
    try {
      const result: any = await client.callTool({ name: "get_recipe", arguments: { id: "carbonara" } });
      expect(result.isError, result.content[0].text).toBeFalsy();
      expect(JSON.parse(result.content[0].text).id).toBe("carbonara");
    } finally {
      await client.close();
    }
  });

  it("refuses a 2026-07-28 tools/call whose Mcp-Name is not the tool it calls", async () => {
    const body = modernRequest("tools/call", { name: "find_recipes", arguments: {} });
    const res = await rpc(body, modernHeaders("tools/call", modern, "get_recipe"));

    expect(res.status).toBe(400);
    expect((await messages(res))[0].error.code).toBe(-32020);
  });

  it("refuses a protocol version it does not speak", async () => {
    const res = await rpc(modernRequest("server/discover", {}, "1999-01-01"), modernHeaders("server/discover", "1999-01-01"));

    expect(res.status).toBe(400);
    expect((await messages(res))[0].error.code).toBe(-32022);
  });

  it("answers GET and DELETE 405 with allow: POST", async () => {
    for (const method of ["GET", "DELETE"]) {
      const res = await send({ method, headers: bearer });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow"), method).toBe("POST");
      await res.body?.cancel();
    }
  });

  it("ignores an old Mcp-Session-Id and serves the request", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "mcp-session-id": "abc", "mcp-protocol-version": "2025-11-25" });

    expect(res.status).toBe(200);
    expect((await messages(res))[0].result.tools).toHaveLength(toolCount);
  });

  it("answers a body over 64 KiB 413, with CORS and the security headers, before it checks the token", async () => {
    vi.mocked(authenticate).mockClear();
    const big = JSON.stringify(legacyCall(1, "find_recipes", { filter: "x".repeat(65_536) }));

    const res = await send({ method: "POST", headers: { ...accept, origin: "https://claude.ai" }, body: big });

    expect(res.status).toBe(413);
    expectSealed(res, "https://claude.ai");
    expect(JSON.stringify(await res.json())).toContain("64 KiB");
    expect(authenticate).not.toHaveBeenCalled();
  });

  it("answers an error it did not expect 500, with CORS and the security headers", async () => {
    vi.mocked(authenticate).mockRejectedValueOnce(new Error("boom"));

    const res = await rpc(initialize, { origin: "https://claude.ai" });

    expect(res.status).toBe(500);
    expectSealed(res, "https://claude.ai");
    expect(JSON.stringify(await res.json())).not.toContain("boom");
  });
});

// me answers the served cook's handle: cook A has one, cook B has none.
async function handleServed(res: Response): Promise<string | null> {
  expect(res.status).toBe(200);
  const [answer] = await messages(res);
  expect(answer.result.isError, JSON.stringify(answer)).toBeFalsy();
  return JSON.parse(answer.result.content[0].text).handle;
}

describe("who is served", () => {
  const cookB = { authorization: `Bearer ${fixture.cookB}` };

  it("serves each request as its own token's cook, back to back through one handler, in both eras", async () => {
    const legacy = { "mcp-protocol-version": "2025-11-25" };
    const modernMe = modernRequest("tools/call", { name: "me", arguments: {} });
    const modernMeHeaders = modernHeaders("tools/call", modern, "me");

    for (let round = 0; round < 2; round++) {
      expect(await handleServed(await rpc(legacyCall(1, "me"), legacy))).toBe(fixture.handleA);
      expect(await handleServed(await rpc(legacyCall(2, "me"), { ...legacy, ...cookB }))).toBeNull();
      expect(await handleServed(await rpc(modernMe, modernMeHeaders))).toBe(fixture.handleA);
      expect(await handleServed(await rpc(modernMe, { ...modernMeHeaders, ...cookB }))).toBeNull();
    }
  });

  it("serves cook B as cook B whatever session id or subject header names cook A", async () => {
    const sub = JSON.parse(atob(fixture.cookA.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).sub;
    const init = await rpc(initialize);
    await init.body?.cancel();

    const res = await rpc(legacyCall(1, "me"), { "mcp-protocol-version": "2025-11-25", "mcp-session-id": "abc", "x-sudofood-subject": sub, ...cookB });
    expect(await handleServed(res)).toBeNull();
  });
});

describe("change notifications", () => {
  it("refuses subscriptions/listen before any stream opens, with CORS and the security headers", async () => {
    vi.mocked(authenticate).mockClear();
    const res = await rpc(modernRequest("subscriptions/listen", { notifications: {} }), { ...modernHeaders("subscriptions/listen"), origin: "https://claude.ai" });

    expect(res.status).toBe(400);
    expectSealed(res, "https://claude.ai");
    const [answer] = await messages(res);
    expect(answer.error.code).toBe(-32601);
    expect(answer.error.message).toContain("sends no notifications");
    expect(authenticate).not.toHaveBeenCalled();
  });
});

describe("modern reads", () => {
  it("counts a 2026-07-28 read as one and a cook tool as none", async () => {
    vi.mocked(readAllowed).mockClear();
    const read = await rpc(modernRequest("tools/call", { name: "get_recipe", arguments: { id: "carbonara" } }), modernHeaders("tools/call", modern, "get_recipe"));
    await read.body?.cancel();
    const own = await rpc(modernRequest("tools/call", { name: "me", arguments: {} }), modernHeaders("tools/call", modern, "me"));
    await own.body?.cancel();

    expect([read.status, own.status]).toEqual([200, 200]);
    expect(vi.mocked(readAllowed).mock.calls.map((args) => args[3])).toEqual([1, 0]);
  });
});

describe("legacy batches", () => {
  it("refuses a batch of 21 calls with the batch words", async () => {
    const batch = Array.from({ length: 21 }, (_, i) => legacyCall(i + 1, "find_recipes"));

    const res = await rpc(batch);

    expect(res.status).toBe(400);
    expect((await res.json()) as unknown).toMatchObject({ error: { code: -32600, message: "Send at most 20 calls in one batch." } });
  });

  it("counts the reads in a batch with a cook call as before: the cook call is free", async () => {
    vi.mocked(readAllowed).mockClear();

    const res = await rpc([legacyCall(1, "me"), legacyCall(2, "get_recipe", { id: "carbonara" })], { "mcp-protocol-version": "2025-11-25" });

    expect(res.status).toBe(200);
    const answers = (await messages(res)).filter((message) => message.id !== undefined);
    expect(answers.map((answer) => answer.id).sort()).toEqual([1, 2]);
    for (const answer of answers) expect(answer.result.isError, JSON.stringify(answer)).toBeFalsy();
    expect(readAllowed).toHaveBeenCalledOnce();
    expect(vi.mocked(readAllowed).mock.calls[0]![3]).toBe(1);
  });
});
