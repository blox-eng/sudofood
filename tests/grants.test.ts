import { env, exports } from "cloudflare:workers";
import { decodeJwt } from "jose";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { isExempt, resetExemptions } from "../src/limits.ts";
import { answerOf, modernTool, noForms } from "./mcp-client.ts";

const fixture = inject("auth");
const [cookLimitless, cookOrdinary, cookGranted] = fixture.grantCooks as [string, string, string];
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

describe("the owner's grant tools", () => {
  const account_id = idOf(cookGranted);
  const grants = [
    { grant: "limitless", action: "add" },
    { grant: "limitless", action: "remove" },
    { grant: "pool_pass", action: "add" },
    { grant: "pool_pass", action: "remove" },
  ];

  it("are the owner's alone", async () => {
    for (const grant of grants) {
      const reply = await modernTool(cookOrdinary, "set_grant", { ...grant, account_id, confirm: true });
      expect(JSON.stringify(reply)).toMatch(/Only sudo.food's owner can do this|not found|Unknown tool/i);
    }
    expect(await grantsOf(account_id)).toBe("");
  });

  it("ask the owner to confirm in a form that names the account, and grant on accept", async () => {
    const asked = await modernTool(fixture.owner, "set_grant", { grant: "limitless", action: "add", account_id });
    expect(asked.result.resultType).toBe("input_required");
    const form = asked.result.inputRequests.confirm;
    expect(JSON.stringify(form)).toMatch(/Make grants-[0-9a-f]+ limitless\?/);

    const granted = await modernTool(fixture.owner, "set_grant", { grant: "limitless", action: "add", account_id }, {
      requestState: asked.result.requestState,
      inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
    });
    expect(answerOf(granted)).toMatchObject({ account_id, grant: "limitless", granted: true });
    expect(await grantsOf(account_id)).toBe("limitless");
  });

  it("change nothing on decline or cancel", async () => {
    const asked = await modernTool(fixture.owner, "set_grant", { grant: "pool_pass", action: "add", account_id });
    const declined = await modernTool(fixture.owner, "set_grant", { grant: "pool_pass", action: "add", account_id }, {
      requestState: asked.result.requestState,
      inputResponses: { confirm: { action: "decline" } },
    });
    expect(answerOf(declined)).toMatchObject({ done: false, message: "Not done. Nothing changed." });
    const cancelled = await modernTool(fixture.owner, "set_grant", { grant: "pool_pass", action: "add", account_id }, {
      requestState: asked.result.requestState,
      inputResponses: { confirm: { action: "cancel" } },
    });
    expect(answerOf(cancelled)).toMatchObject({ done: false });
    expect(await grantsOf(account_id)).toBe("limitless");
  });

  it("refuse an answer meant for another call", async () => {
    const asked = await modernTool(fixture.owner, "set_grant", { grant: "pool_pass", action: "add", account_id });
    const other = await modernTool(fixture.owner, "set_grant", { grant: "pool_pass", action: "add", account_id: idOf(cookOrdinary) }, {
      requestState: asked.result.requestState,
      inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
    });
    expect(JSON.stringify(other)).toContain("This answer is for another call. Call the tool again.");
    expect(await grantsOf(idOf(cookOrdinary))).toBe("");
  });

  it("refuse an answer meant for another tool", async () => {
    const ordinary = idOf(cookOrdinary);
    const asked = await modernTool(fixture.owner, "set_grant", { grant: "limitless", action: "add", account_id: ordinary });
    const other = await modernTool(fixture.owner, "set_grant", { grant: "limitless", action: "remove", account_id: ordinary }, {
      requestState: asked.result.requestState,
      inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
    });
    expect(JSON.stringify(other)).toContain("This answer is for another call. Call the tool again.");
    expect(await grantsOf(ordinary)).toBe("");
  });

  it("refuse an answer that comes after ten minutes", async () => {
    const ordinary = idOf(cookOrdinary);
    const asked = await modernTool(fixture.owner, "set_grant", { grant: "limitless", action: "add", account_id: ordinary });
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 601_000);
    let late: unknown;
    try {
      late = await modernTool(fixture.owner, "set_grant", { grant: "limitless", action: "add", account_id: ordinary }, {
        requestState: asked.result.requestState,
        inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
      });
    } finally {
      vi.restoreAllMocks();
    }
    expect(JSON.stringify(late)).not.toContain('"granted":true');
    expect(await grantsOf(ordinary)).toBe("");
  });

  it("ask in a form even when the call already says confirm: true", async () => {
    const asked = await modernTool(fixture.owner, "set_grant", { grant: "limitless", action: "add", account_id: idOf(cookOrdinary), confirm: true });
    expect(asked.result.resultType).toBe("input_required");
    expect(await grantsOf(idOf(cookOrdinary))).toBe("");
  });

  it("say only what will happen: no pool pass to take back with limitless", async () => {
    const asked = await modernTool(fixture.owner, "set_grant", { grant: "limitless", action: "remove", account_id });
    const form = JSON.stringify(asked.result.inputRequests.confirm);
    expect(form).toMatch(/Take limitless back from grants-[0-9a-f]+\?/);
    expect(form).not.toContain("pool pass");
  });

  it("refuse a change that cannot happen before any form", async () => {
    const ordinary = idOf(cookOrdinary);
    const first = await modernTool(fixture.owner, "set_grant", { grant: "pool_pass", action: "add", account_id: ordinary });
    expect(first.result?.resultType).not.toBe("input_required");
    expect(JSON.stringify(first)).toContain("Make the account limitless first.");
    for (const grant of ["pool_pass", "limitless"]) {
      const none = await modernTool(fixture.owner, "set_grant", { grant, action: "remove", account_id: ordinary });
      expect(none.result?.resultType, grant).not.toBe("input_required");
      expect(JSON.stringify(none), grant).toContain("That account has no such grant.");
    }
  });

  it("take confirm: true from a client with no forms, and ask in words without it", async () => {
    const words = await modernTool(fixture.owner, "set_grant", { grant: "pool_pass", action: "add", account_id }, {}, noForms);
    expect(answerOf(words)).toMatchObject({ confirm_needed: true, account_id });
    expect(await grantsOf(account_id)).toBe("limitless");
    const done = await modernTool(fixture.owner, "set_grant", { grant: "pool_pass", action: "add", account_id, confirm: true }, {}, noForms);
    expect(answerOf(done)).toMatchObject({ grant: "pool_pass", granted: true });
    expect(await grantsOf(account_id)).toBe("limitless,pool_pass");
  });

  it("say what to fix: no such account, limitless first, no such grant", async () => {
    const nobody = await modernTool(fixture.owner, "set_grant", { grant: "limitless", action: "add", account_id: "00000000-0000-4000-8000-000000000000", confirm: true }, {}, noForms);
    expect(JSON.stringify(nobody)).toContain("No account has that id.");
    const first = await modernTool(fixture.owner, "set_grant", { grant: "pool_pass", action: "add", account_id: idOf(cookOrdinary), confirm: true }, {}, noForms);
    expect(JSON.stringify(first)).toContain("Make the account limitless first.");
    const none = await modernTool(fixture.owner, "set_grant", { grant: "pool_pass", action: "remove", account_id: idOf(cookOrdinary), confirm: true }, {}, noForms);
    expect(JSON.stringify(none)).toContain("That account has no such grant.");
  });

  it("take limitless back with the pool pass", async () => {
    const asked = await modernTool(fixture.owner, "set_grant", { grant: "limitless", action: "remove", account_id }, {}, noForms);
    expect(answerOf(asked).message).toMatch(/Take limitless back from grants-[0-9a-f]+\? Their pool pass goes too\./);
    const removed = await modernTool(fixture.owner, "set_grant", { grant: "limitless", action: "remove", account_id, confirm: true }, {}, noForms);
    expect(answerOf(removed)).toMatchObject({ grant: "limitless", granted: false });
    expect(await grantsOf(account_id)).toBe("");
  });
});

