import { env } from "cloudflare:workers";
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import type { Client } from "@modelcontextprotocol/client";
import { decodeJwt } from "jose";
import { afterAll, afterEach, describe, expect, inject, it, vi } from "vitest";
import { routes } from "../src/api/app.ts";
import worker from "../src/index.ts";
import { badShapeMessage } from "../src/mcp/errors.ts";
import * as untrustedModule from "../src/mcp/untrusted.ts";
import { connect } from "./mcp-client.ts";

const fixture = inject("auth");
const cook = fixture.cookU;
const cookId = decodeJwt(cook).sub!;
const origin = "http://localhost:8787";

type Row = {
  id: number;
  user_id: string;
  at: string;
  tool: string;
  outcome: string;
  code: string | null;
  ms: number;
  era: string;
  client: string | null;
  handle: string | null;
  untrusted_text?: { handle: string | null; client: string | null };
};

const clients: Client[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

afterAll(async () => {
  await fetch(`${env.SUPABASE_URL}/rest/v1/cooks?user_id=eq.${cookId}`, { method: "DELETE", headers: { apikey: fixture.secretKey } });
});

async function open(token: string, era: "legacy" | "modern" = "legacy"): Promise<Client> {
  const { client } = await connect(token, era);
  clients.push(client);
  return client;
}

const ownerGet = (path: string) =>
  worker.fetch(new Request(new URL(path, origin), { headers: { authorization: `Bearer ${fixture.owner}` } }), env, createExecutionContext());

const handle = (async () => {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/profiles?select=handle&user_id=eq.${cookId}`, { headers: { apikey: fixture.secretKey } });
  return ((await res.json()) as { handle: string }[])[0]!.handle;
})();

// The rows the owner sees for this test file's cook, newest first. A row is written after the answer,
// so the test waits until the rows meet `ready`.
async function activity(extra = "", ready: (rows: Row[]) => boolean = () => true): Promise<Row[]> {
  let rows: Row[] = [];
  await vi.waitFor(async () => {
    const filter = `handle:"${await handle}"${extra === "" ? "" : ` AND (${extra})`}`;
    const res = await ownerGet(`http://api.localhost:8787/admin/activity?limit=100&filter=${encodeURIComponent(filter)}`);
    expect(res.status).toBe(200);
    rows = ((await res.json()) as { items: Row[] }).items;
    expect(ready(rows)).toBe(true);
  }, { timeout: 10_000 });
  return rows;
}

async function text(client: Client, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string }> {
  const result: any = await client.callTool({ name, arguments: args });
  return { isError: result.isError === true, text: result.content[0].text };
}

const accept = { accept: "application/json, text/event-stream", "content-type": "application/json" };
// A 2026-07-28 request, so the client's name rides in its _meta.
// more.ctx lets a test wait on the activity write that follows the answer.
const modernCall = (
  name: string,
  args: object,
  clientName: string | null,
  token = cook,
  address?: string,
  more: { capabilities?: object; retry?: object; ctx?: ExecutionContext } = {},
) =>
  worker.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { ...accept, ...(address && { "cf-connecting-ip": address }), authorization: `Bearer ${token}`, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          ...more.retry,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": clientName === null ? null : { name: clientName, version: "1" },
            "io.modelcontextprotocol/clientCapabilities": more.capabilities ?? {},
          },
        },
      }),
    }),
    env,
    more.ctx ?? createExecutionContext(),
  );

