import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { anonymousDayOpen, resetAnonymousReads } from "../src/limits.ts";
import { connect } from "./mcp-client.ts";
import { problem } from "./problem.ts";

const fixture = inject("auth");
const [cookD, cookE, cookF] = fixture.limitCooks as [string, string, string];
const origin = "http://localhost:8787";
// READ_LIMIT (per cook when signed in, else per address; lowered for tests in vitest.config.ts) and
// FORM_LIMIT (per address, as in wrangler.jsonc), per minute.
const readsPerMinute = inject("readsPerMinute");
// ASSET_LIMIT, per minute: the files a page loads (scripts, styles, fonts, recipe photos).
const assetsPerMinute = inject("assetsPerMinute");
// ANON_READ_LIMIT, per minute (lowered for tests in vitest.config.ts): REST reads with no sign-in count
// against it, not READ_LIMIT. Pages and /mcp keep READ_LIMIT.
const anonReadsPerMinute = inject("anonReadsPerMinute");
// COOK_LIMIT, per minute (lowered for tests in vitest.config.ts): a cook's or the owner's tool calls,
// per cook, apart from the minute's reads.
const cooksPerMinute = inject("cooksPerMinute");
const formsPerMinute = 20;

const words = {
  network: "Too many requests from your network. Try again in a minute.",
  cookReads: "Too many requests from your account in the last minute. Try again in a minute.",
  breather: "sudo.food is taking a breather. Try again tomorrow.",
};

let lastOctet = 0;
// A fresh network address per test, so no test shares a per-network counter with another.
const newAddress = () => `198.51.100.${++lastOctet}`;

const call = (path: string, init: RequestInit = {}, address?: string) => {
  const headers = new Headers(init.headers);
  if (address) headers.set("cf-connecting-ip", address);
  return exports.default.fetch(new Request(new URL(path, origin), { ...init, headers }));
};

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
  const session = { ...headers, "mcp-protocol-version": "2025-11-25" };
  await (await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, session)).body?.cancel();
  return session;
}

afterEach(() => vi.restoreAllMocks());

