import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import worker from "../src/index.ts";
import { jpeg } from "./fixtures/images.ts";

const fixture = inject("auth");
const [cookD, cookE, cookF] = fixture.limitCooks as [string, string, string];
const origin = "http://localhost:8787";
const perHour = (kind: "cook_log" | "cook_session" | "suggestion") => fixture.limits[`limit_${kind}_per_hour`]!;
const perDay = (name: "account_writes" | "photo") => fixture.limits[`limit_${name}_per_day`]!;
// READ_LIMIT (per cook when signed in, else per address; lowered for tests in vitest.config.ts) and
// FORM_LIMIT (per address, as in wrangler.jsonc), per minute.
const readsPerMinute = inject("readsPerMinute");
// ASSET_LIMIT, per minute: the files a page loads (scripts, styles, fonts, recipe photos).
const assetsPerMinute = inject("assetsPerMinute");
const formsPerMinute = 20;

const words = {
  network: "Too many requests from your network. Try again in a minute.",
  cookReads: "Too many requests from your account in the last minute. Try again in a minute.",
  breather: "sudo.food is taking a breather. Try again tomorrow.",
  account: "You've reached today's limit for your account. Try again tomorrow.",
};

let lastOctet = 0;
// A fresh network address per test, so no test shares a per-network counter with another.
const newAddress = () => `198.51.100.${++lastOctet}`;

const call = (path: string, init: RequestInit = {}, address?: string) => {
  const headers = new Headers(init.headers);
  if (address) headers.set("cf-connecting-ip", address);
  return exports.default.fetch(new Request(`${origin}${path}`, { ...init, headers }));
};
const asCook = (token: string) => ({ authorization: `Bearer ${token}`, "content-type": "application/json" });
const logCook = (token: string, address?: string, body: object = { recipe_id: "carbonara", rating: 4 }) =>
  call("/v1/logs", { method: "POST", headers: asCook(token), body: JSON.stringify(body) }, address);
// Straight at PostgREST with a cook's token, or with the service key.
const rest = (path: string, init: RequestInit, token?: string) =>
  fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    ...init,
    headers: token ? { apikey: fixture.publishableKey, ...asCook(token) } : { apikey: fixture.secretKey, "content-type": "application/json" },
  });
const startCook = (token: string, address?: string) =>
  call("/v1/cooks", { method: "POST", headers: asCook(token), body: JSON.stringify({ recipe: "carbonara" }) }, address);
const errorOf = async (res: Response) => ((await res.json()) as { error: { code: string; message: string } }).error;

async function times(n: number, send: () => Promise<Response>, status: number) {
  for (let i = 0; i < n; i++) {
    const res = await send();
    expect(res.status).toBe(status);
    await res.body?.cancel();
  }
}

// --- raw JSON-RPC, so a test can send a batch ---

const accept = { accept: "application/json, text/event-stream", "content-type": "application/json" };
const rpc = (body: unknown, headers: Record<string, string> = {}) =>
  exports.default.fetch(new Request("http://localhost/mcp", { method: "POST", headers: { ...accept, ...headers }, body: JSON.stringify(body) }));

async function messages(res: Response): Promise<any[]> {
  const text = await res.text();
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) return [JSON.parse(text)].flat();
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)));
}

// The most messages /mcp takes in one batch.
const maxBatch = 20;
// Cloudflare's documented dummy token, which its test secrets take.
const dummyToken = "XXXX.DUMMY.TOKEN.XXXX";

const tool = (id: number, name: string, args: object = {}) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

// Calls sent in batches of at most maxBatch, one after another; every answer with an id.
async function inBatches(calls: object[], session: Record<string, string>): Promise<any[]> {
  const answers: any[] = [];
  for (let at = 0; at < calls.length; at += maxBatch) {
    const res = await rpc(calls.slice(at, at + maxBatch), session);
    expect(res.status).toBe(200);
    answers.push(...(await messages(res)).filter((message) => message.id !== undefined));
  }
  return answers;
}

