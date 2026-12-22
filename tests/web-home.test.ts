import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import worker from "../src/index.ts";
import { frontPageKey } from "../src/web/home.ts";

const fixture = inject("auth");

const site = "https://sudo.food";
const split = { ...env, PUBLIC_ORIGIN: site, API_URL: "https://api.sudo.food", MCP_URL: "https://mcp.sudo.food" };

// Each request from its own address, so the read limit does not carry over from another test. The
// addresses are this file's own (IPv6 documentation space): tests/web-recipes.test.ts draws from
// 192.0.2.0/24 and counts one address's page views, so a shared range made it fail now and then. The
// edge keeps one copy of the front page whatever the query, so a fresh request drops it first.
async function home(init?: RequestInit, query = "", fresh = true, bindings: Env = split): Promise<Response> {
  if (fresh) await caches.default.delete(await frontPageKey(bindings, site));
  const address = `2001:db8:f00d::${crypto.randomUUID().slice(0, 4)}`;
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`${site}/${query}`, { redirect: "manual", headers: { "cf-connecting-ip": address }, ...init }), bindings, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function service(path: string, init: RequestInit) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    ...init,
    headers: { apikey: env.SUPABASE_SECRET_KEY, "content-type": "application/json", prefer: "return=representation" },
  });
  expect(res.ok, await res.clone().text()).toBe(true);
  return res;
}

const run = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const slugs = ["a", "b"].map((letter) => `wh${run}${letter}`);

beforeAll(async () => {
  const [row] = (await (await service("/recipe_versions?recipe_id=eq.carbonara&version=eq.1&select=body", { method: "GET" })).json()) as { body: object }[];
  for (const slug of slugs) {
    const title = `Home fixture ${slug}`;
    await service("/recipes", { method: "POST", body: JSON.stringify({ id: slug, title }) });
    await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: slug, version: 1, body: { ...row!.body, title } }) });
    expect((await fetch(`${fixture.setupUrl}/versions/${slug}/1/publish`, { method: "POST" })).status).toBe(204);
  }
});

afterAll(async () => {
  for (const slug of slugs) {
    await fetch(`${fixture.setupUrl}/versions/${slug}/1`, { method: "DELETE" });
    await service(`/recipes?id=eq.${slug}`, { method: "DELETE" });
  }
});

describe("the front page", () => {
  it("has a link to each published recipe", async () => {
    const res = await home();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const body = await res.text();
    expect(body).toContain("data-slider");
    expect(body).not.toContain("data-slider-slot");
    for (const slug of slugs) expect(body).toContain(`href="/recipes/${slug}"`);
  });

  it("a store that fails leaves the page without a slider, and it is not kept", async () => {
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      (input instanceof Request ? input.url : String(input)).startsWith(env.SUPABASE_URL) ? Promise.reject(new Error("the store is down")) : real(input, init),
    );
    try {
      const res = await home();
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain("<h1");
      expect(body).not.toContain("data-slider");
      expect(body).not.toContain("0 recipes");
      expect(res.headers.get("cache-control")).not.toBe("public, max-age=60");
    } finally {
      spy.mockRestore();
    }
  });

  it("a query does not make a new database read", async () => {
    const links = (body: string) => [...body.matchAll(/href="\/recipes\/[^"]+"/g)].map(([link]) => link);
    const first = await home();
    expect(first.status).toBe(200);
    const expected = links(await first.text());
    expect(expected.length).toBeGreaterThan(0);
    const spy = vi.spyOn(globalThis, "fetch");
    try {
      for (const query of ["?bust=1", "?bust=2"]) {
        const res = await home(undefined, query, false);
        expect(res.status).toBe(200);
        expect(links(await res.text()), query).toEqual(expected);
      }
      const store = spy.mock.calls.filter(([input]) => (input instanceof Request ? input.url : String(input)).startsWith(env.SUPABASE_URL));
      expect(store.length).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  // home.js and tui.css keep their names across deploys, so a browser asks again for the page each time,
  // and the edge keeps a copy per build: an old page never meets a new script.
  it("the browser asks again for the page each time, and only the edge keeps it a minute", async () => {
    const first = await home();
    expect(first.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    await first.body?.cancel();
    const hit = await home(undefined, "", false);
    expect(hit.headers.get("x-cache")).toBe("hit");
    expect(hit.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    await hit.body?.cancel();
  });

  const deploy = (id: string) => ({ ...split, CF_VERSION_METADATA: { id, tag: "", timestamp: "" } }) as Env;

  it("the front page's edge copy belongs to one deploy, whatever the query", async () => {
    const [one, two] = [deploy(`${run}-1`), deploy(`${run}-2`)];
    expect(await frontPageKey(one, site)).not.toBe(await frontPageKey(two, site));
    expect(await frontPageKey(one, `${site}/?a=1`)).toBe(await frontPageKey(one, site));
    await (await home(undefined, "", true, one)).text();
    const other = await home(undefined, "", true, two);
    expect(other.headers.get("x-cache")).toBeNull();
    await other.text();
    const same = await home(undefined, "?any=1", false, one);
    expect(same.headers.get("x-cache")).toBe("hit");
    await same.text();
    for (const bindings of [one, two]) await caches.default.delete(await frontPageKey(bindings, site));
  });

  // A runtime without the version binding keys the copy on the built page's etag.
  it("without a version id, a new build's page never gets the previous build's kept copy", async () => {
    const { CF_VERSION_METADATA: _, ...unversioned } = split as Env & { CF_VERSION_METADATA?: unknown };
    await (await home(undefined, "", true, unversioned as Env)).text();
    const marker = `<meta name="build" content="${run}">`;
    const rebuilt = {
      ...unversioned,
      ASSETS: {
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          const built = await env.ASSETS.fetch(new Request(input, init));
          const headers = new Headers(built.headers);
          headers.set("etag", `"${run}"`);
          const body = built.body === null ? null : (await built.text()).replace("</head>", `${marker}</head>`);
          return new Response(body, { status: built.status, headers });
        },
      },
    } as unknown as Env;
    const res = await home(undefined, "", false, rebuilt);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-cache")).toBeNull();
    expect(await res.text()).toContain(marker);
    await caches.default.delete(await frontPageKey(rebuilt, site));
  });

  it("keeps the site's headers", async () => {
    const res = await home();
    expect(res.headers.get("content-security-policy")).toContain("manifest-src 'self'");
    await res.body?.cancel();
  });

  it("HEAD / answers like GET without a body", async () => {
    const res = await home({ method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toBe("");
  });
});