describe("the activity record holds no personal data", () => {
  it("an activity row holds no arguments, email or token", async () => {
    const notes = "call me at alice@example.com";
    const id = crypto.randomUUID();
    const client = await open(cook);
    // Notes are a finish_cook field: start_cook refuses them, and both calls leave a row.
    expect((await text(client, "start_cook", { id, recipe_id: "carbonara", servings: 2, notes })).isError).toBe(true);
    const put = await text(client, "start_cook", { id, recipe_id: "carbonara", servings: 2 });
    expect(put.isError, put.text).toBe(false);
    const update = await text(client, "finish_cook", { id, notes });
    expect(update.isError, update.text).toBe(false);

    const rows = await activity("tool:start_cook OR tool:finish_cook", (found) => found.length === 3);
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(["at", "client", "code", "era", "handle", "id", "ms", "outcome", "tool", "user_id"]);
    const stored = JSON.stringify(rows);
    for (const secret of [notes, "alice@example.com", "call me", cook, cook.split(".")[1]!, id, "carbonara"]) expect(stored).not.toContain(secret);
    expect(rows.map((row) => `${row.tool}:${row.outcome}`).sort()).toEqual(["finish_cook:ok", "start_cook:ok", "start_cook:refused"]);
    for (const row of rows) expect(row).toMatchObject({ user_id: cookId, era: "legacy" });
  });

  it("clips the client's name to 64 characters", async () => {
    const res = await modernCall("find_recipes", {}, "c".repeat(100));
    expect(res.status, await res.clone().text()).toBe(200);
    await res.body?.cancel();
    const rows = await activity("tool:find_recipes", (found) => found.some((row) => row.era === "modern"));
    expect(rows.find((row) => row.era === "modern")!.client).toBe("c".repeat(64));
  });
});

describe("the activity record of odd input", () => {
  it("writes a row for a client name that ends in an emoji or holds a NUL", async () => {
    const emoji = `${"e".repeat(63)}\u{1F373}`;
    for (const name of [emoji, `nul\u0000name`]) {
      const res = await modernCall("find_cooks", {}, name);
      expect(res.status).toBe(200);
      await res.body?.cancel();
    }
    const rows = await activity("tool:find_cooks", (found) => found.length === 2);
    expect(rows.map((row) => row.client).sort()).toEqual([emoji, "nulname"].sort());
  });

  it("a cook's probe of an owner tool leaves one refused row", async () => {
    const res = await modernCall("review_queue", { kind: "drafts" }, "probe");
    expect(res.status).toBe(200);
    const answer = ((await res.json()) as { result: { isError: boolean; content: { text: string }[] } }).result;
    expect(answer.isError).toBe(true);
    expect(JSON.parse(answer.content[0]!.text)).toEqual({ code: "FORBIDDEN", message: "Only sudo.food's owner can do this.", retryable: false });
    const rows = await activity("tool:review_queue", (found) => found.length === 1);
    expect(rows[0]).toMatchObject({ user_id: cookId, tool: "review_queue", outcome: "refused", code: "403", era: "modern", client: "probe" });
  });
});

describe("a cook's refused owner calls", () => {
  const ownerWords = "Only sudo.food's owner can do this.";

  it("a null clientInfo still gets the 403 words and a row with no client", async () => {
    const res = await modernCall("set_grant", { grant: "limitless", action: "add", account_id: cookId }, null);
    expect(res.status).toBe(200);
    const body = JSON.stringify(await res.json());
    expect(body).toContain("FORBIDDEN");
    expect(body).toContain(ownerWords);
    const rows = await activity("tool:set_grant", (found) => found.length === 1);
    expect(rows[0]).toMatchObject({ outcome: "refused", code: "403", client: null });
  });

  it("a batch of owner calls writes one row", async () => {
    const call = (id: number, name: string, args: Record<string, unknown>) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { ...accept, authorization: `Bearer ${cook}` },
        body: JSON.stringify([call(1, "moderate", { action: "hide", id: cookId }), call(2, "moderate", { action: "hide", id: cookId }), call(3, "remove_cook", { id: cookId })]),
      }),
      env,
      ctx,
    );
    expect(res.status).toBe(403);
    await res.body?.cancel();
    await waitOnExecutionContext(ctx);
    const rows = await activity("tool:moderate OR tool:remove_cook");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tool: "moderate", outcome: "refused", code: "403" });
  });

  it("past the read limit a refused owner call answers 429 and writes no row", async () => {
    const readsPerMinute = inject("readsPerMinute");
    for (let n = 0; n < readsPerMinute; n++) {
      const read = await worker.fetch(new Request(`http://api.localhost:8787/recipes/carbonara`, { headers: { authorization: `Bearer ${fixture.cookV}`, "cf-connecting-ip": "198.51.100.200" } }), env, createExecutionContext());
      await read.body?.cancel();
    }
    const ctx = createExecutionContext();
    const res = await modernCall("review_queue", { kind: "drafts" }, "over", fixture.cookV, "198.51.100.200", { ctx });
    expect(res.status).toBe(429);
    await res.body?.cancel();
    await waitOnExecutionContext(ctx);
    const viaOwner = await ownerGet(`http://api.localhost:8787/admin/activity?filter=${encodeURIComponent("tool:review_queue")}`);
    const items = ((await viaOwner.json()) as { items: Row[] }).items;
    expect(items.filter((row) => row.user_id === decodeJwt(fixture.cookV).sub)).toEqual([]);
  });
});