// An initialize and its notification: two messages.
async function open(headers: Record<string, string> = {}): Promise<Record<string, string>> {
  const initialize = {
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  };
  const res = await rpc(initialize, headers);
  expect(res.status).toBe(200);
  await res.body?.cancel();
  const session = { ...headers, "mcp-session-id": res.headers.get("mcp-session-id")!, "mcp-protocol-version": "2025-11-25" };
  await (await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, session)).body?.cancel();
  return session;
}

afterEach(() => vi.restoreAllMocks());

let dFirst = "";
let eLogs: { id: string; photo_link: string }[] = [];

describe("hourly limits per cook", () => {
  it("answer one cook log over the limit with 429, the count and the wait; a direct database call gets the same words; another cook behind the same address still logs", async () => {
    const limit = perHour("cook_log");
    const address = newAddress();
    const first = await logCook(cookD, address, { recipe_id: "carbonara", rating: 4, client_ref: "d-first" });
    expect(first.status).toBe(201);
    dFirst = ((await first.json()) as { id: string }).id;
    await times(limit - 1, () => logCook(cookD, address), 201);

    const res = await logCook(cookD, address);
    expect(res.status).toBe(429);
    const message = `You've sent ${limit} cook logs in the last hour. Try again in 60 minutes.`;
    expect(await errorOf(res)).toEqual({ code: "rate_limited", message });

    const direct = await fetch(`${env.SUPABASE_URL}/rest/v1/cook_logs`, {
      method: "POST",
      headers: { apikey: fixture.publishableKey, ...asCook(cookD) },
      body: JSON.stringify({ recipe_id: "carbonara", rating: 4 }),
    });
    expect(direct.status).toBe(429);
    expect(((await direct.json()) as { message: string }).message).toBe(message);

    const other = await logCook(cookF, address);
    expect(other.status).toBe(201);
    await other.body?.cancel();
  });

  it("answer one cook started over the limit with its own words", async () => {
    const limit = perHour("cook_session");
    await times(limit, () => startCook(cookD), 201);
    const res = await startCook(cookD);
    expect(res.status).toBe(429);
    expect(await errorOf(res)).toEqual({
      code: "rate_limited",
      message: `You've started ${limit} cooks in the last hour. Try again in 60 minutes.`,
    });
  });

  it("hold suggestions claimed straight at the database to theirs", async () => {
    const limit = perHour("suggestion");
    const claim = () => rest("/rpc/claim_suggestion", { method: "POST", body: "{}" }, cookF);
    for (let i = 0; i < limit; i++) expect((await claim()).ok).toBe(true);
    const res = await claim();
    expect(res.status).toBe(429);
    expect(((await res.json()) as { message: string }).message).toBe(
      `You've sent ${limit} suggestions in the last hour. Try again in 60 minutes.`,
    );
  });

  it("count each tool call in MCP batches: the calls past the limit get the limit's words", async () => {
    const session = await open({ authorization: `Bearer ${cookE}` });
    const limit = perHour("cook_log");
    const results = await inBatches(
      Array.from({ length: limit + 2 }, (_, i) => tool(i + 1, "log_cook", { recipe_id: "salmon", rating: 5 })),
      session,
    );
    expect(results).toHaveLength(limit + 2);
    const refused = results.filter((message) => message.result.isError);
    expect(refused).toHaveLength(2);
    eLogs = results.filter((message) => !message.result.isError).map((message) => JSON.parse(message.result.content[0].text));
    for (const message of refused) {
      expect(message.result.content[0].text).toBe(`You've sent ${limit} cook logs in the last hour. Try again in 60 minutes.`);
    }

    const starts = Array.from({ length: perHour("cook_session") + 1 }, (_, i) => tool(i + 1, "cook", { recipe: "salmon" }));
    const started = await inBatches(starts, session);
    expect(started.filter((message) => message.result.isError).map((message) => message.result.content[0].text)).toEqual([
      `You've started ${perHour("cook_session")} cooks in the last hour. Try again in 60 minutes.`,
    ]);
  });
});

