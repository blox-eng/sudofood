import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import type { Client } from "@modelcontextprotocol/client";
import { decodeJwt } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, onTestFinished, vi } from "vitest";
import { ownerId } from "../src/api/routes/owner.ts";
import worker from "../src/index.ts";
import { connect } from "./mcp-client.ts";

const fixture = inject("auth");
const origin = "http://localhost:8787";
const ownerOnly = "Only sudo.food's owner can do this.";
const signInUnavailable = "Sign-in is unavailable; reading still works.";
const ownerTools = ["list_drafts", "publish_draft", "reject_draft", "list_reports", "list_activity", "hide_cook", "remove_cook"];

const author = fixture.cookT;
const authorId = decodeJwt(author).sub!;
const service = { apikey: fixture.secretKey, "content-type": "application/json" };
const rest = (path: string, init: RequestInit = {}) =>
  fetch(`${env.SUPABASE_URL}/rest/v1${path}`, { ...init, headers: { ...service, ...(init.headers as Record<string, string>) } });

const call = (path: string, init: RequestInit = {}, overrides: Partial<Env> = {}) =>
  worker.fetch(new Request(new URL(path, origin), init), { ...env, ...overrides }, createExecutionContext());
const send = (token: string | undefined, method: string, path: string, body?: unknown, overrides: Partial<Env> = {}) =>
  call(
    path,
    {
      method,
      headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    overrides,
  );

// The MCP endpoint, spoken in the 2025-era protocol without the SDK client, so a test can change the env.
const accept = { accept: "application/json, text/event-stream", "content-type": "application/json" };
const rpc = (token: string, body: unknown, overrides: Partial<Env> = {}, version?: string) =>
  worker.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { ...accept, authorization: `Bearer ${token}`, ...(version && { "mcp-protocol-version": version }) },
      body: JSON.stringify(body),
    }),
    { ...env, ...overrides },
    createExecutionContext(),
  );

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

async function listedTools(token: string, overrides: Partial<Env> = {}): Promise<string[]> {
  const opened = await rpc(token, initialize, overrides);
  expect(opened.status).toBe(200);
  await opened.body?.cancel();
  const res = await rpc(token, { jsonrpc: "2.0", id: 1, method: "tools/list" }, overrides, "2025-11-25");
  expect(res.status).toBe(200);
  const [answer] = await messages(res);
  return answer.result.tools.map((tool: { name: string }) => tool.name);
}

const clients: Client[] = [];
async function open(token: string): Promise<Client> {
  const { client } = await connect(token);
  clients.push(client);
  return client;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

afterAll(async () => {
  await rest(`/cooks?user_id=eq.${authorId}`, { method: "DELETE" });
});

let carbonara: Record<string, unknown> | undefined;
async function newDraft(): Promise<{ recipe_id: string; version: number; title: string }> {
  if (carbonara === undefined) {
    const res = await send(author, "GET", "http://api.localhost:8787/recipes/carbonara/versions/1");
    carbonara = ((await res.json()) as { body: Record<string, unknown> }).body;
  }
  const title = `Owner carbonara ${crypto.randomUUID().slice(0, 8)}`;
  const res = await send(author, "POST", "http://api.localhost:8787/recipes", { ...carbonara, title });
  expect(res.status).toBe(201);
  return { ...((await res.json()) as { recipe_id: string; version: number }), title };
}

const draftStatus = async (recipeId: string) => (await (await rest(`/recipe_versions?select=status&recipe_id=eq.${recipeId}`)).json()) as { status: string }[];

async function doneCook(): Promise<string> {
  const id = crypto.randomUUID();
  expect((await send(author, "PUT", `http://api.localhost:8787/cooks/${id}`, { recipe_id: "carbonara", servings: 2 })).status).toBe(201);
  expect((await send(author, "PATCH", `http://api.localhost:8787/cooks/${id}`, { status: "done", notes: "Silky." })).status).toBe(200);
  return id;
}

// Other files list the published catalog as the starter library, so a recipe published here leaves
// as soon as it is checked.
async function unpublishRecipe(slug: string) {
  expect((await fetch(`${fixture.setupUrl}/versions/${slug}/1`, { method: "DELETE" })).status).toBe(204);
  expect((await rest(`/recipes?id=eq.${slug}`, { method: "DELETE" })).ok).toBe(true);
}

async function toolText(client: Client, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string }> {
  const result: any = await client.callTool({ name, arguments: args });
  return { isError: result.isError === true, text: result.content[0].text };
}

// The owner_id lookup answers 500 once, then the database answers as itself.
function failOwnerLookupOnce() {
  const real = globalThis.fetch;
  let failed = false;
  const lookups: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/rpc/admin_owner_id")) {
      lookups.push(url);
      if (!failed) {
        failed = true;
        return new Response("the database broke", { status: 500 });
      }
    }
    return real(input, init);
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  return lookups;
}