describe("the activity record of a checkpoint question", () => {
  const forms = { capabilities: { elicitation: { form: {} } } };
  const answered = (requestState: string) => ({ ...forms, retry: { requestState, inputResponses: { answer: { action: "accept", content: { answer: "yes" } } } } });

  // Steps 1 to 6 done as a 2025-era client; step 7, which has a checkpoint, marked done over 2026-07-28.
  async function ask(): Promise<{ id: string; requestState: string }> {
    const client = await open(cook);
    const id = crypto.randomUUID();
    expect((await text(client, "start_cook", { id, recipe_id: "carbonara", servings: 2 })).isError).toBe(false);
    for (let n = 1; n <= 6; n++) expect((await text(client, "update_cook_step", { id, n, state: "done" })).isError).toBe(false);
    const res = await modernCall("update_cook_step", { id, n: 7, state: "done" }, "asker", cook, undefined, forms);
    const reply = (await res.json()) as { result: { resultType: string; requestState: string } };
    expect(reply.result.resultType).toBe("input_required");
    return { id, requestState: reply.result.requestState };
  }

  const refusedRows = async () => {
    const res = await ownerGet(`http://api.localhost:8787/admin/activity?limit=100&filter=${encodeURIComponent("tool:update_cook_step AND outcome:refused")}`);
    return ((await res.json()) as { items: Row[] }).items;
  };

  const refusedCode = async (res: Response) => ((await res.json()) as { error?: { code: number } }).error?.code;

  it("a question writes an input_required row, and a tampered or expired state a refused row", async () => {
    const { id, requestState } = await ask();
    const rows = await activity("tool:update_cook_step AND outcome:input_required", (found) => found.length === 1);
    expect(rows[0]).toMatchObject({ user_id: cookId, outcome: "input_required", code: null, era: "modern", client: "asker" });

    const tampered = `${requestState.slice(0, 10)}${requestState[10] === "A" ? "B" : "A"}${requestState.slice(11)}`;
    expect(await refusedCode(await modernCall("update_cook_step", { id, n: 7, state: "done" }, "asker", cook, undefined, answered(tampered)))).toBe(-32602);
    // Past the state's 10 minutes on the clock the state reads, Date.now. The sign-in's check reads new Date():
    // faked too, it would refuse this file's token once that is a minute old, as on a slow run.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 601_000);
    const expired = await modernCall("update_cook_step", { id, n: 7, state: "done" }, "asker", cook, undefined, answered(requestState));
    clock.mockRestore();
    expect(((await expired.json()) as { result?: { isError?: boolean } }).result?.isError).toBe(true);

    const refused = (await activity("tool:update_cook_step AND outcome:refused", (found) => found.filter((row) => row.client === "asker").length === 2)).filter(
      (row) => row.client === "asker",
    );
    for (const row of refused) expect(row).toMatchObject({ user_id: cookId, tool: "update_cook_step", outcome: "refused", code: "-32602", era: "modern" });
  });

  it("another account's echo of the state writes a refused row for that account", async () => {
    const { id, requestState } = await ask();
    const other = decodeJwt(fixture.cookB).sub!;
    expect(await refusedCode(await modernCall("update_cook_step", { id, n: 7, state: "done" }, "echo", fixture.cookB, undefined, answered(requestState)))).toBe(-32602);
    await vi.waitFor(async () => {
      const rows = (await refusedRows()).filter((row) => row.user_id === other && row.client === "echo");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ code: "-32602", tool: "update_cook_step" });
    });
  });

  const garbage = { retry: { requestState: "v1.garbage.garbage" } };

  it("under the read limit a garbage state answers -32602 and writes one row", async () => {
    const ctx = createExecutionContext();
    const res = await modernCall("update_cook_step", { id: crypto.randomUUID(), n: 7, state: "done" }, "garbage", cook, undefined, { ...garbage, ctx });
    expect(await refusedCode(res)).toBe(-32602);
    await waitOnExecutionContext(ctx);
    const rows = await activity("tool:update_cook_step AND outcome:refused");
    expect(rows.filter((row) => row.client === "garbage")).toHaveLength(1);
  });

  it("a garbage state that names no tool of sudo.food's writes a row that names the method", async () => {
    const res = await modernCall("not_a_tool", {}, "label", cook, undefined, garbage);
    expect(await refusedCode(res)).toBe(-32602);
    const rows = await activity("", (found) => found.some((row) => row.client === "label"));
    expect(rows.filter((row) => row.client === "label").map((row) => row.tool)).toEqual(["tools/call"]);
  });

  it("past the read limit a garbage state answers 429 and writes no row", async () => {
    const address = "198.51.100.201";
    const readsPerMinute = inject("readsPerMinute");
    for (let n = 0; n < readsPerMinute; n++) {
      const read = await worker.fetch(new Request(`http://api.localhost:8787/recipes/carbonara`, { headers: { authorization: `Bearer ${fixture.cookV}`, "cf-connecting-ip": address } }), env, createExecutionContext());
      await read.body?.cancel();
    }
    const ctx = createExecutionContext();
    const res = await modernCall("update_cook_step", { id: crypto.randomUUID(), n: 7, state: "done" }, "flood", fixture.cookV, address, { ...garbage, ctx });
    expect(res.status).toBe(429);
    await res.body?.cancel();
    await waitOnExecutionContext(ctx);
    const other = decodeJwt(fixture.cookV).sub!;
    expect((await refusedRows()).filter((row) => row.user_id === other && row.client === "flood")).toEqual([]);
  });
});