describe("each cook's share of the day", () => {
  it("ends a cook's writes for the day in the account's words, and a client_ref sent again still gets its first log", async () => {
    // cookD has sent the hour's logs; suggestions fill the rest of its day.
    const missing = perDay("account_writes") - perHour("cook_log");
    expect(missing).toBeGreaterThan(0);
    expect(missing).toBeLessThanOrEqual(perHour("suggestion"));
    for (let i = 0; i < missing; i++) {
      expect((await rest("/rpc/claim_suggestion", { method: "POST", body: "{}" }, cookD)).ok).toBe(true);
    }

    const res = await logCook(cookD);
    expect(res.status).toBe(429);
    expect(await errorOf(res)).toEqual({ code: "rate_limited", message: words.account });
    const suggestion = await rest("/rpc/claim_suggestion", { method: "POST", body: "{}" }, cookD);
    expect(suggestion.status).toBe(429);
    expect(((await suggestion.json()) as { message: string }).message).toBe(words.account);

    const again = await logCook(cookD, undefined, { recipe_id: "carbonara", rating: 4, client_ref: "d-first" });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { id: string }).id).toBe(dFirst);
  });

  it("stops a cook's photos past the day's photo share before the photo is stored", async () => {
    const share = perDay("photo");
    expect(eLogs.length).toBeGreaterThan(share);
    for (const [i, log] of eLogs.slice(0, share).entries()) {
      const res = await rest(`/cook_logs?id=eq.${log.id}`, { method: "PATCH", body: JSON.stringify({ photo_key: `${log.id.replaceAll("-", "")}${i}.jpg` }) });
      expect(res.status).toBe(204);
    }
    const upload = await call(new URL(eLogs[share]!.photo_link).pathname, { method: "POST", headers: { origin }, body: new FormData() });
    expect(upload.status).toBe(429);
    expect(await upload.text()).toContain("You&#39;ve reached today&#39;s limit for your account. Try again tomorrow.");
  });

  it("answers a photo refused at the attach (a race past the check) with the limit's words and removes the stored photo", async () => {
    const log = eLogs[perDay("photo") + 1]!;
    const real = globalThis.fetch;
    const removed: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      // The check before storing passes, as it would for a parallel upload that checked first.
      if (url.pathname === "/rest/v1/rpc/upload_refusal") return Response.json({ code: null, message: null });
      if (url.pathname.startsWith("/storage/v1/object/photos/") && init?.method === "DELETE") removed.push(url.pathname);
      return real(input, init);
    });
    const form = new FormData();
    form.set("photo", new File([jpeg], "dinner.jpg", { type: "image/jpeg" }));
    form.set("cf-turnstile-response", dummyToken);

    const res = await call(new URL(log.photo_link).pathname, { method: "POST", headers: { origin }, body: form });
    expect(res.status).toBe(429);
    expect(await res.text()).toContain("You&#39;ve reached today&#39;s limit for your account. Try again tomorrow.");
    expect(removed).toHaveLength(1);
    const [row] = (await (await rest(`/cook_logs?id=eq.${log.id}&select=photo_key`, {})).json()) as { photo_key: string | null }[];
    expect(row!.photo_key).toBeNull();
  });
});

