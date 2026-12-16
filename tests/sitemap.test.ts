import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import worker from "../src/index.ts";

const fixture = inject("auth");

const site = "https://sudo.food";
const apiHost = "https://api.sudo.food";
const mcpHost = "https://mcp.sudo.food";
const split = { PUBLIC_ORIGIN: site, API_URL: apiHost, MCP_URL: mcpHost };

const builtPaths = ["/", "/docs/", "/docs/filters/", "/docs/data/"];
const pagesSitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${builtPaths.map((path) => `<url><loc>${site}${path}</loc><lastmod>2026-12-14</lastmod></url>`).join("\n")}
</urlset>`;

// What the build wrote to dist/, or a build that lost its sitemap.
const assets = (built: boolean): Fetcher =>
  ({ fetch: async (input: RequestInfo | URL) => (built && new URL(input instanceof Request ? input.url : String(input)).pathname === "/sitemap-pages.xml" ? new Response(pagesSitemap) : new Response("", { status: 404 })) }) as unknown as Fetcher;

async function at(url: string, built = true): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(url), { ...env, ...split, ASSETS: assets(built) }, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function service(path: string, init: RequestInit) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    ...init,
    headers: { apikey: fixture.secretKey, "content-type": "application/json", prefer: "return=representation" },
  });
  expect(res.ok, await res.clone().text()).toBe(true);
  return res;
}

const locs = (xml: string) => [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((match) => match[1]);

beforeEach(() => caches.default.delete(`${site}/sitemap.xml`));
afterEach(() => vi.restoreAllMocks());

describe("/sitemap.xml", () => {
  it("lists the built pages and every published recipe with its update time, cacheable for a minute", async () => {
    // Other test files publish recipes at the same time, so a recipe can appear between the sitemap and
    // the read of the recipes. Compare the two again until they come from one moment.
    await vi.waitFor(
      async () => {
        await caches.default.delete(`${site}/sitemap.xml`);
        const res = await at(`${site}/sitemap.xml`);
        const xml = await res.text();

        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("application/xml");
        expect(res.headers.get("cache-control")).toBe("public, max-age=60");
        for (const path of builtPaths) expect(locs(xml), path).toContain(`${site}${path}`);
        const published = (await (await service("/recipes?status=eq.published&select=id,updated_at", { method: "GET" })).json()) as { id: string; updated_at: string }[];
        expect(published.length).toBeGreaterThan(0);
        for (const { id, updated_at } of published) {
          expect(xml, id).toMatch(new RegExp(`<loc>${site}/recipes/${id}</loc>\\s*<lastmod>${updated_at.slice(0, 10)}`));
        }
        expect(locs(xml)).toHaveLength(builtPaths.length + published.length);
      },
      { timeout: 15_000, interval: 250 },
    );
  });

  it("lists no draft and no rejected recipe", async () => {
    await service("/recipes", { method: "POST", body: JSON.stringify({ id: "sitemap-draft", title: "A draft" }) });
    await service("/recipes", { method: "POST", body: JSON.stringify({ id: "sitemap-rejected", title: "Rejected" }) });
    try {
      await service("/recipes?id=eq.sitemap-rejected", { method: "PATCH", body: JSON.stringify({ status: "rejected" }) });
      const xml = await (await at(`${site}/sitemap.xml`)).text();

      expect(xml).not.toContain("sitemap-draft");
      expect(xml).not.toContain("sitemap-rejected");
      expect(xml).toContain(`${site}/recipes/carbonara`);
    } finally {
      await service("/recipes?id=in.(sitemap-draft,sitemap-rejected)", { method: "DELETE" });
    }
  });

  it("lists a recipe published after the minute's cache is gone", async () => {
    const v1 = ((await (await service("/recipe_versions?recipe_id=eq.carbonara&version=eq.1&select=body", { method: "GET" })).json()) as { body: object }[])[0]!.body;
    await service("/recipes", { method: "POST", body: JSON.stringify({ id: "sitemap-fresh", title: "Fresh" }) });
    try {
      await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: "sitemap-fresh", version: 1, body: { ...v1, title: "Fresh" } }) });
      expect(await (await at(`${site}/sitemap.xml`)).text()).not.toContain("sitemap-fresh");

      expect((await fetch(`${fixture.setupUrl}/versions/sitemap-fresh/1/publish`, { method: "POST" })).status).toBe(204);
      await caches.default.delete(`${site}/sitemap.xml`);

      expect(await (await at(`${site}/sitemap.xml`)).text()).toContain(`${site}/recipes/sitemap-fresh`);
    } finally {
      expect((await fetch(`${fixture.setupUrl}/versions/sitemap-fresh/1`, { method: "DELETE" })).status).toBe(204);
      await service("/recipes?id=eq.sitemap-fresh", { method: "DELETE" });
    }
  });

  it("answers 503, never kept, when the database cannot be reached, rather than a sitemap with no recipes", async () => {
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      return url.startsWith(env.SUPABASE_URL) ? Promise.reject(new TypeError("fetch failed")) : real(input, init);
    });
    const res = await at(`${site}/sitemap.xml`);

    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).not.toContain("<urlset");

    vi.restoreAllMocks();
    expect((await at(`${site}/sitemap.xml`)).status, "the next request asks the database again").toBe(200);
  });

  it("answers 503 when the database answers an error", async () => {
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      return url.startsWith(env.SUPABASE_URL) ? new Response("down", { status: 500 }) : real(input, init);
    });
    const res = await at(`${site}/sitemap.xml`);

    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("lists the landing page and the recipes, and logs it, when the build wrote no sitemap-pages.xml", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await at(`${site}/sitemap.xml`, false);
    const xml = await res.text();

    expect(res.status).toBe(200);
    expect(locs(xml)).toContain(`${site}/`);
    expect(locs(xml)).toContain(`${site}/recipes/carbonara`);
    expect(locs(xml)).not.toContain(`${site}/docs/`);
    expect(log).toHaveBeenCalledWith("sitemap: the build wrote no sitemap-pages.xml");
  });

  it("is not answered on the API host or the MCP host", async () => {
    for (const host of [apiHost, mcpHost]) {
      const res = await at(`${host}/sitemap.xml`);
      expect(res.status, host).toBe(404);
      expect(await res.text(), host).not.toContain("<urlset");
    }
  });
});

describe("/robots.txt", () => {
  it("allows everyone and names the sitemap, cacheable for an hour", async () => {
    const res = await at(`${site}/robots.txt`);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
    expect((await res.text()).split("\n").filter(Boolean)).toEqual(["User-agent: *", "Allow: /", `Sitemap: ${site}/sitemap.xml`]);
  });

  it("is not answered on the API host or the MCP host", async () => {
    for (const host of [apiHost, mcpHost]) {
      const res = await at(`${host}/robots.txt`);
      expect(res.status, host).toBe(404);
      expect(await res.text(), host).not.toContain("User-agent");
    }
  });
});