describe("the activity record", () => {
  it("each tool call writes one row with its outcome", async () => {
    const client = await open(cook);
    expect((await text(client, "look_up", { kind: "equipment" })).isError).toBe(false);
    expect((await text(client, "look_up", { kind: "techniques", id: "no-such-technique" })).isError).toBe(true);
    expect((await text(client, "look_up", {})).isError).toBe(true);

    const ok = await activity("tool:look_up AND outcome:ok", (rows) => rows.length === 1);
    expect(ok[0]).toMatchObject({ outcome: "ok", code: null, era: "legacy" });
    expect(ok[0]!.ms).toBeGreaterThanOrEqual(0);

    const failed = await activity("tool:look_up AND (outcome:refused OR outcome:tool_error)", (rows) => rows.length === 2);
    expect(failed.map(({ outcome, code }) => ({ outcome, code })).sort((a, b) => a.outcome.localeCompare(b.outcome))).toEqual([
      { outcome: "refused", code: "-32602" },
      { outcome: "tool_error", code: "NOT_FOUND" },
    ]);
  });

  it("an answer that fails the tool's output schema is a tool error, not ok", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(untrustedModule, "untrusted").mockReturnValue(JSON.stringify({ items: "not a list" }));
    const answer = await text(await open(cook), "look_up", { kind: "techniques" });
    expect(answer.isError).toBe(true);
    // The mismatch repeats on every call, and a retried write would make a second draft.
    expect(JSON.parse(answer.text)).toEqual({ code: "SERVICE_ERROR", message: badShapeMessage, retryable: false });

    const rows = await activity("tool:look_up AND outcome:tool_error", (found) => found.some((row) => row.code === "SERVICE_ERROR"));
    expect(rows.filter((row) => row.code === "SERVICE_ERROR")).toHaveLength(1);
  });

  it("the owner's tools/list holds fourteen tools, and a cook's holds none of them", async () => {
    const ownerTools = routes.filter((route) => route["x-access"] === "owner").map((route) => route.operationId);
    expect(ownerTools).toHaveLength(14);
    for (const name of ["list_activity", "add_exemption", "remove_exemption", "add_pool_pass", "remove_pool_pass", "credit_recipe"]) expect(ownerTools).toContain(name);
    const owned = (await (await open(fixture.owner)).listTools()).tools.map((tool) => tool.name);
    const cooks = (await (await open(cook)).listTools()).tools.map((tool) => tool.name);
    for (const name of ownerTools) {
      expect(owned).toContain(name);
      expect(cooks).not.toContain(name);
    }
  });

  it("a failed insert never fails the tool call", async () => {
    const real = globalThis.fetch;
    let inserts = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if ((input instanceof Request ? input.url : String(input)).includes("/rpc/record_mcp_activity")) {
        inserts++;
        return new Response("the database broke", { status: 500 });
      }
      return real(input, init);
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const answer = await text(await open(cook), "look_up", { kind: "equipment" });
    expect(answer.isError).toBe(false);

    await vi.waitFor(() => expect(inserts).toBe(1));
    await vi.waitFor(() => expect(error.mock.calls.filter(([message]) => String(message).startsWith("activity:"))).toHaveLength(1));
    const logged = JSON.stringify(error.mock.calls);
    for (const secret of [cookId, cook, "look_up"]) expect(logged).not.toContain(secret);
  });

  it("list_activity shows the handle, newest first", async () => {
    const client = await open(cook);
    await text(client, "find_recipes", { limit: 1 });
    await text(client, "look_up", { kind: "techniques", id: "no-such-technique" });
    const latest = await activity("", (rows) => rows[0]?.tool === "look_up" && rows.some((row) => row.tool === "find_recipes"));
    const times = latest.map((row) => Date.parse(row.at));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(latest[0]!.handle).toBe(await handle);

    const owner = await open(fixture.owner);
    const viaChat = await text(owner, "review_queue", { kind: "activity", filter: `handle:"${await handle}"`, limit: 2 });
    expect(viaChat.isError).toBe(false);
    const page = JSON.parse(viaChat.text) as { items: Row[]; next: string };
    expect(page.items).toHaveLength(2);
    expect(page.next).not.toBe("");
    expect(page.items[0]!.untrusted_text?.handle).toBe(await handle);

    const second = await ownerGet(`http://api.localhost:8787/admin/activity?limit=2&next=${page.next}&filter=${encodeURIComponent(`handle:"${await handle}"`)}`);
    const rest = ((await second.json()) as { items: Row[] }).items;
    expect(rest.every((row) => !page.items.some((seen) => seen.id === row.id))).toBe(true);
  });

  it("a cook cannot read the activity", async () => {
    const res = await worker.fetch(new Request(`http://api.localhost:8787/admin/activity`, { headers: { authorization: `Bearer ${cook}` } }), env, createExecutionContext());
    expect(res.status).toBe(403);
  });

  it("rows older than 90 days go at upkeep", async () => {
    await activity("", (rows) => rows.length > 0);
    expect((await fetch(`${fixture.setupUrl}/activity/${cookId}/age/91`, { method: "POST" })).status).toBe(204);
    // With no Storage key the run deletes no stored file, which tests/cron.test.ts counts.
    await worker.scheduled(createScheduledController({ cron: "17 * * * *" }), { ...env, SUPABASE_S3_ACCESS_KEY_ID: "" });
    expect(await activity()).toEqual([]);

    expect((await text(await open(cook), "look_up", { kind: "equipment" })).isError).toBe(false);
    expect(await activity("", (rows) => rows.length === 1)).toHaveLength(1);
  });
});