describe("limits per minute", () => {
  // The binding's windows are whole minutes of the clock: a test that starts late in one would see
  // its count reset halfway, so it waits for the next minute.
  beforeEach(async () => {
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 15_000) await new Promise((resolve) => setTimeout(resolve, left + 100));
  });

  it("stop anonymous REST reads past the minute's limit, and not a signed-in cook's writes from the same address", async () => {
    const address = newAddress();
    await times(readsPerMinute, () => call("/v1/recipes/carbonara", {}, address), 200);
    const res = await call("/v1/recipes/carbonara", {}, address);
    expect(res.status).toBe(429);
    expect(await errorOf(res)).toEqual({ code: "rate_limited", message: words.network });

    const elsewhere = await call("/v1/recipes/carbonara", {}, newAddress());
    expect(elsewhere.status).toBe(200);
    await elsewhere.body?.cancel();

    const cook = await logCook(cookF, address);
    expect(cook.status).toBe(201);
    await cook.body?.cancel();
  });

  it("count every message of an anonymous MCP batch", async () => {
    const address = newAddress();
    const session = await open({ "cf-connecting-ip": address });
    // Batches of at most 20 messages fill the minute's reads exactly.
    const reads = Array.from({ length: readsPerMinute - 2 }, (_, i) => tool(i + 1, "find_recipes", { max_total: 40 }));
    expect((await inBatches(reads, session)).filter((message) => message.result && !message.result.isError)).toHaveLength(reads.length);

    const over = await rpc(tool(999, "get_recipe", { id: "carbonara" }), session);
    expect(over.status).toBe(429);
    expect((await over.json()) as unknown).toMatchObject({ error: { message: words.network } });
  });

  it("count a signed-in cook's public REST reads per cook, apart from the address", async () => {
    const address = newAddress();
    const read = (token?: string) =>
      call("/v1/recipes/carbonara", token ? { headers: { authorization: `Bearer ${token}` } } : {}, address);
    await times(readsPerMinute, () => read(cookD), 200);
    const res = await read(cookD);
    expect(res.status).toBe(429);
    expect(await errorOf(res)).toEqual({ code: "rate_limited", message: words.cookReads });

    for (const other of [await read(), await read(cookE)]) {
      expect(other.status).toBe(200);
      await other.body?.cancel();
    }
  });

  it("count a signed-in cook's public tool calls in a batch per cook; the cook's own tools are not counted", async () => {
    const session = await open({ authorization: `Bearer ${cookF}`, "cf-connecting-ip": newAddress() });
    await inBatches(Array.from({ length: readsPerMinute - 2 }, (_, i) => tool(i + 1, "find_recipes", { max_total: 40 })), session);
    const over = await rpc([tool(500, "get_recipe", { id: "carbonara" }), tool(501, "me")], session);
    expect(over.status).toBe(429);
    expect((await over.json()) as unknown).toMatchObject({ error: { message: words.cookReads } });

    const own = await rpc(tool(502, "me"), session);
    expect(own.status).toBe(200);
    expect((await messages(own))[0].result.isError).toBeFalsy();

    // A request with no message at all still counts one.
    const close = await exports.default.fetch(new Request("http://localhost/mcp", { method: "DELETE", headers: session }));
    expect(close.status).toBe(429);
    await close.body?.cancel();
  });

  it("leave a signed-in cook's own routes out of the minute's reads", async () => {
    const address = newAddress();
    await times(readsPerMinute + 5, () => call("/v1/me", { headers: { authorization: `Bearer ${cookE}` } }, address), 200);
  });

  it("refuse a batch of more than 20 messages before any call in it runs", async () => {
    const mine = async () => ((await (await rest("/cook_logs?select=id", {}, cookF)).json()) as unknown[]).length;
    const before = await mine();
    const session = await open({ authorization: `Bearer ${cookF}` });
    const res = await rpc(Array.from({ length: maxBatch + 1 }, (_, i) => tool(i + 1, "log_cook", { recipe_id: "doner", rating: 3 })), session);
    expect(res.status).toBe(400);
    expect((await res.json()) as unknown).toMatchObject({ error: { message: "Send at most 20 calls in one batch." } });
    expect(await mine()).toBe(before);

    const anonymous = await open({ "cf-connecting-ip": newAddress() });
    const flood = await rpc(Array.from({ length: 5000 }, (_, i) => tool(i + 1, "find_recipes", {})), anonymous);
    expect(flood.status).toBe(400);
    expect((await flood.json()) as unknown).toMatchObject({ error: { message: "Send at most 20 calls in one batch." } });
  });

  it("stop web forms past the minute's limit: sign-in and photo uploads share it", async () => {
    const address = newAddress();
    const signIn = () =>
      call("/auth/sign-in", { method: "POST", headers: { origin }, body: new URLSearchParams({ email: "someone@example.test" }) }, address);
    await times(formsPerMinute, signIn, 400); // no Turnstile token: refused, but counted
    const res = await signIn();
    expect(res.status).toBe(429);
    expect(await res.text()).toContain(words.network);

    const upload = await call("/photos/add/anything", { method: "POST", headers: { origin }, body: new FormData() }, address);
    expect(upload.status).toBe(429);
    await upload.body?.cancel();
  });
});