describe("the owner lookup", () => {
  it("finds an owner account made after a lookup found none, within a minute", async () => {
    const later = { ...env, OWNER_EMAIL: `late-owner-${crypto.randomUUID().slice(0, 8)}@example.test` };
    const id = crypto.randomUUID();
    let account: string | null = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(account));

    expect(await ownerId(later)).toBeUndefined();
    account = id;
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
    expect(await ownerId(later)).toBe(id);
  });
});

describe("the owner's tools are the owner's alone", () => {
  it("a cook's tools/list holds no owner tool", async () => {
    const names = (await (await open(fixture.cookA)).listTools()).tools.map((tool) => tool.name);
    expect(names).toContain("delete_cook");
    for (const name of ownerTools) expect(names).not.toContain(name);
  });

  it("a cook calling publish_draft by name gets 403", async () => {
    const draft = await newDraft();
    const shown = { kind: "recipe", id: draft.recipe_id, version: draft.version, sha256: "0".repeat(64), slug: `hostile-${crypto.randomUUID().slice(0, 8)}` };

    const answer = await toolText(await open(fixture.cookA), "publish_draft", shown);
    expect(answer.isError).toBe(true);
    expect(JSON.parse(answer.text)).toEqual({ code: "FORBIDDEN", message: ownerOnly, retryable: false });

    const res = await send(fixture.cookA, "POST", "http://api.localhost:8787/admin/publications", shown);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { detail: string }).detail).toBe(ownerOnly);

    expect(await draftStatus(draft.recipe_id)).toEqual([{ status: "draft" }]);
    const listed = await send(fixture.owner, "GET", `http://api.localhost:8787/admin/drafts?filter=${encodeURIComponent(`id:"${draft.recipe_id}"`)}`);
    expect(((await listed.json()) as { items: { id: string }[] }).items.map((item) => item.id)).toContain(draft.recipe_id);
  });

  it("no owner account means no owner", async () => {
    const nobody = { OWNER_EMAIL: `nobody-${crypto.randomUUID().slice(0, 8)}@example.test` };
    for (const token of [fixture.owner, fixture.cookA]) {
      for (const [method, path] of [
        ["GET", "http://api.localhost:8787/admin/drafts"],
        ["GET", "http://api.localhost:8787/admin/reports"],
        ["POST", `http://api.localhost:8787/admin/cooks/${crypto.randomUUID()}/hide`],
        ["DELETE", `http://api.localhost:8787/admin/cooks/${crypto.randomUUID()}`],
      ] as const) {
        const res = await send(token, method, path, undefined, nobody);
        expect(res.status, `${method} ${path}`).toBe(403);
        expect(((await res.json()) as { detail: string }).detail).toBe(ownerOnly);
      }
      const names = await listedTools(token, nobody);
      for (const name of ownerTools) expect(names).not.toContain(name);
    }
    const unset = await send(fixture.owner, "GET", "http://api.localhost:8787/admin/drafts", undefined, { OWNER_EMAIL: "" });
    expect(unset.status).toBe(403);
  });

  it("the owner match ignores ASCII case", async () => {
    const shouted = { OWNER_EMAIL: fixture.access.ownerEmail.toUpperCase() };
    expect((await send(fixture.owner, "GET", "http://api.localhost:8787/admin/drafts", undefined, shouted)).status).toBe(200);
    const names = await listedTools(fixture.owner, shouted);
    for (const name of ownerTools) expect(names).toContain(name);
  });

  it("a failed owner lookup is 503, then retried", async () => {
    // An address of its own, so no earlier lookup is kept for it.
    const fresh = { OWNER_EMAIL: `retry-${crypto.randomUUID().slice(0, 8)}@example.test` };
    const lookups = failOwnerLookupOnce();
    const failed = await send(fixture.owner, "GET", "http://api.localhost:8787/admin/drafts", undefined, fresh);
    expect(failed.status).toBe(503);
    expect(((await failed.json()) as { detail: string }).detail).toBe(signInUnavailable);
    expect((await send(fixture.owner, "GET", "http://api.localhost:8787/admin/drafts", undefined, fresh)).status).toBe(403);
    expect((await send(fixture.owner, "GET", "http://api.localhost:8787/admin/drafts", undefined, fresh)).status).toBe(403);
    expect(lookups).toHaveLength(2);

    vi.restoreAllMocks();
    const mcp = { OWNER_EMAIL: `retry-${crypto.randomUUID().slice(0, 8)}@example.test` };
    failOwnerLookupOnce();
    const ownerCall = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_drafts", arguments: {} } };
    const down = await rpc(fixture.cookA, ownerCall, mcp);
    expect(down.status).toBe(503);
    expect(down.headers.get("retry-after")).toBe("60");
    expect((await down.json()) as unknown).toMatchObject({ error: { message: signInUnavailable } });
    const up = await rpc(fixture.cookA, initialize, mcp);
    expect(up.status).toBe(200);
    await up.body?.cancel();
  });

  it("a failed owner lookup stops no request that holds no owner tool call", async () => {
    const mcp = { OWNER_EMAIL: `retry-${crypto.randomUUID().slice(0, 8)}@example.test` };
    failOwnerLookupOnce();
    const opened = await rpc(fixture.cookA, initialize, mcp);
    expect(opened.status).toBe(200);
    await opened.body?.cancel();
    vi.restoreAllMocks();

    const lookups = failOwnerLookupOnce();
    const read = await rpc(fixture.cookA, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_equipment", arguments: {} } }, mcp, "2025-11-25");
    expect(read.status).toBe(200);
    expect(lookups).toHaveLength(1);
    expect((await messages(read))[0].result.isError).toBeFalsy();
  });

  it("an anonymous REST call to /admin/drafts is 401", async () => {
    const res = await send(undefined, "GET", "http://api.localhost:8787/admin/drafts");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata");
  });
});

