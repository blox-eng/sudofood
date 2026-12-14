import { env, exports } from "cloudflare:workers";
import { decodeJwt } from "jose";
import { afterEach, describe, expect, inject, it } from "vitest";
import { isExempt, resetExemptions } from "../src/limits.ts";

const fixture = inject("auth");
const [cookLimitless, cookOrdinary] = fixture.grantCooks as [string, string, string];
const cooksPerMinute = inject("cooksPerMinute");
const idOf = (token: string) => decodeJwt(token).sub as string;

const grant = async (token: string, kind: "limitless" | "pool_pass", method: "POST" | "DELETE" = "POST") => {
  const res = await fetch(`${fixture.setupUrl}/grants/${idOf(token)}/${kind}`, { method });
  expect(res.status).toBe(200);
  return res.text();
};

// --- raw JSON-RPC, as tests/limits.test.ts sends it ---
const accept = { accept: "application/json, text/event-stream", "content-type": "application/json" };
const rpc = (body: unknown, headers: Record<string, string>) =>
  exports.default.fetch(new Request("http://localhost/mcp", { method: "POST", headers: { ...accept, ...headers }, body: JSON.stringify(body) }));
const maxBatch = 20;
const tool = (id: number, name: string) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });
let lastOctet = 0;
const newAddress = () => `198.51.101.${++lastOctet}`;

async function open(token: string): Promise<Record<string, string>> {
  const headers = { authorization: `Bearer ${token}`, "cf-connecting-ip": newAddress() };
  const init = { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } };
  await (await rpc(init, headers)).body?.cancel();
  const session = { ...headers, "mcp-protocol-version": "2025-11-25" };
  await (await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, session)).body?.cancel();
  return session;
}

// cooksPerMinute + 5 single calls; the status of each.
async function calls(session: Record<string, string>, n: number): Promise<number[]> {
  const statuses: number[] = [];
  for (let at = 0; at < n; at += maxBatch) {
    const batch = Array.from({ length: Math.min(maxBatch, n - at) }, (_, i) => tool(at + i + 1, "get_kitchen"));
    const res = await rpc(batch, session);
    statuses.push(res.status);
    await res.body?.cancel();
  }
  return statuses;
}

afterEach(() => resetExemptions());

describe("limitless and the per-minute limits", () => {
  it("lets a limitless account past the minute's tool calls", async () => {
    expect(await grant(cookLimitless, "limitless")).toBe("ok");
    resetExemptions();
    expect(await calls(await open(cookLimitless), cooksPerMinute + 5)).not.toContain(429);
  });

  it("stops an ordinary account at the minute's tool calls", async () => {
    expect(await calls(await open(cookOrdinary), cooksPerMinute + 5)).toContain(429);
  });

  it("stops the account again once the owner takes limitless back", async () => {
    expect(await grant(cookLimitless, "limitless", "DELETE")).toBe("ok");
    resetExemptions();
    expect(await calls(await open(cookLimitless), cooksPerMinute + 5)).toContain(429);
  });

  it("counts an account as not exempt when the lookup fails", async () => {
    expect(await grant(cookLimitless, "limitless")).toBe("ok");
    const broken = { ...env, SUPABASE_SECRET_KEY: "" } as Env;
    resetExemptions();
    expect(await isExempt(broken, idOf(cookLimitless))).toBe(false);
    resetExemptions();
    expect(await isExempt(env, idOf(cookLimitless))).toBe(true);
    expect(await grant(cookLimitless, "limitless", "DELETE")).toBe("ok");
  });
});
