import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";

// The Worker as at go-live: the site, REST and MCP each on a host of its own.
const site = "https://sudo.food";
const apiHost = "https://api.sudo.food";
const mcpHost = "https://mcp.sudo.food";
const split = { PUBLIC_ORIGIN: site, API_URL: apiHost, MCP_URL: mcpHost };

// Waits for the edge cache's write too, so the next test starts from an empty cache.
async function at(url: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(url, init), { ...env, ...split }, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const keys = ["chefs", "cooking", "done", "kitchens", "per_hour", "recipes", "since"];

// Each test asks the database, not an answer an earlier test left at the edge.
beforeEach(() => caches.default.delete(`${site}/stats.json`));
afterEach(() => vi.restoreAllMocks());

function failDatabase(answer: () => Promise<Response>) {
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    return url.endsWith("/rpc/site_stats") ? answer() : real(input, init);
  });
}

describe("/stats.json", () => {
  it("answers the site's totals on the site host, cacheable for a minute", async () => {
    const res = await at(`${site}/stats.json`);

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const stats = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(stats).sort()).toEqual(keys);
    for (const key of ["chefs", "recipes", "cooking", "done", "kitchens"]) expect(Number.isInteger(stats[key]), key).toBe(true);
    expect(stats.per_hour).toHaveLength(3);
    expect(stats.since).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("does not answer the totals on the API host or the MCP host", async () => {
    for (const host of [apiHost, mcpHost]) {
      const res = await at(`${host}/stats.json`);
      expect(res.status, host).toBe(404);
      expect(await res.text(), host).not.toContain('"chefs"');
    }
  });

  it("answers 503 with no numbers when the database answers an error, and keeps no failure", async () => {
    failDatabase(async () => new Response("down", { status: 500 }));
    const res = await at(`${site}/stats.json`);

    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "unavailable" });

    vi.restoreAllMocks();
    expect((await at(`${site}/stats.json`)).status, "the next request asks the database again").toBe(200);
  });

  it("answers 503 with no numbers when the database cannot be reached", async () => {
    failDatabase(() => Promise.reject(new TypeError("fetch failed")));
    const res = await at(`${site}/stats.json`);

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "unavailable" });
  });
});
