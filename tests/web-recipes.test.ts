import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import worker from "../src/index.ts";
import { recipeIndex } from "../src/web/recipes.ts";
// After the web module: the API's modules import each other in a ring that only loads from the web side first.
import { countPublished, listPublished } from "../src/api/routes/recipes.ts";

const fixture = inject("auth");
const readsPerMinute = inject("readsPerMinute");

const site = "https://sudo.food";
const apiHost = "https://api.sudo.food";
const split = { ...env, PUBLIC_ORIGIN: site, API_URL: apiHost, MCP_URL: "https://mcp.sudo.food" };

async function at(url: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(url, { redirect: "manual", ...init }), split, ctx);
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

type Item = Record<string, unknown> & { id: string };
const index = async (filter: string) => (await (await at(`${site}/recipes/index.json?filter=${encodeURIComponent(filter)}`)).json()) as { total: number; items: Item[] };
const apiIds = async (filter: string) => {
  const res = await at(`${apiHost}/recipes?filter=${encodeURIComponent(filter)}&sort=-created_at&limit=100`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { items: Item[] }).items.map(({ id }) => id);
};

// Other suites publish recipes into the same database, so every exact count reads this run's own four:
// carbonara's body under an ingredient tag nobody else uses, two easy and two medium.
const run = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const tag = `wr${run}`;
const own = `ingredients.tags:${tag}`;
const slugs = ["a", "b", "c", "d"].map((letter) => `wr${run}${letter}`);

beforeAll(async () => {
  const [row] = (await (await service("/recipe_versions?recipe_id=eq.carbonara&version=eq.1&select=body", { method: "GET" })).json()) as {
    body: { ingredients: { tags?: string[] }[] };
  }[];
  const body = row!.body;
  for (const [at, slug] of slugs.entries()) {
    const ingredients = body.ingredients.map((line, i) => (i === 0 ? { ...line, tags: [...(line.tags ?? []), tag] } : line));
    const title = `Index fixture ${slug}`;
    await service("/recipes", { method: "POST", body: JSON.stringify({ id: slug, title }) });
    await service("/recipe_versions", {
      method: "POST",
      body: JSON.stringify({ recipe_id: slug, version: 1, body: { ...body, title, ingredients, level: at < 2 ? "easy" : "medium" } }),
    });
    expect((await fetch(`${fixture.setupUrl}/versions/${slug}/1/publish`, { method: "POST" })).status).toBe(204);
  }
});

afterAll(async () => {
  for (const slug of slugs) {
    await fetch(`${fixture.setupUrl}/versions/${slug}/1`, { method: "DELETE" });
    await service(`/recipes?id=eq.${slug}`, { method: "DELETE" });
  }
});