describe("limits per minute on every other GET", () => {
  beforeEach(async () => {
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 15_000) await new Promise((resolve) => setTimeout(resolve, left + 100));
  });

  const statuses = async (n: number, send: () => Promise<Response>) => {
    const seen: number[] = [];
    for (let i = 0; i < n; i++) {
      const res = await send();
      seen.push(res.status);
      await res.body?.cancel();
    }
    return seen;
  };

  it("stop 40 views of a photo from one address past the minute's reads", async () => {
    const address = newAddress();
    const seen = await statuses(40, () => call(`/photos/${"0".repeat(32)}.jpg`, {}, address));
    expect(seen.slice(0, readsPerMinute).every((status) => status !== 429)).toBe(true);
    expect(seen.slice(readsPerMinute)).toEqual(Array(40 - readsPerMinute).fill(429));
  });

  it("stop cook log pages, report forms, site pages, sign-in, the 404 page and /mcp GETs past the minute's reads", async () => {
    const pages = [`/cooks/${dFirst}`, `/forms/report/${dFirst}`, "/", "/auth/sign-in", "/no-such-page", "/mcp"];
    for (const path of pages) {
      const address = newAddress();
      const seen = await statuses(readsPerMinute + 1, () => call(path, {}, address));
      expect(seen.slice(0, readsPerMinute).every((status) => status !== 429), path).toBe(true);
      expect(seen.at(-1), path).toBe(429);
    }
  });

  it("count a page's files apart from its pages, against a higher limit", async () => {
    const address = newAddress();
    const file = () => call("/photos/recipes/porchetta/cover.jpg", {}, address);
    await times(readsPerMinute, () => call("/", {}, address), 200);
    expect((await statuses(1, () => call("/", {}, address)))[0]).toBe(429);
    expect(await statuses(assetsPerMinute, file)).toEqual(Array(assetsPerMinute).fill(200));
    expect((await statuses(1, file))[0]).toBe(429);
  });

  it("count a signed-in cook's page views per cook, apart from the address", async () => {
    const address = newAddress();
    const signedIn = { headers: { cookie: `__Host-sf_access=${fixture.cookAFirstParty}` } };
    expect((await statuses(readsPerMinute + 1, () => call("/", {}, address))).at(-1)).toBe(429);
    expect(await statuses(readsPerMinute, () => call("/", signedIn, address))).toEqual(Array(readsPerMinute).fill(200));
    const res = await call("/", signedIn, address);
    expect(res.status).toBe(429);
    expect(await res.text()).toContain(words.cookReads);
  });
});

describe("daily caps", () => {
  it("answer a write past the daily cap on public writes with 503 and a log line", async () => {
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/rest/v1/cook_logs" && init?.method === "POST") {
        // What PostgREST answers when migration 0007's trigger refuses the write.
        return Response.json({ code: "PT503", message: words.breather, details: null, hint: null }, { status: 503 });
      }
      return real(input, init);
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await logCook(cookF);
    expect(res.status).toBe(503);
    expect(await errorOf(res)).toEqual({ code: "daily_limit", message: words.breather });
    expect(logged.mock.calls.flat().join(" ")).toContain("daily cap");
  });

  it("stop photo uploads past UPLOADS_PER_DAY with the same words", async () => {
    const created = await logCook(cookF);
    expect(created.status).toBe(201);
    const { photo_link } = (await created.json()) as { photo_link: string };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await worker.fetch(
      new Request(`${origin}${new URL(photo_link).pathname}`, { method: "POST", headers: { origin }, body: new FormData() }),
      { ...env, UPLOADS_PER_DAY: "0" },
    );
    expect(res.status).toBe(503);
    expect(await res.text()).toContain(words.breather);
    expect(logged.mock.calls.flat().join(" ")).toContain("UPLOADS_PER_DAY");
  });
});