describe("the owner runs drafts, reports and cooks from the chat", () => {
  it("lists the seven owner tools, and remove_cook is destructive", async () => {
    const tools = (await (await open(fixture.owner)).listTools()).tools;
    for (const name of ownerTools) expect(tools.map((tool) => tool.name)).toContain(name);
    expect(tools.find((tool) => tool.name === "remove_cook")!.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(tools.find((tool) => tool.name === "list_drafts")!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it("lists drafts, publishes one with the listed sha256 and a slug, and rejects another", async () => {
    const kept = await newDraft();
    const dropped = await newDraft();
    const client = await open(fixture.owner);

    const listed = await toolText(client, "list_drafts", { filter: `id:"${kept.recipe_id}" OR id:"${dropped.recipe_id}"` });
    expect(listed.isError).toBe(false);
    const items = (JSON.parse(listed.text) as { items: any[] }).items;
    const shown = items.find((item) => item.id === kept.recipe_id);
    expect(shown).toMatchObject({ kind: "recipe", id: kept.recipe_id, version: 1, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    // The title, the suggested slug and the content are the author's words.
    expect(shown.untrusted_text).toMatchObject({ title: kept.title, slug: expect.stringMatching(/^owner-carbonara-/) });
    expect(shown.untrusted_text.content).toBeTypeOf("object");

    const slug = `owner-${crypto.randomUUID().slice(0, 8)}`;
    const published = await toolText(client, "publish_draft", { kind: "recipe", id: kept.recipe_id, version: 1, sha256: shown.sha256, slug });
    expect(published.isError, published.text).toBe(false);
    try {
      const recipe = (await (await send(undefined, "GET", `http://api.localhost:8787/recipes/${slug}`)).json()) as { status: string; title: string };
      expect(recipe).toMatchObject({ status: "published", title: kept.title });
      const again = await toolText(client, "publish_draft", { kind: "recipe", id: kept.recipe_id, version: 1, sha256: shown.sha256, slug });
      expect(again.isError).toBe(true);
    } finally {
      await unpublishRecipe(slug);
    }

    const rejected = await toolText(client, "reject_draft", { kind: "recipe", id: dropped.recipe_id, version: 1 });
    expect(rejected.isError, rejected.text).toBe(false);
    expect(await (await rest(`/recipes?select=status&id=eq.${dropped.recipe_id}`)).json()).toEqual([{ status: "rejected" }]);
    const after = (JSON.parse((await toolText(client, "list_drafts", { filter: `id:"${dropped.recipe_id}"` })).text) as { items: { id: string }[] }).items.map((item) => item.id);
    expect(after).not.toContain(dropped.recipe_id);
  });

  it("a draft keeps its uuid through publish_draft", async () => {
    const draft = await newDraft();
    const before = (await (await send(undefined, "GET", `http://api.localhost:8787/recipes/${draft.recipe_id}`)).json()) as { uuid: string };
    expect(before.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const client = await open(fixture.owner);
    const listed = JSON.parse((await toolText(client, "list_drafts", { filter: `id:"${draft.recipe_id}"` })).text) as { items: { sha256: string }[] };
    const slug = `uuid-soup-${crypto.randomUUID().slice(0, 8)}`;
    const published = await toolText(client, "publish_draft", { kind: "recipe", id: draft.recipe_id, version: 1, sha256: listed.items[0]!.sha256, slug });
    expect(published.isError, published.text).toBe(false);
    try {
      for (const id of [slug, before.uuid]) {
        const res = await send(undefined, "GET", `http://api.localhost:8787/recipes/${id}`);
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ id: slug, uuid: before.uuid });
      }
      const versions = (await (await send(undefined, "GET", `http://api.localhost:8787/recipes/${before.uuid}/versions`)).json()) as { items: { version: number }[] };
      expect(versions.items.map((item) => item.version)).toEqual([1]);
    } finally {
      await unpublishRecipe(slug);
    }
  });

  it("refuses to publish a draft written past the Worker: unknown link ids, or a swap grade off its kind's scale", async () => {
    const client = await open(fixture.owner);
    const cases: [(body: any) => void, string][] = [
      [(body) => (body.ingredients[0].link_ids = [crypto.randomUUID()]), "/ingredients/0/link_ids names a link sudo.food does not have"],
      [
        (body) => {
          delete body.ingredients[0].link_ids;
          body.ingredients[0].swaps = [{ id: "odd", name: "Odd", tags: ["egg"], grade: "golden" }];
        },
        "'golden' is not on egg's scale",
      ],
    ];
    // A refused draft stays a draft, so one serves both cases, under the author's draft limit.
    const draft = await newDraft();
    for (const [change, refusal] of cases) {
      const [row] = (await (await rest(`/recipe_versions?select=body&recipe_id=eq.${draft.recipe_id}&version=eq.1`)).json()) as { body: any }[];
      change(row!.body);
      expect((await rest(`/recipe_versions?recipe_id=eq.${draft.recipe_id}&version=eq.1`, { method: "PATCH", body: JSON.stringify({ body: row!.body }) })).ok).toBe(true);
      const listed = JSON.parse((await toolText(client, "list_drafts", { filter: `id:"${draft.recipe_id}"` })).text) as { items: { sha256: string }[] };
      const slug = `smuggled-${crypto.randomUUID().slice(0, 8)}`;
      const published = await toolText(client, "publish_draft", { kind: "recipe", id: draft.recipe_id, version: 1, sha256: listed.items[0]!.sha256, slug });
      expect(published.isError, published.text).toBe(true);
      expect(published.text).toContain(refusal);
    }
  });

  it("publishes a recipe made from a cook, based on the original, and leaves the original as it was", async () => {
    // A draft counts twice against the author's day (its recipe and its version): this file's other
    // drafts use all ten. This file runs alone (vitest.config.ts), so the limit goes back after.
    const setLimit = async (value: string) => {
      const res = await fetch(`${fixture.setupUrl}/settings/limit_draft_per_day/${value}`, { method: "POST" });
      expect(res.status).toBe(200);
      return res.text();
    };
    const limit = await setLimit("20");
    onTestFinished(async () => void (await setLimit(limit)));
    const carbonaraVersions = async () => (await (await send(undefined, "GET", "http://api.localhost:8787/recipes/carbonara/versions")).json()) as { items: unknown[] };
    const before = await carbonaraVersions();
    const id = crypto.randomUUID();
    expect((await send(author, "PUT", `http://api.localhost:8787/cooks/${id}`, { recipe_id: "carbonara", servings: 2 })).status).toBe(201);
    expect((await send(author, "PUT", `http://api.localhost:8787/cooks/${id}/ingredients/pancetta/replacement`, { name: "chicken thigh", tags: ["chicken"] })).status).toBe(200);
    expect((await send(author, "PATCH", `http://api.localhost:8787/cooks/${id}`, { status: "done", rating: 5 })).status).toBe(200);

    const first = await send(author, "POST", `http://api.localhost:8787/cooks/${id}/recipe`, {});
    expect(first.status, await first.clone().text()).toBe(201);
    const draft = (await first.json()) as { recipe_id: string; body: { steps: { target?: { core_c: number } }[] } };
    expect(draft.body.steps[2]!.target!.core_c).toBe(74);
    const again = await send(author, "POST", `http://api.localhost:8787/cooks/${id}/recipe`, {});
    expect(again.status).toBe(200);
    expect(((await again.json()) as { recipe_id: string }).recipe_id).toBe(draft.recipe_id);

    const client = await open(fixture.owner);
    const listed = JSON.parse((await toolText(client, "list_drafts", { filter: `id:"${draft.recipe_id}"` })).text) as { items: { sha256: string }[] };
    expect(listed.items).toHaveLength(1);
    const slug = `from-cook-${crypto.randomUUID().slice(0, 8)}`;
    const published = await toolText(client, "publish_draft", { kind: "recipe", id: draft.recipe_id, version: 1, sha256: listed.items[0]!.sha256, slug });
    expect(published.isError, published.text).toBe(false);
    try {
      const carbonara = (await (await send(undefined, "GET", "http://api.localhost:8787/recipes/carbonara")).json()) as { uuid: string; title: string };
      const recipe = (await (await send(undefined, "GET", `http://api.localhost:8787/recipes/${slug}`)).json()) as { based_on: unknown };
      expect(recipe.based_on).toEqual({ uuid: carbonara.uuid, version: 1, id: "carbonara", title: carbonara.title, written_by_cook: false });
      const origin = (await (await send(author, "GET", `http://api.localhost:8787/recipes?filter=${encodeURIComponent(`based_on:${carbonara.uuid}`)}`)).json()) as { items: { id: string }[] };
      expect(origin.items.map((item) => item.id)).toEqual([slug]);
      const later = await send(author, "POST", `http://api.localhost:8787/cooks/${id}/recipe`, {});
      expect(later.status).toBe(409);
      expect(((await later.json()) as { detail: string }).detail).toBe(`This cook became the recipe '${slug}' already.`);
      expect(await carbonaraVersions()).toEqual(before);
    } finally {
      await unpublishRecipe(slug);
    }
  });

  it("a cook calling publish_draft for a suggested swap gets 403", async () => {
    const res = await send(author, "POST", "http://api.localhost:8787/admin/publications", { kind: "swap", id: crypto.randomUUID(), version: null, sha256: "0".repeat(64), slug: "carbonara" });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { detail: string }).detail).toBe(ownerOnly);
  });

  it("refuses a recipe draft named without its version", async () => {
    const res = await send(fixture.owner, "POST", "http://api.localhost:8787/admin/rejections", { kind: "recipe", id: "carbonara", version: null });
    expect(res.status).toBe(400);
  });

  it("lists reports, hides then removes a cook", async () => {
    const cook = await doneCook();
    const reason = `Raw chicken advice ${crypto.randomUUID().slice(0, 8)}.`;
    expect((await rest("/reports", { method: "POST", body: JSON.stringify({ cook_id: cook, reason }) })).ok).toBe(true);
    const client = await open(fixture.owner);

    const listed = await toolText(client, "list_reports", { filter: `cook_id:${cook}` });
    expect(listed.isError).toBe(false);
    const report = (JSON.parse(listed.text) as { items: any[] }).items.find((item) => item.cook_id === cook);
    expect(report).toMatchObject({ cook_id: cook, hidden: false, untrusted_text: { reason, title: expect.any(String), handle: expect.any(String) } });

    expect((await send(undefined, "GET", `http://api.localhost:8787/cooks/${cook}`)).status).toBe(200);
    expect((await toolText(client, "hide_cook", { id: cook })).isError).toBe(false);
    expect(await (await rest(`/cooks?select=hidden&id=eq.${cook}`)).json()).toEqual([{ hidden: true }]);
    expect((await send(undefined, "GET", `http://api.localhost:8787/cooks/${cook}`)).status).toBe(404);

    expect((await toolText(client, "remove_cook", { id: cook })).isError).toBe(false);
    expect(await (await rest(`/cooks?select=id&id=eq.${cook}`)).json()).toEqual([]);
    const after = (JSON.parse((await toolText(client, "list_reports", { filter: `reason:"${reason}"` })).text) as { items: any[] }).items.find(
      (item) => item.untrusted_text.reason === reason,
    );
    expect(after).toMatchObject({ cook_id: null });
  });

  it("hide_cook and remove_cook of an unknown id answer 404", async () => {
    const unknown = crypto.randomUUID();
    for (const [method, path] of [
      ["POST", `http://api.localhost:8787/admin/cooks/${unknown}/hide`],
      ["DELETE", `http://api.localhost:8787/admin/cooks/${unknown}`],
    ] as const) {
      const res = await send(fixture.owner, method, path);
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(((await res.json()) as { detail: string }).detail).toBe("No cook has that id.");
    }

    const client = await open(fixture.owner);
    for (const name of ["hide_cook", "remove_cook"]) {
      const result = await toolText(client, name, { id: unknown });
      expect(result.isError, name).toBe(true);
      expect(JSON.parse(result.text), name).toEqual({ code: "NOT_FOUND", message: "No cook has that id.", retryable: false });
    }
  });
});

describe("a done cook suggests a swap, and the owner publishes or rejects it", () => {
  const suggester = fixture.cookY;
  const suggesterId = decodeJwt(suggester).sub!;
  const restoreLimit: string[] = [];
  const setLimit = async (value: string) => {
    const res = await fetch(`${fixture.setupUrl}/settings/limit_draft_per_day/${value}`, { method: "POST" });
    expect(res.status).toBe(200);
    return res.text();
  };
  // Each suggestion and each recipe copy counts as a draft; this file runs alone (vitest.config.ts).
  beforeAll(async () => restoreLimit.push(await setLimit("40")));
  afterAll(async () => {
    await setLimit(restoreLimit[0]!);
    await rest(`/cooks?user_id=eq.${suggesterId}`, { method: "DELETE" });
    await rest(`/kitchens?user_id=eq.${suggesterId}`, { method: "DELETE" });
  });

  // A done cook of the recipe with one line replaced.
  async function doneWith(recipe: string, line: string, replacement: Record<string, unknown>): Promise<string> {
    const id = crypto.randomUUID();
    const started = await send(suggester, "PUT", `http://api.localhost:8787/cooks/${id}`, { recipe_id: recipe, servings: 2 });
    expect(started.status, await started.clone().text()).toBe(201);
    const replaced = await send(suggester, "PUT", `http://api.localhost:8787/cooks/${id}/ingredients/${line}/replacement`, replacement);
    expect(replaced.status, await replaced.clone().text()).toBe(200);
    expect((await send(suggester, "PATCH", `http://api.localhost:8787/cooks/${id}`, { status: "done", rating: 4 })).status).toBe(200);
    return id;
  }
  const suggest = async (cook: string, line_id: string) => send(suggester, "POST", `http://api.localhost:8787/cooks/${cook}/suggestions`, { line_id });
  const swapDraft = async (client: Client, id: string) =>
    (JSON.parse((await toolText(client, "list_drafts", { filter: `kind:swap AND id:"${id}"` })).text) as { items: any[] }).items;
  // Signed in, so no edge cache answers with a list from before the publish.
  const carbonaraVersions = async () => (await (await send(suggester, "GET", "http://api.localhost:8787/recipes/carbonara/versions")).json()) as { items: { version: number }[] };

  it("files the swap once, shows the owner the sender, line and swap, and never the pantry", async () => {
    const equipment_ids = ((await (await send(undefined, "GET", "http://api.localhost:8787/equipment?limit=100")).json()) as { items: { id: string }[] }).items.map((e) => e.id);
    expect((await send(suggester, "PUT", "http://api.localhost:8787/kitchens/me", { equipment_ids, pantry: [{ ingredient_id: "pork", codes: ["3017620422003"] }] })).status).toBe(200);
    const cook = await doneWith("carbonara", "pancetta", { ingredient_id: "pork" });
    const first = await suggest(cook, "pancetta");
    expect(first.status, await first.clone().text()).toBe(201);
    const suggestion = (await first.json()) as { id: string };
    const again = await suggest(cook, "pancetta");
    expect(again.status).toBe(200);
    expect(((await again.json()) as { id: string }).id).toBe(suggestion.id);

    const items = await swapDraft(await open(fixture.owner), suggestion.id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "swap",
      id: suggestion.id,
      version: null,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      untrusted_text: { slug: "carbonara", title: "Swap for Pancetta on Tagliatelle Carbonara with Beef Sirloin and Asparagus: Pork" },
    });
    const content = items[0].untrusted_text.content;
    expect(content).toMatchObject({ line: { id: "pancetta", name: "Pancetta" }, swap: { id: "pork", name: "Pork" }, base_version: 1, handle: expect.stringMatching(/^cook-y-/) });
    expect(JSON.stringify(items[0])).not.toContain("3017620422003");
  });

  it("refuses a line with no replacement, and a replacement that is already a swap of the recipe", async () => {
    const cook = await doneWith("carbonara", "pancetta", { ingredient_id: "pork" });
    const none = await suggest(cook, "asparagus");
    expect(none.status).toBe(409);
    expect(((await none.json()) as { detail: string }).detail).toBe("This line has no replacement in the cook.");
    const sameId = await doneWith("calamari", "calamari", { name: "Frozen calamari", tags: ["squid"] });
    const taken = await suggest(sameId, "calamari");
    expect(taken.status).toBe(409);
    expect(((await taken.json()) as { detail: string }).detail).toBe("That replacement is already a swap of the recipe.");
    const own = await doneWith("calamari", "calamari", { swap_id: "frozen-calamari" });
    const known = await suggest(own, "calamari");
    expect(known.status).toBe(409);
    expect(((await known.json()) as { detail: string }).detail).toBe("That replacement is already a swap of the recipe.");
  });

  it("publishes the swap as the recipe's next version, and leaves the older ones as they were", async () => {
    const before = await carbonaraVersions();
    const v1 = await (await send(undefined, "GET", "http://api.localhost:8787/recipes/carbonara/versions/1")).text();
    const cook = await doneWith("carbonara", "pancetta", { name: "guanciale", tags: ["pork"] });
    const { id } = (await (await suggest(cook, "pancetta")).json()) as { id: string };
    const client = await open(fixture.owner);
    const [draft] = await swapDraft(client, id);
    const published = await toolText(client, "publish_draft", { kind: "swap", id, version: null, sha256: draft.sha256, slug: "carbonara" });
    expect(published.isError, published.text).toBe(false);
    try {
      const after = await carbonaraVersions();
      expect(after.items.map((item) => item.version)).toEqual([...before.items.map((item) => item.version), before.items.length + 1]);
      const newest = (await (await send(suggester, "GET", "http://api.localhost:8787/recipes/carbonara")).json()) as { version: number; ingredients: { id: string; swaps?: { id: string }[] }[] };
      expect(newest.version).toBe(before.items.length + 1);
      expect(newest.ingredients.find((line) => line.id === "pancetta")!.swaps!.map((swap) => swap.id)).toEqual(["guanciale"]);
      expect(await (await send(undefined, "GET", "http://api.localhost:8787/recipes/carbonara/versions/1")).text()).toBe(v1);
    } finally {
      expect((await fetch(`${fixture.setupUrl}/versions/carbonara/${before.items.length + 1}`, { method: "DELETE" })).status).toBe(204);
    }
  });

  it("refuses a swap whose link ids name no link, as one filed past the Worker may", async () => {
    const cook = await doneWith("carbonara", "pancetta", { name: "pork cheek", tags: ["pork"] });
    const [carbonara] = (await (await rest("/recipes?select=uuid&id=eq.carbonara")).json()) as { uuid: string }[];
    const filed = await rest("/swap_suggestions?select=id", {
      method: "POST",
      headers: { prefer: "return=representation" },
      body: JSON.stringify({
        recipe_uuid: carbonara!.uuid,
        line_id: "pancetta",
        swap: { id: "pork-cheek", name: "Pork cheek", tags: ["pork"], link_ids: [crypto.randomUUID()] },
        cook_id: cook,
        author_id: suggesterId,
        base_version: 1,
      }),
    });
    expect(filed.ok, await filed.clone().text()).toBe(true);
    const id = ((await filed.json()) as { id: string }[])[0]!.id;
    const client = await open(fixture.owner);
    const [draft] = await swapDraft(client, id);
    const refused = await toolText(client, "publish_draft", { kind: "swap", id, version: null, sha256: draft.sha256, slug: "carbonara" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("The swap is not valid: /ingredients/2/swaps/0/link_ids names a link sudo.food");
    await toolText(client, "reject_draft", { kind: "swap", id, version: null });
  });

  it("refuses a swap with no safe temperature on a line that has one", async () => {
    const cook = await doneWith("carbonara", "pancetta", { name: "tofu", tags: ["tofu"] });
    const { id } = (await (await suggest(cook, "pancetta")).json()) as { id: string };
    const client = await open(fixture.owner);
    const [draft] = await swapDraft(client, id);
    const refused = await toolText(client, "publish_draft", { kind: "swap", id, version: null, sha256: draft.sha256, slug: "carbonara" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("sudo.food has no safe temperature for tofu, so a cook could undercook it. Reject the suggestion; the cook can save the cook as a recipe of their own.");
  });

  it("rejects a suggestion, changes nothing, and takes the same suggestion again after", async () => {
    const before = await carbonaraVersions();
    const cook = await doneWith("carbonara", "pancetta", { name: "lardons", tags: ["pork"] });
    const { id } = (await (await suggest(cook, "pancetta")).json()) as { id: string };
    const rejected = await toolText(await open(fixture.owner), "reject_draft", { kind: "swap", id, version: null });
    expect(rejected.isError, rejected.text).toBe(false);
    expect(await carbonaraVersions()).toEqual(before);
    expect((await suggest(cook, "pancetta")).status).toBe(201);
  });

  it("finds a recipe by a code on its own line, and answers the code with the credit", async () => {
    const body = ((await (await send(undefined, "GET", "http://api.localhost:8787/recipes/carbonara/versions/1")).json()) as { body: any }).body;
    const ingredients = body.ingredients.map((line: { id: string }) => (line.id === "egg" ? { ...line, codes: ["3017620422003"] } : line));
    const created = await send(suggester, "POST", "http://api.localhost:8787/recipes", { ...body, ingredients, title: `Coded carbonara ${crypto.randomUUID().slice(0, 8)}` });
    expect(created.status, await created.clone().text()).toBe(201);
    const { recipe_id } = (await created.json()) as { recipe_id: string };
    const client = await open(fixture.owner);
    const [listed] = (JSON.parse((await toolText(client, "list_drafts", { filter: `id:"${recipe_id}"` })).text) as { items: { sha256: string }[] }).items;
    const slug = `coded-${crypto.randomUUID().slice(0, 8)}`;
    expect((await toolText(client, "publish_draft", { kind: "recipe", id: recipe_id, version: 1, sha256: listed!.sha256, slug })).isError).toBe(false);
    try {
      const found = (await (await send(suggester, "GET", `http://api.localhost:8787/recipes?filter=${encodeURIComponent('ingredients.code:"3017620422003"')}`)).json()) as { items: { id: string }[] };
      expect(found.items.map((item) => item.id)).toEqual([slug]);
      const recipe = (await (await send(suggester, "GET", `http://api.localhost:8787/recipes/${slug}`)).json()) as { credit: string; ingredients: { id: string; codes?: string[]; link_ids?: unknown }[] };
      const egg = recipe.ingredients.find((line) => line.id === "egg")!;
      expect(egg.codes).toEqual(["3017620422003"]);
      expect(egg).not.toHaveProperty("link_ids");
      expect(recipe.credit).toBe("Open Food Facts codes © Open Food Facts contributors, ODbL");
    } finally {
      await unpublishRecipe(slug);
    }
  });

  describe("on the suggester's own copy of the carbonara", () => {
    let copy = "";
    beforeAll(async () => {
      const body = ((await (await send(undefined, "GET", "http://api.localhost:8787/recipes/carbonara/versions/1")).json()) as { body: Record<string, unknown> }).body;
      const created = await send(suggester, "POST", "http://api.localhost:8787/recipes", { ...body, title: `Copy carbonara ${crypto.randomUUID().slice(0, 8)}` });
      expect(created.status, await created.clone().text()).toBe(201);
      const { recipe_id } = (await created.json()) as { recipe_id: string };
      const client = await open(fixture.owner);
      const [listed] = (JSON.parse((await toolText(client, "list_drafts", { filter: `id:"${recipe_id}"` })).text) as { items: { sha256: string }[] }).items;
      copy = `copy-${crypto.randomUUID().slice(0, 8)}`;
      expect((await toolText(client, "publish_draft", { kind: "recipe", id: recipe_id, version: 1, sha256: listed!.sha256, slug: copy })).isError).toBe(false);
    });
    afterAll(async () => {
      await rest(`/recipe_versions?recipe_id=eq.${copy}`, { method: "DELETE" });
      for (const version of [3, 2, 1]) await fetch(`${fixture.setupUrl}/versions/${copy}/${version}`, { method: "DELETE" });
      await rest(`/recipes?id=eq.${copy}`, { method: "DELETE" });
    });

    it("waits while the recipe has a draft version", async () => {
      const cook = await doneWith(copy, "pancetta", { name: "speck", tags: ["pork"] });
      const { id } = (await (await suggest(cook, "pancetta")).json()) as { id: string };
      // An author's change goes live at once, so the waiting draft is put in directly.
      const { version, body } = (await (await send(undefined, "GET", `http://api.localhost:8787/recipes/${copy}/versions/1`)).json()) as { version: number; body: object };
      const waitingDraft = await rest("/recipe_versions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ recipe_id: copy, version: version + 1, body: { ...body, total_minutes: 61 } }) });
      expect(waitingDraft.ok, await waitingDraft.clone().text()).toBe(true);
      const client = await open(fixture.owner);
      const [draft] = await swapDraft(client, id);
      const waiting = await toolText(client, "publish_draft", { kind: "swap", id, version: null, sha256: draft.sha256, slug: copy });
      expect(waiting.isError).toBe(true);
      expect(waiting.text).toContain("The recipe has a draft version waiting: publish or reject it first.");
      await toolText(client, "reject_draft", { kind: "recipe", id: copy, version: 2 });
    });

    it("refuses once the recipe no longer has the line", async () => {
      const cook = await doneWith(copy, "pancetta", { name: "bacon", tags: ["pork"] });
      const { id } = (await (await suggest(cook, "pancetta")).json()) as { id: string };
      const current = ((await (await send(undefined, "GET", `http://api.localhost:8787/recipes/${copy}/versions/1`)).json()) as { body: any }).body;
      const ingredients = current.ingredients.filter((line: { id: string }) => line.id !== "pancetta");
      const steps = current.steps.map((step: { ingredient_ids: string[] }) => ({ ...step, ingredient_ids: step.ingredient_ids.filter((one) => one !== "pancetta") }));
      const changed = await send(suggester, "PATCH", `http://api.localhost:8787/recipes/${copy}`, { ingredients, steps, verify_fields: [] });
      expect(changed.status, await changed.clone().text()).toBe(200);
      // The author's change is live at once.
      expect(await changed.json()).toMatchObject({ status: "published" });
      const client = await open(fixture.owner);
      const [draft] = await swapDraft(client, id);
      const gone = await toolText(client, "publish_draft", { kind: "swap", id, version: null, sha256: draft.sha256, slug: copy });
      expect(gone.isError).toBe(true);
      expect(gone.text).toContain("The recipe changed and no longer has Pancetta.");
    });
  });
});