describe("/recipes/index.json", () => {
  it("answers every match in the API's order, with an exact total", async () => {
    const res = await at(`${site}/recipes/index.json?filter=${encodeURIComponent(own)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const { total, items } = (await res.json()) as { total: number; items: Item[] };
    expect(total).toBe(4);
    expect(items.map(({ id }) => id)).toEqual(await apiIds(own));
    expect(items.map(({ id }) => id).sort()).toEqual(slugs);
  });

  it("finds carbonara and doner by sear, in the API's order", async () => {
    const ids = (await index("technique_ids:sear")).items.map(({ id }) => id);
    const api = await apiIds("technique_ids:sear");
    expect(ids).toEqual(expect.arrayContaining(["carbonara", "doner"]));
    const order = (list: string[]) => list.filter((id) => id === "carbonara" || id === "doner");
    expect(order(ids)).toEqual(order(api));
  });

  it("gives each item the fields the page shows, steps and ingredients as counts", async () => {
    const [item] = (await index(`${own} AND id:${slugs[0]}`)).items;
    expect(Object.keys(item!).sort()).toEqual(
      ["by", "cooked", "cover", "created_at", "equipment_ids", "id", "ingredients", "level", "main", "photos", "steps", "tags", "technique_ids", "title", "total_minutes"].sort(),
    );
    expect(item).toMatchObject({ id: slugs[0], level: "easy", main: "tagliatelle", by: null, cover: null, photos: 0, cooked: 0 });
    expect(item!.tags).toContain(tag);
    expect(item!.technique_ids).toContain("sear");
    expect(typeof item!.steps).toBe("number");
    expect(item!.ingredients).toBeGreaterThan(1);
  });

  it("stops the items at the cap and keeps the total exact", async () => {
    const { total, items } = await recipeIndex(split, own, 3);
    expect(total).toBe(4);
    expect(items.map(({ id }) => id)).toEqual((await apiIds(own)).slice(0, 3));
  });

  it("answers what listPublished and countPublished read", async () => {
    const rows = await listPublished(split, own, 100);
    expect(rows.map(({ id }) => id)).toEqual(await apiIds(own));
    expect(await countPublished(split, own)).toBe(4);
    expect(await countPublished(split, `${own} AND level:easy`)).toBe(2);
  });

  it("answers a filter that does not parse with the API's 400 and the parser's message", async () => {
    const filter = "total_minutes:[* TO 45";
    const res = await at(`${site}/recipes/index.json?filter=${encodeURIComponent(filter)}`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { detail: string };
    const api = await at(`${apiHost}/recipes?filter=${encodeURIComponent(filter)}`);
    expect(api.status).toBe(400);
    expect(body).toEqual(await api.json());
    expect(body.detail).toContain("missing `]`");
  });

  it("is not answered on the API host", async () => {
    expect((await at(`${apiHost}/recipes/index.json`)).status).toBe(404);
  });
});

describe("/recipes/counts.json", () => {
  it("counts each query exactly, OR and NOT included, as many as the index lists", async () => {
    const queries = [own, `${own} AND level:easy`, `${own} AND (level:medium OR id:${slugs[0]})`, `${own} AND NOT id:${slugs[1]}`];
    const res = await at(`${site}/recipes/counts.json?${queries.map((q) => `q=${encodeURIComponent(q)}`).join("&")}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const counts = (await res.json()) as number[];
    expect(counts).toEqual([4, 2, 3, 3]);
    for (const [at, q] of queries.entries()) expect((await index(q)).items).toHaveLength(counts[at]!);
  });

  it("counts sear's two library recipes", async () => {
    const res = await at(`${site}/recipes/counts.json?q=${encodeURIComponent("technique_ids:sear AND (id:carbonara OR id:doner)")}`);
    expect(await res.json()).toEqual([2]);
  });

  it("refuses more than 8 queries, and a query that does not parse", async () => {
    const nine = await at(`${site}/recipes/counts.json?${Array.from({ length: 9 }, () => "q=level:easy").join("&")}`);
    expect(nine.status).toBe(400);
    expect(((await nine.json()) as { detail: string }).detail).toContain("8");
    const bad = await at(`${site}/recipes/counts.json?q=level:easy&q=${encodeURIComponent("total_minutes:[* TO 45")}`);
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { detail: string }).detail).toContain("missing `]`");
  });
});

describe("the JSON routes' rate limit", () => {
  it("counts both against the read bucket, not the assets'", async () => {
    const address = `203.0.113.${1 + Math.floor(Math.random() * 250)}`;
    const headers = { "cf-connecting-ip": address };
    for (let i = 0; i < readsPerMinute; i++) {
      const res = await at(`${site}/recipes/${i % 2 === 0 ? "index.json?filter=id:carbonara" : "counts.json?q=id:carbonara"}`, { headers });
      expect(res.status).toBe(200);
      await res.body?.cancel();
    }
    expect((await at(`${site}/recipes/counts.json?q=id:carbonara`, { headers })).status).toBe(429);
    expect((await at(`${site}/recipes/index.json`, { headers })).status).toBe(429);
  });
});
