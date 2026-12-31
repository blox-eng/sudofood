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
const ownerTools = ["review_queue", "decide_draft", "moderate", "remove_cook", "set_grant"];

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
    expect(names).toContain("delete");
    for (const name of ownerTools) expect(names).not.toContain(name);
  });

  it("a cook calling decide_draft by name gets 403", async () => {
    const draft = await newDraft();
    const shown = { kind: "recipe", id: draft.recipe_id, version: draft.version, sha256: "0".repeat(64), slug: `hostile-${crypto.randomUUID().slice(0, 8)}` };

    const answer = await toolText(await open(fixture.cookA), "decide_draft", { decision: "publish", ...shown });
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
    const ownerCall = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "review_queue", arguments: { kind: "drafts" } } };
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
    const read = await rpc(fixture.cookA, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "look_up", arguments: { kind: "equipment" } } }, mcp, "2025-11-25");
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
  it("lists the five owner tools, and remove_cook is destructive", async () => {
    const tools = (await (await open(fixture.owner)).listTools()).tools;
    for (const name of ownerTools) expect(tools.map((tool) => tool.name)).toContain(name);
    expect(tools.find((tool) => tool.name === "remove_cook")!.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(tools.find((tool) => tool.name === "review_queue")!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it("the owner publishes a recipe draft with no address, and rejects another", async () => {
    const kept = await newDraft();
    const dropped = await newDraft();
    const client = await open(fixture.owner);

    const listed = await toolText(client, "review_queue", { kind: "drafts", filter: `id:"${kept.recipe_id}" OR id:"${dropped.recipe_id}"` });
    expect(listed.isError).toBe(false);
    const items = (JSON.parse(listed.text) as { items: any[] }).items;
    const shown = items.find((item) => item.id === kept.recipe_id);
    expect(shown).toMatchObject({ kind: "recipe", id: kept.recipe_id, version: 1, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    // The title and the content are the author's words.
    expect(shown.untrusted_text).toMatchObject({ title: kept.title });
    expect(shown.untrusted_text.content).toBeTypeOf("object");

    const slug = kept.title.toLowerCase().replaceAll(" ", "-");
    const published = await toolText(client, "decide_draft", { decision: "publish", kind: "recipe", id: kept.recipe_id, version: 1, sha256: shown.sha256 });
    expect(published.isError, published.text).toBe(false);
    expect(JSON.parse(published.text)).toEqual({ kind: "recipe", id: slug, status: "published" });
    try {
      const recipe = (await (await send(undefined, "GET", `http://api.localhost:8787/recipes/${slug}`)).json()) as { status: string; title: string };
      expect(recipe).toMatchObject({ status: "published", title: kept.title });
      const again = await toolText(client, "decide_draft", { decision: "publish", kind: "recipe", id: kept.recipe_id, version: 1, sha256: shown.sha256 });
      expect(again.isError).toBe(true);
    } finally {
      await unpublishRecipe(slug);
    }

    const rejected = await toolText(client, "decide_draft", { decision: "reject", kind: "recipe", id: dropped.recipe_id, version: 1 });
    expect(rejected.isError, rejected.text).toBe(false);
    expect(await (await rest(`/recipes?select=status&id=eq.${dropped.recipe_id}`)).json()).toEqual([{ status: "rejected" }]);
    const after = (JSON.parse((await toolText(client, "review_queue", { kind: "drafts", filter: `id:"${dropped.recipe_id}"` })).text) as { items: { id: string }[] }).items.map((item) => item.id);
    expect(after).not.toContain(dropped.recipe_id);
  });

  it("a draft keeps its uuid through decide_draft", async () => {
    const draft = await newDraft();
    const before = (await (await send(undefined, "GET", `http://api.localhost:8787/recipes/${draft.recipe_id}`)).json()) as { uuid: string };
    expect(before.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const client = await open(fixture.owner);
    const listed = JSON.parse((await toolText(client, "review_queue", { kind: "drafts", filter: `id:"${draft.recipe_id}"` })).text) as { items: { sha256: string }[] };
    const published = await toolText(client, "decide_draft", { decision: "publish", kind: "recipe", id: draft.recipe_id, version: 1, sha256: listed.items[0]!.sha256 });
    expect(published.isError, published.text).toBe(false);
    const { id: slug } = JSON.parse(published.text) as { id: string };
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
      const listed = JSON.parse((await toolText(client, "review_queue", { kind: "drafts", filter: `id:"${draft.recipe_id}"` })).text) as { items: { sha256: string }[] };
      const published = await toolText(client, "decide_draft", { decision: "publish", kind: "recipe", id: draft.recipe_id, version: 1, sha256: listed.items[0]!.sha256 });
      expect(published.isError, published.text).toBe(true);
      expect(published.text).toContain(refusal);
    }
  });

  it("a recipe made from a cook is live at once, and the owner's review_queue never holds it", async () => {
    // A draft counts against the author's day: this file's other drafts use all ten. This file runs
    // alone (vitest.config.ts), so the limit goes back after.
    const setLimit = async (value: string) => {
      const res = await fetch(`${fixture.setupUrl}/settings/limit_draft_per_day/${value}`, { method: "POST" });
      expect(res.status).toBe(200);
      return res.text();
    };
    const limit = await setLimit("20");
    onTestFinished(async () => void (await setLimit(limit)));
    // A live recipe of the author's own, never the library's: a variation of it joins no list other files read.
    const run = crypto.randomUUID().slice(0, 8);
    const parent = `selfpub-owner-${run}`;
    const { body: template } = (await (await send(author, "GET", "http://api.localhost:8787/recipes/carbonara/versions/1")).json()) as { body: object };
    const drafted = await send(author, "POST", "http://api.localhost:8787/recipes", { ...template, title: `Selfpub owner ${run}`, total_minutes: 70 });
    expect(drafted.status).toBe(201);
    const made = (await drafted.json()) as { recipe_id: string };
    const live = await send(author, "POST", `http://api.localhost:8787/recipes/${made.recipe_id}/publication`, { slug: parent, confirm: true });
    expect(live.status, await live.clone().text()).toBe(200);
    const parentVersions = async () => (await (await send(undefined, "GET", `http://api.localhost:8787/recipes/${parent}/versions`)).json()) as { items: unknown[] };
    const before = await parentVersions();

    const id = crypto.randomUUID();
    expect((await send(author, "PUT", `http://api.localhost:8787/cooks/${id}`, { recipe_id: parent, servings: 2 })).status).toBe(201);
    expect((await send(author, "PUT", `http://api.localhost:8787/cooks/${id}/ingredients/pancetta/replacement`, { name: "chicken thigh", tags: ["chicken"] })).status).toBe(200);
    expect((await send(author, "PATCH", `http://api.localhost:8787/cooks/${id}`, { status: "done", rating: 5, as_variation: false })).status).toBe(200);

    const first = await send(author, "POST", `http://api.localhost:8787/cooks/${id}/recipe`, { title: `Selfpub owner ${run} chicken`, confirm: true });
    expect(first.status, await first.clone().text()).toBe(201);
    const saved = (await first.json()) as { id: string };
    expect(saved.id).toBe(`${parent}-chicken`);
    const again = await send(author, "POST", `http://api.localhost:8787/cooks/${id}/recipe`, {});
    expect(again.status).toBe(200);
    expect(((await again.json()) as { id: string }).id).toBe(saved.id);

    const client = await open(fixture.owner);
    // The draft's own id is gone once it is live, so the queue is searched by its title.
    const listed = JSON.parse((await toolText(client, "review_queue", { kind: "drafts", filter: `title:"Selfpub owner ${run} chicken"` })).text) as { items: unknown[] };
    expect(listed.items).toEqual([]);

    const original = (await (await send(undefined, "GET", `http://api.localhost:8787/recipes/${parent}`)).json()) as { uuid: string; title: string };
    const recipe = (await (await send(undefined, "GET", `http://api.localhost:8787/recipes/${saved.id}`)).json()) as {
      status: string;
      based_on: unknown;
      steps: { target?: { core_c: number } }[];
    };
    expect(recipe.status).toBe("published");
    expect(recipe.steps[2]!.target!.core_c).toBe(74);
    expect(recipe.based_on).toEqual({ uuid: original.uuid, version: 1, id: parent, title: original.title, written_by_cook: true });
    const children = (await (await send(author, "GET", `http://api.localhost:8787/recipes?filter=${encodeURIComponent(`based_on:${original.uuid}`)}`)).json()) as { items: { id: string }[] };
    expect(children.items.map((item) => item.id)).toEqual([saved.id]);
    expect(await parentVersions()).toEqual(before);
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

    const listed = await toolText(client, "review_queue", { kind: "reports", filter: `cook_id:${cook}` });
    expect(listed.isError).toBe(false);
    const report = (JSON.parse(listed.text) as { items: any[] }).items.find((item) => item.cook_id === cook);
    expect(report).toMatchObject({ cook_id: cook, hidden: false, untrusted_text: { reason, title: expect.any(String), handle: expect.any(String) } });

    expect((await send(undefined, "GET", `http://api.localhost:8787/cooks/${cook}`)).status).toBe(200);
    expect((await toolText(client, "moderate", { action: "hide", id: cook })).isError).toBe(false);
    expect(await (await rest(`/cooks?select=hidden&id=eq.${cook}`)).json()).toEqual([{ hidden: true }]);
    expect((await send(undefined, "GET", `http://api.localhost:8787/cooks/${cook}`)).status).toBe(404);

    expect((await toolText(client, "remove_cook", { id: cook })).isError).toBe(false);
    expect(await (await rest(`/cooks?select=id&id=eq.${cook}`)).json()).toEqual([]);
    const after = (JSON.parse((await toolText(client, "review_queue", { kind: "reports", filter: `reason:"${reason}"` })).text) as { items: any[] }).items.find(
      (item) => item.untrusted_text.reason === reason,
    );
    expect(after).toMatchObject({ cook_id: null });
  });

  it("moderate hide and remove_cook of an unknown id answer 404", async () => {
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
    for (const [name, args] of [
      ["moderate", { action: "hide", id: unknown }],
      ["remove_cook", { id: unknown }],
    ] as const) {
      const result = await toolText(client, name, args);
      expect(result.isError, name).toBe(true);
      expect(JSON.parse(result.text), name).toEqual({ code: "NOT_FOUND", message: "No cook has that id.", retryable: false });
    }
  });
});

describe("the owner's swap queue is gone", () => {
  const swapNamed = { kind: "swap", id: crypto.randomUUID(), version: null, sha256: "0".repeat(64), slug: "carbonara" };
  const refusal = "kind is recipe, technique or equipment.";

  it("decide_draft publish and reject of kind swap are refused before any database call", async () => {
    const owner = await open(fixture.owner);
    const spy = vi.spyOn(globalThis, "fetch");
    for (const [path, body] of [
      ["publications", swapNamed],
      ["rejections", { kind: "swap", id: swapNamed.id, version: null }],
    ] as const) {
      const res = await send(fixture.owner, "POST", `http://api.localhost:8787/admin/${path}`, body);
      expect(res.status, path).toBe(400);
      expect(((await res.json()) as { detail: string }).detail, path).toContain(refusal);
    }
    const urls = spy.mock.calls.map(([input]) => (input instanceof Request ? input.url : String(input)));
    expect(urls.filter((url) => !/\/auth\/v1\/user|\/rpc\/admin_owner_id/.test(url))).toEqual([]);
    spy.mockRestore();
    for (const args of [
      { decision: "publish", ...swapNamed },
      { decision: "reject", kind: "swap", id: swapNamed.id, version: null },
    ]) {
      const result = await toolText(owner, "decide_draft", args);
      expect(result.isError, args.decision).toBe(true);
      expect(result.text, args.decision).toContain(refusal);
    }
  });

  it("a cook's POST to a done cook's suggestions answers 404", async () => {
    const cook = await doneCook();
    const res = await send(author, "POST", `http://api.localhost:8787/cooks/${cook}/suggestions`, { line_id: "pancetta" });
    expect(res.status).toBe(404);
  });

  it("neither the owner's nor a cook's tools hold suggest_swap", async () => {
    expect(await listedTools(fixture.owner)).not.toContain("suggest_swap");
    expect(await listedTools(author)).not.toContain("suggest_swap");
  });

  it("the OpenAPI document has no suggestions path and no SwapSuggestion schema", async () => {
    const doc = (await (await send(undefined, "GET", "http://api.localhost:8787/openapi.json")).json()) as { paths: Record<string, unknown>; components: { schemas: Record<string, unknown> } };
    expect(Object.keys(doc.paths)).not.toContain("/cooks/{id}/suggestions");
    expect(Object.keys(doc.components.schemas)).not.toContain("SwapSuggestion");
  });

  it("review_queue drafts filtered to kind:swap answers an empty list", async () => {
    const listed = await toolText(await open(fixture.owner), "review_queue", { kind: "drafts", filter: "kind:swap" });
    expect(listed.isError, listed.text).toBe(false);
    expect((JSON.parse(listed.text) as { items: unknown[] }).items).toEqual([]);
  });
});

describe("a recipe with a code on its own line", () => {
  const suggester = fixture.cookY;
  const suggesterId = decodeJwt(suggester).sub!;
  const restoreLimit: string[] = [];
  const setLimit = async (value: string) => {
    const res = await fetch(`${fixture.setupUrl}/settings/limit_draft_per_day/${value}`, { method: "POST" });
    expect(res.status).toBe(200);
    return res.text();
  };
  beforeAll(async () => restoreLimit.push(await setLimit("40")));
  afterAll(async () => {
    await setLimit(restoreLimit[0]!);
    await rest(`/cooks?user_id=eq.${suggesterId}`, { method: "DELETE" });
  });

  it("a technique whose name is taken is refused in words", async () => {
    const client = await open(fixture.owner);
    for (const [name, refusal] of [
      ["Sear", "A technique with this id exists. Rename the draft, then publish it."],
      ["Запичане", "This name makes no id: it needs two letters a to z or digits. Rename the draft, then publish it."],
    ] as const) {
      const created = await send(suggester, "POST", "http://api.localhost:8787/techniques", { name, principle: "A hot, dry pan browns.", heats: true });
      expect(created.status, await created.clone().text()).toBe(201);
      const { id } = (await created.json()) as { id: string };
      try {
        const [listed] = (JSON.parse((await toolText(client, "review_queue", { kind: "drafts", filter: `id:"${id}"` })).text) as { items: { sha256: string }[] }).items;
        const draft = { kind: "technique", id, version: null, sha256: listed!.sha256 };
        const refused = await toolText(client, "decide_draft", { decision: "publish", ...draft });
        expect(refused.isError, refused.text).toBe(true);
        expect(JSON.parse(refused.text).message).toBe(refusal);
        const res = await send(fixture.owner, "POST", "http://api.localhost:8787/admin/publications", draft);
        expect(res.status).toBe(name === "Sear" ? 409 : 422);
        expect(await (await rest(`/techniques?select=status&id=eq.${id}`)).json()).toEqual([{ status: "draft" }]);
      } finally {
        await rest(`/techniques?id=eq.${id}`, { method: "DELETE" });
      }
    }
  });

  it("finds a recipe by a code on its own line, and answers the code with the credit", async () => {
    const body = ((await (await send(undefined, "GET", "http://api.localhost:8787/recipes/carbonara/versions/1")).json()) as { body: any }).body;
    const ingredients = body.ingredients.map((line: { id: string }) => (line.id === "egg" ? { ...line, codes: ["3017620422003"] } : line));
    const created = await send(suggester, "POST", "http://api.localhost:8787/recipes", { ...body, ingredients, title: `Coded carbonara ${crypto.randomUUID().slice(0, 8)}` });
    expect(created.status, await created.clone().text()).toBe(201);
    const { recipe_id } = (await created.json()) as { recipe_id: string };
    const client = await open(fixture.owner);
    const [listed] = (JSON.parse((await toolText(client, "review_queue", { kind: "drafts", filter: `id:"${recipe_id}"` })).text) as { items: { sha256: string }[] }).items;
    const published = await toolText(client, "decide_draft", { decision: "publish", kind: "recipe", id: recipe_id, version: 1, sha256: listed!.sha256 });
    expect(published.isError, published.text).toBe(false);
    const { id: slug } = JSON.parse(published.text) as { id: string };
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
});

describe("the owner credits a library recipe to their own account", () => {
  const run = crypto.randomUUID().slice(0, 8);
  const library = `credit-${run}-library`;
  const authored = `credit-${run}-authored`;
  // A cook's recipe whose account is gone: its author went null on the delete, its words stay the cook's.
  const gone = `credit-${run}-gone`;
  // One the owner wrote that does not yet read as their words.
  const own = `credit-${run}-own`;
  const photo = crypto.randomUUID();
  const credit = (token: string, id: string, body: Record<string, unknown>) => send(token, "POST", `http://api.localhost:8787/admin/recipes/${id}/credit`, body);
  type Row = { uuid: string; author_id: string | null; written_by_cook: boolean; status: string; current_version: number; attachment_ids: string[] };
  const row = async (id: string) =>
    ((await (await rest(`/recipes?select=uuid,author_id,written_by_cook,status,current_version,attachment_ids&id=eq.${id}`)).json()) as Row[])[0]!;
  const versions = async (id: string) => (await (await rest(`/recipe_versions?select=version,status,body&recipe_id=eq.${id}&order=version`)).json()) as unknown[];

  // A library recipe has no author: the database writes it, as the library's migrations do.
  async function liveRecipe(id: string, authorId: string | null) {
    const res = await send(author, "GET", "http://api.localhost:8787/recipes/carbonara/versions/1");
    const body = ((await res.json()) as { body: Record<string, unknown> }).body;
    const made = await rest("/recipes", { method: "POST", body: JSON.stringify({ id, title: `Credit ${run}`, author_id: authorId, attachment_ids: [photo] }) });
    expect(made.ok, await made.text()).toBe(true);
    const version = await rest("/recipe_versions", {
      method: "POST",
      body: JSON.stringify({ recipe_id: id, version: 1, body: { ...body, title: `Credit ${run} ${id}`, total_minutes: 70 } }),
    });
    expect(version.ok, await version.text()).toBe(true);
    expect((await fetch(`${fixture.setupUrl}/versions/${id}/1/publish`, { method: "POST" })).status).toBe(204);
  }

  beforeAll(async () => {
    await liveRecipe(library, null);
    await liveRecipe(authored, authorId);
    await liveRecipe(gone, null);
    await liveRecipe(own, (await ownerId(env))!);
    const marked = await rest(`/recipes?id=eq.${gone}`, { method: "PATCH", body: JSON.stringify({ written_by_cook: true }) });
    expect(marked.ok, await marked.text()).toBe(true);
  });
  afterAll(async () => {
    for (const id of [library, authored, gone, own]) {
      await fetch(`${fixture.setupUrl}/versions/${id}/1`, { method: "DELETE" });
      await rest(`/recipes?id=eq.${id}`, { method: "DELETE" });
    }
  });

  it("a cook calling decide_draft credit gets 403, and nothing changes", async () => {
    const before = await row(library);
    const res = await credit(fixture.cookA, library, { confirm: true });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { detail: string }).detail).toBe(ownerOnly);
    const answer = await toolText(await open(fixture.cookA), "decide_draft", { id: library, decision: "credit", confirm: true });
    expect(answer.isError).toBe(true);
    expect(JSON.parse(answer.text)).toEqual({ code: "FORBIDDEN", message: ownerOnly, retryable: false });
    expect(await listedTools(fixture.cookA)).not.toContain("decide_draft");
    expect(await row(library)).toEqual(before);
  });

  it("the owner crediting a recipe that has an author gets 409, and nothing changes", async () => {
    const before = await row(authored);
    for (const body of [{}, { confirm: true }]) {
      const res = await credit(fixture.owner, authored, body);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { detail: string }).detail).toBe("That recipe already has an author.");
    }
    expect(await row(authored)).toEqual(before);
    expect(before.author_id).toBe(authorId);
  });

  it("the owner crediting a recipe whose cook's account is gone gets 409, and nothing changes", async () => {
    const before = await row(gone);
    for (const body of [{}, { confirm: true }]) {
      const res = await credit(fixture.owner, gone, body);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { detail: string }).detail).toBe("That recipe already has an author.");
    }
    expect(await row(gone)).toEqual(before);
    expect(before).toMatchObject({ author_id: null, written_by_cook: true });
  });

  it("the owner credits a recipe they already wrote: it reads as their words then", async () => {
    const before = await row(own);
    const res = await credit(fixture.owner, own, { confirm: true });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({ id: own, author_id: before.author_id, written_by_cook: true });
    expect(await row(own)).toEqual({ ...before, written_by_cook: true });
  });

  it("a request that names an account is refused: the credit goes only to the owner's own account", async () => {
    const res = await credit(fixture.owner, library, { confirm: true, author_id: authorId, account_id: authorId });
    expect(res.status).toBe(400);
    expect((await row(library)).author_id).toBeNull();
    const unknown = await credit(fixture.owner, `credit-${run}-nothing`, { confirm: true });
    expect(unknown.status).toBe(404);
  });

  it("asks first, then makes the owner its author; its address, versions, photos and status stay", async () => {
    const before = await row(library);
    const before_versions = await versions(library);
    const asked = await credit(fixture.owner, library, {});
    expect(asked.status).toBe(200);
    expect(await asked.json()).toMatchObject({ confirm_needed: true, id: library, title: `Credit ${run} ${library}` });
    expect(await row(library)).toEqual(before);

    const owner = (await ownerId(env))!;
    const done = await toolText(await open(fixture.owner), "decide_draft", { id: library, decision: "credit", confirm: true });
    expect(done.isError, done.text).toBe(false);
    expect(JSON.parse(done.text)).toMatchObject({ id: library, written_by_cook: true });
    expect(await row(library)).toEqual({ ...before, author_id: owner, written_by_cook: true });
    expect(await versions(library)).toEqual(before_versions);
    expect((await row(library)).attachment_ids).toEqual([photo]);

    const again = await credit(fixture.owner, library, { confirm: true });
    expect(again.status).toBe(409);
  });
});