describe("limits per minute", () => {
  // The binding's windows are whole minutes of the clock: a test that starts late in one would see
  // its count reset halfway, so it waits for the next minute.
  beforeEach(async () => {
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 15_000) await new Promise((resolve) => setTimeout(resolve, left + 100));
  });

  it("stop anonymous REST reads past the minute's limit, and not a signed-in cook's own routes from the same address", async () => {
    const address = newAddress();
    await times(anonReadsPerMinute, () => call("http://api.localhost:8787/recipes/carbonara", {}, address), 200);
    const res = await call("http://api.localhost:8787/recipes/carbonara", {}, address);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual(problem(429, "rate-limited", words.network));

    const elsewhere = await call("http://api.localhost:8787/recipes/carbonara", {}, newAddress());
    expect(elsewhere.status).toBe(200);
    await elsewhere.body?.cancel();

    const cook = await call("http://api.localhost:8787/me", { headers: { authorization: `Bearer ${cookF}` } }, address);
    expect(cook.status).toBe(200);
    await cook.body?.cancel();
  });

  it("count a signed-in cook's public REST reads per cook, apart from the address", async () => {
    const address = newAddress();
    const read = (token?: string) =>
      call("http://api.localhost:8787/recipes/carbonara", token ? { headers: { authorization: `Bearer ${token}` } } : {}, address);
    await times(readsPerMinute, () => read(cookD), 200);
    const res = await read(cookD);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual(problem(429, "rate-limited", words.cookReads));

    for (const other of [await read(), await read(cookE)]) {
      expect(other.status).toBe(200);
      await other.body?.cancel();
    }
  });

  it("count a signed-in cook's public tool calls in a batch per cook; the cook's own tools are not counted", async () => {
    const session = await open({ authorization: `Bearer ${cookF}`, "cf-connecting-ip": newAddress() });
    await inBatches(Array.from({ length: readsPerMinute - 2 }, (_, i) => tool(i + 1, "find_recipes", { filter: "total_minutes:[* TO 40]" })), session);
    const over = await rpc([tool(500, "get_recipe", { id: "carbonara" }), tool(501, "get_me")], session);
    expect(over.status).toBe(429);
    expect((await over.json()) as unknown).toMatchObject({ error: { message: words.cookReads } });

    const own = await rpc(tool(502, "get_me"), session);
    expect(own.status).toBe(200);
    expect((await messages(own))[0].result.isError).toBeFalsy();

    // An empty batch has no message and still counts one.
    const empty = await rpc([], session);
    expect(empty.status).toBe(429);
    await empty.body?.cancel();
  });

  it("count a signed-in cook's own tool calls per cook, apart from the minute's reads", async () => {
    const session = await open({ authorization: `Bearer ${cookE}`, "cf-connecting-ip": newAddress() });
    const kitchen = (from: number) => Array.from({ length: maxBatch }, (_, i) => tool(from + i, "get_me"));
    for (let at = 0; at < cooksPerMinute; at += maxBatch) await inBatches(kitchen(at + 1), session);
    const over = await rpc(kitchen(1000), session);
    expect(over.status).toBe(429);
    expect((await over.json()) as unknown).toMatchObject({ error: { message: words.cookReads } });

    // The cook's tool calls spend none of the minute's reads.
    const read = await rpc(tool(2000, "find_recipes", {}), session);
    expect(read.status).toBe(200);
    expect((await messages(read))[0].result.isError).toBeFalsy();
  });

  it("leave a signed-in cook's own routes out of the minute's reads", async () => {
    const address = newAddress();
    await times(readsPerMinute + 5, () => call("http://api.localhost:8787/me", { headers: { authorization: `Bearer ${cookE}` } }, address), 200);
  });

  it("refuse a batch of more than 20 messages", async () => {
    const session = await open({ authorization: `Bearer ${cookF}` });
    const res = await rpc(Array.from({ length: maxBatch + 1 }, (_, i) => tool(i + 1, "get_me")), session);
    expect(res.status).toBe(400);
    expect((await res.json()) as unknown).toMatchObject({ error: { message: "Send at most 20 calls in one batch." } });

    // Past 64 KiB the body is refused before it is parsed.
    const flood = await rpc(Array.from({ length: 5000 }, (_, i) => tool(i + 1, "find_recipes", {})), session);
    expect(flood.status).toBe(413);
    expect((await flood.json()) as unknown).toMatchObject({ error: { message: expect.stringContaining("64 KiB") } });
  });

  it("stop web forms past the minute's limit", async () => {
    const address = newAddress();
    const signIn = () =>
      call("/auth/sign-in", { method: "POST", headers: { origin }, body: new URLSearchParams({ email: "someone@example.test" }) }, address);
    await times(formsPerMinute, signIn, 400); // no Turnstile token: refused, but counted
    const res = await signIn();
    expect(res.status).toBe(429);
    expect(await res.text()).toContain(words.network);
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

  it("stop site pages, sign-in, the 404 page and /mcp GETs past the minute's reads", async () => {
    const pages = ["/", "/auth/sign-in", "/no-such-page", "/mcp"];
    for (const path of pages) {
      const address = newAddress();
      const seen = await statuses(readsPerMinute + 1, () => call(path, {}, address));
      expect(seen.slice(0, readsPerMinute).every((status) => status !== 429), path).toBe(true);
      expect(seen.at(-1), path).toBe(429);
    }
  });

  it("count a page's files apart from its pages, against a higher limit", async () => {
    const address = newAddress();
    const file = () => call("/assets/fonts/JetBrainsMono-Regular.woff2", {}, address);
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

  it("say when to try again: the limiter's 60 s period, as the binding cannot tell when its window resets", async () => {
    const address = newAddress();
    await times(readsPerMinute, () => call("/", {}, address), 200);
    const res = await call("/", {}, address);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    await res.body?.cancel();
  });
});

describe("anonymous reads", () => {
  beforeEach(async () => {
    resetAnonymousReads();
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 15_000) await new Promise((resolve) => setTimeout(resolve, left + 100));
  });
  afterEach(() => resetAnonymousReads());

  // The pool's count calls, answered with `answer`, and the size of each batch they carried.
  function poolAnswers(answer: boolean | "unavailable" | "unreachable") {
    const real = globalThis.fetch;
    const batches: number[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname !== "/rest/v1/rpc/count_anonymous_reads") return real(input, init);
      batches.push(JSON.parse(String(init?.body)).n);
      if (answer === "unreachable") throw new TypeError("fetch failed");
      return answer === "unavailable" ? new Response("{}", { status: 500 }) : Response.json(answer);
    });
    return { batches, stop: () => spy.mockRestore() };
  }
  const read = (address: string, token?: string) =>
    call("http://api.localhost:8787/recipes/carbonara", token ? { headers: { authorization: `Bearer ${token}` } } : {}, address);
  // n allowed anonymous reads, each address sending no more than the minute's limit.
  async function readFresh(n: number) {
    for (let left = n; left > 0; left -= anonReadsPerMinute) await times(Math.min(left, anonReadsPerMinute), () => read(newAddress()), 200);
  }

  it("answer an anonymous REST read past the minute's limit with 429, while pages and a signed-in cook from the same address go on", async () => {
    poolAnswers(true);
    const address = newAddress();
    await times(anonReadsPerMinute, () => read(address), 200);
    const res = await read(address);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual(problem(429, "rate-limited", words.network));

    const cook = await read(address, cookE);
    expect(cook.status).toBe(200);
    await cook.body?.cancel();

    // Site pages keep READ_LIMIT: this address loads more of them than its anonymous REST reads allow.
    await times(anonReadsPerMinute + 1, () => call("/", {}, address), 200);
  });

  it("answer anonymous reads past the daily pool with 503 and the breather, and let signed-in reads go on", async () => {
    const { batches } = poolAnswers(false);
    await readFresh(50);

    // The pool's answer comes after the 50th read, so the next read finds the day closed.
    await vi.waitFor(async () => {
      const res = await read(newAddress());
      expect(res.status).toBe(503);
      expect(res.headers.get("content-type")).toContain("application/problem+json");
      expect(await res.json()).toEqual(problem(503, "daily-limit", words.breather));
    });
    expect(batches).toEqual([50]);

    const cook = await read(newAddress(), cookE);
    expect(cook.status).toBe(200);
    await cook.body?.cancel();
  });

  it("answer the recipes page past the daily pool with the site's 503 page, and its data with JSON", async () => {
    poolAnswers(false);
    await readFresh(50);
    await vi.waitFor(async () => expect((await read(newAddress())).status).toBe(503));

    // A URL of its own, so the edge holds no page for it.
    const page = await call(`/recipes?filter=level:easy&try=${crypto.randomUUID()}`, {}, newAddress());
    expect(page.status).toBe(503);
    expect(page.headers.get("content-type")).toContain("text/html");
    const wait = Number(page.headers.get("retry-after"));
    expect(Number.isInteger(wait) && wait > 0 && wait <= 86_400, String(wait)).toBe(true);
    expect(await page.text()).toContain(words.breather);

    const data = await call("/recipes/index.json", {}, newAddress());
    expect(data.status).toBe(503);
    expect(await data.json()).toEqual(problem(503, "daily-limit", words.breather));
  });

  it("count the pool in batches, not read by read", async () => {
    const { batches } = poolAnswers(true);
    await readFresh(120);
    await vi.waitFor(() => expect(batches).toEqual([50, 50]));
  });

  it("count only the reads that were allowed", async () => {
    const { batches } = poolAnswers(true);
    const address = newAddress();
    await times(anonReadsPerMinute, () => read(address), 200);
    await times(60, () => read(address), 429);
    await readFresh(49 - anonReadsPerMinute);
    expect(batches).toEqual([]);
  });

  it("a closed anonymous pool leaves a signed-in cook's resources working", async () => {
    const { batches } = poolAnswers(false);
    await readFresh(50);
    await vi.waitFor(async () => expect((await read(newAddress())).status).toBe(503));

    const { client } = await connect(cookE);
    try {
      const { resources } = await client.listResources();
      expect(resources.length).toBeGreaterThan(0);
      const recipe = await client.readResource({ uri: "sudofood://recipes/carbonara" });
      expect(JSON.parse((recipe.contents[0] as { text: string }).text)).toMatchObject({ id: "carbonara" });
    } finally {
      await client.close();
    }
    expect(batches).toEqual([50]);
  });

  it("send each count of the pool once, at most 50 reads, whether or not the count could be sent", async () => {
    const { batches } = poolAnswers(true);
    const refuse = () => {
      throw new Error("This context has no ExecutionContext");
    };
    for (let i = 0; i < 120; i++) await anonymousDayOpen(env, refuse).catch(() => {});
    await vi.waitFor(() => expect(batches).toEqual([50, 50]));
  });

  it("keep the day open when the pool cannot be counted, and log it without an id", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const answer of ["unavailable", "unreachable"] as const) {
      resetAnonymousReads();
      const { batches, stop } = poolAnswers(answer);
      await readFresh(50);
      await vi.waitFor(() => expect(batches).toEqual([50]));
      expect((await read(newAddress())).status).toBe(200);
      stop();
    }
    const lines = logged.mock.calls.flat().join(" ");
    expect(lines).toContain("anonymous reads");
    expect(lines).not.toMatch(/198\.51\.100/);
  });
});

describe("daily caps", () => {
  it("answer a write past the daily cap on public writes with 503 and a log line", async () => {
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/rest/v1/profiles" && init?.method === "POST") {
        // What PostgREST answers when migration 0007's trigger refuses the write.
        return Response.json({ code: "PT503", message: words.breather, details: null, hint: null }, { status: 503 });
      }
      return real(input, init);
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await call("/auth/handle", {
      method: "POST",
      headers: { origin, cookie: `__Host-sf_access=${fixture.cookAFirstParty}` },
      body: new URLSearchParams({ handle: "renamed", next: "/" }),
    });
    expect(res.status).toBe(503);
    expect(await res.text()).toContain(words.breather);
    expect(logged.mock.calls.flat().join(" ")).toContain("daily cap");
  });
});