// The account's grants, as the database holds them, comma-joined.
async function grantsOf(account: string): Promise<string> {
  const res = await fetch(`${fixture.setupUrl}/grants/${account}`);
  expect(res.status).toBe(200);
  return res.text();
}

describe("me", () => {
  const me = async (token: string) => {
    const res = await exports.default.fetch(new Request("http://api.localhost:8787/me", { headers: { authorization: `Bearer ${token}` } }));
    expect(res.status).toBe(200);
    return res.json() as Promise<Record<string, unknown>>;
  };

  it("shows a new account at level 0, with the 👍 to level 1", async () => {
    expect(await me(cookLimitless)).toMatchObject({ level: 0, score: 0, next_score: 3, limitless: false, next: "3 more 👍 to level 1" });
  });

  it("counts a real cook's 👍 on your recipe twice: the recipe and the 👍", async () => {
    const res = await fetch(`${fixture.setupUrl}/votes/${idOf(cookOrdinary)}/${idOf(cookGranted)}/1`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await me(cookOrdinary)).toMatchObject({ level: 0, score: 2, next_score: 3, next: "1 more 👍 to level 1" });
  });

  it("says nothing more to climb at level 3", async () => {
    const res = await fetch(`${fixture.setupUrl}/votes/${idOf(cookGranted)}/${idOf(cookOrdinary)}/15`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await me(cookGranted)).toMatchObject({ level: 3, score: 30, next_score: null, next: null });
  });

  it("says when an account is limitless", async () => {
    expect(await grant(cookLimitless, "limitless")).toBe("ok");
    expect(await me(cookLimitless)).toMatchObject({ limitless: true });
    expect(await grant(cookLimitless, "limitless", "DELETE")).toBe("ok");
  });
});
