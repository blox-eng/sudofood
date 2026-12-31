import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import worker from "../src/index.ts";
import { featured } from "../src/web/featured.ts";
import { indexCap, recipeIndex, recipesMarkup } from "../src/web/recipes.ts";
// After the web module: the API's modules import each other in a ring that only loads from the web side first.
import { countPublished, listPublished, type PublishedRow } from "../src/api/routes/recipes.ts";

const fixture = inject("auth");
const anonReadsPerMinute = inject("anonReadsPerMinute");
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
// The last fixture holds a recipe photo and a photo on step 1, so its preview has a strip.
const [ownPhoto, stepPhoto] = [crypto.randomUUID(), crypto.randomUUID()];

beforeAll(async () => {
  const [row] = (await (await service("/recipe_versions?recipe_id=eq.carbonara&version=eq.1&select=body", { method: "GET" })).json()) as {
    body: { ingredients: { tags?: string[] }[] };
  }[];
  const body = row!.body as NonNullable<typeof row>["body"] & { steps: { attachment_ids?: string[] }[] };
  for (const [at, slug] of slugs.entries()) {
    const ingredients = body.ingredients.map((line, i) => (i === 0 ? { ...line, tags: [...(line.tags ?? []), tag] } : line));
    const title = `Index fixture ${slug}`;
    const photographed = at === 3;
    const steps = photographed ? body.steps.map((step, i) => (i === 0 ? { ...step, attachment_ids: [stepPhoto] } : step)) : body.steps;
    await service("/recipes", { method: "POST", body: JSON.stringify({ id: slug, title, ...(photographed && { attachment_ids: [ownPhoto] }) }) });
    await service("/recipe_versions", {
      method: "POST",
      body: JSON.stringify({ recipe_id: slug, version: 1, body: { ...body, title, ingredients, steps, level: at < 2 ? "easy" : "medium" } }),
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

  it("finds doner and porchetta by roast, in the API's order", async () => {
    const ids = (await index("technique_ids:roast")).items.map(({ id }) => id);
    const api = await apiIds("technique_ids:roast");
    expect(ids).toEqual(expect.arrayContaining(["doner", "porchetta"]));
    const order = (list: string[]) => list.filter((id) => id === "doner" || id === "porchetta");
    expect(order(ids)).toEqual(order(api));
  });

  it("gives each item the fields the page shows, steps and ingredients as counts", async () => {
    const [item] = (await index(`${own} AND id:${slugs[0]}`)).items;
    expect(Object.keys(item!).sort()).toEqual(
      [
        "by",
        "cooked",
        "cover",
        "created_at",
        "equipment_ids",
        "id",
        "ingredients",
        "level",
        "main",
        "photos",
        "servings",
        "step1",
        "steps",
        "strip",
        "tags",
        "technique_ids",
        "title",
        "total_minutes",
      ].sort(),
    );
    expect(item).toMatchObject({ id: slugs[0], level: "easy", main: "tagliatelle", by: null, cover: null, photos: 0, cooked: 0, strip: [] });
    expect(item!.tags).toContain(tag);
    expect(item!.technique_ids).toContain("sear");
    expect(typeof item!.steps).toBe("number");
    expect(item!.ingredients).toBeGreaterThan(1);
  });

  it("gives every item what the preview shows: the photo strip in the page's order and step 1's first lines", async () => {
    const [item] = (await index(`${own} AND id:${slugs[3]}`)).items as (Item & { step1: string; servings: number; strip: unknown[]; cover: unknown })[];
    const title = `Index fixture ${slugs[3]}`;
    expect(item!.strip).toEqual([
      { url: `${apiHost}/attachments/${ownPhoto}/content`, alt: title, step: null },
      { url: `${apiHost}/attachments/${stepPhoto}/content`, alt: `${title}, step 1`, step: 1 },
    ]);
    expect(item!.cover).toEqual({ url: `${apiHost}/attachments/${ownPhoto}/content`, alt: title });
    expect(item!.servings).toBeGreaterThan(0);
    expect(item!.step1.length).toBeGreaterThan(0);
    expect(item!.step1.length).toBeLessThanOrEqual(181);
    const [api] = ((await (await at(`${apiHost}/recipes/${slugs[3]}`)).json()) as { steps: { text: string }[] }).steps;
    expect(api!.text.startsWith(item!.step1.replace(/…$/, ""))).toBe(true);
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

  it("reads no recipe body for the list, only the columns the page shows", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    try {
      await listPublished(split, own, 100);
      const selects = spy.mock.calls
        .map(([input]) => new URL(input instanceof Request ? input.url : String(input)))
        .filter((url) => url.pathname.endsWith("/recipes_current"))
        .map((url) => url.searchParams.get("select")!.split(","));
      expect(selects.length).toBeGreaterThan(0);
      for (const select of selects) expect(select).not.toContain("body");
    } finally {
      spy.mockRestore();
    }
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

describe("/recipes/index.json with suggestion queries", () => {
  const withCounts = (filter: string, queries: string[]) =>
    at(`${site}/recipes/index.json?filter=${encodeURIComponent(filter)}${queries.map((q) => `&q=${encodeURIComponent(q)}`).join("")}`);

  it("answers the matches and counts each q exactly, OR and NOT included, as many as the index lists", async () => {
    const queries = [own, `${own} AND level:easy`, `${own} AND (level:medium OR id:${slugs[0]})`, `${own} AND NOT id:${slugs[1]}`];
    const res = await withCounts(own, queries);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const body = (await res.json()) as { total: number; items: Item[]; counts: number[] };
    expect(body.total).toBe(4);
    expect(body.items.map(({ id }) => id).sort()).toEqual(slugs);
    expect(body.counts).toEqual([4, 2, 3, 3]);
    for (const [at, q] of queries.entries()) expect((await index(q)).items).toHaveLength(body.counts[at]!);
  });

  it("counts roast's two library recipes", async () => {
    const res = await withCounts(own, ["technique_ids:roast AND (id:doner OR id:porchetta)"]);
    expect(((await res.json()) as { counts: number[] }).counts).toEqual([2]);
  });

  it("answers no counts when no q is given", async () => {
    expect(((await (await withCounts(own, [])).json()) as { counts: number[] }).counts).toEqual([]);
  });

  it("refuses more than 8 q; a q that does not parse counts null", async () => {
    const nine = await withCounts(own, Array.from({ length: 9 }, () => "level:easy"));
    expect(nine.status).toBe(400);
    expect(((await nine.json()) as { detail: string }).detail).toContain("8");
    const bad = await withCounts(own, [own, "total_minutes:[* TO 45"]);
    expect(bad.status).toBe(200);
    expect(((await bad.json()) as { counts: (number | null)[] }).counts).toEqual([4, null]);
  });

  it("keeps the counts beside the parser's message when the filter does not parse", async () => {
    const res = await withCounts("total_minutes:[* TO 45", [own]);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { detail: string; counts: number[] };
    expect(body.detail).toContain("missing `]`");
    expect(body.counts).toEqual([4]);
  });

  it("no longer answers /recipes/counts.json", async () => {
    expect((await at(`${site}/recipes/counts.json?q=level:easy`)).status).toBe(404);
  });
});

describe("the anonymous limit on the recipes page and its data", () => {
  it("counts a read with no sign-in against the anonymous API's limit", async () => {
    const address = `203.0.113.${1 + Math.floor(Math.random() * 250)}`;
    const headers = { "cf-connecting-ip": address };
    for (let i = 0; i < anonReadsPerMinute; i++) {
      const res = await at(`${site}/recipes/index.json?filter=id:carbonara&q=id:carbonara`, { headers });
      expect(res.status).toBe(200);
      await res.body?.cancel();
    }
    expect((await at(`${site}/recipes/index.json`, { headers })).status).toBe(429);
  });

  it("counts the recipes page with no sign-in, whatever its query, against the same limit", async () => {
    const address = `192.0.2.${1 + Math.floor(Math.random() * 250)}`;
    const headers = { "cf-connecting-ip": address };
    for (let i = 0; i < anonReadsPerMinute; i++) {
      const res = await at(`${site}/recipes?filter=${encodeURIComponent(`title:b${i}`)}`, { headers });
      expect(res.status).toBe(200);
      await res.body?.cancel();
    }
    const refused = await at(`${site}/recipes?x=1`, { headers });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    await refused.body?.cancel();
  });

  it("counts a recipes page the edge keeps as a page view, past the anonymous limit up to READ_LIMIT", async () => {
    const address = `192.0.2.${1 + Math.floor(Math.random() * 250)}`;
    const headers = { "cf-connecting-ip": address };
    const url = `${site}/recipes?view=table&try=${crypto.randomUUID()}`;
    const first = await at(url, { headers });
    expect(first.status).toBe(200);
    expect(first.headers.get("x-cache")).toBeNull();
    await first.body?.cancel();
    for (let i = 0; i < readsPerMinute; i++) {
      const res = await at(url, { headers });
      expect([res.status, res.headers.get("x-cache")], `request ${i + 2}`).toEqual([200, "hit"]);
      await res.body?.cancel();
    }
    const refused = await at(url, { headers });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    await refused.body?.cancel();
  });
});

describe("the edge cache of the recipes page and its data", () => {
  const supabase = (spy: { mock: { calls: Parameters<typeof fetch>[] } }) =>
    spy.mock.calls.filter(([input]) => (input instanceof Request ? input.url : String(input)).startsWith(env.SUPABASE_URL)).length;

  for (const path of ["/recipes/index.json?filter=level:easy&q=level:medium", "/recipes?filter=level:easy&view=table"]) {
    it(`answers the second ${path.split("?")[0]} from the edge, by its full URL, with no database read`, async () => {
      const first = await at(`${site}${path}`);
      expect(first.status).toBe(200);
      const body = await first.text();
      const spy = vi.spyOn(globalThis, "fetch");
      try {
        const second = await at(`${site}${path}`);
        expect(second.status).toBe(200);
        expect(second.headers.get("x-cache")).toBe("hit");
        expect(await second.text()).toBe(body);
        expect(supabase(spy)).toBe(0);
        const other = await at(`${site}${path}x`);
        expect(other.headers.get("x-cache")).toBeNull();
        await other.body?.cancel();
      } finally {
        spy.mockRestore();
      }
    });
  }
});

// A published row as listPublished reads it, with only what the page draws.
function row(id: string, over: Partial<PublishedRow> & { steps?: { label: string; text: string; attachment_ids?: string[] }[] } = {}): PublishedRow {
  const { steps = [{ label: "Sear", text: "Pat the pork dry and sear it in a hot pan." }], ...rest } = over;
  return {
    id,
    title: `Title ${id}`,
    level: "easy",
    main: "pork",
    total_minutes: 35,
    created_at: "2026-12-01T00:00:00.000000+00:00",
    attachment_ids: [],
    photos: 0,
    cooked: 0,
    author_handle: null,
    written_by_cook: false,
    technique_ids: [],
    equipment_ids: [],
    ingredient_tags: [],
    step1: steps[0]?.text.slice(0, 181) ?? null,
    step_photos: steps.map((step) => step.attachment_ids ?? []),
    step_count: steps.length,
    ingredient_count: 2,
    base_servings: 4,
    ...rest,
  };
}
const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T10:00:00.000000+00:00`;
const views = ["split", "gallery", "table"] as const;
const draw = (rows: PublishedRow[], over: Partial<Parameters<typeof recipesMarkup>[0]> = {}, size?: number) =>
  recipesMarkup({ rows, matched: rows.length, total: rows.length, view: "split", page: 1, api: apiHost, ...over }, size).value;
const listed = (page: string) => [...page.matchAll(/class="entry[^"]*" href="\/recipes\/([^"]+)"/g)].map((m) => m[1]!);

describe("the recipes page's words from strangers", () => {
  it("escapes a cook's handle in every view, and the query a visitor typed", () => {
    const hostile = "<script>alert(1)</script>";
    const rows = [row("a", { author_handle: hostile, written_by_cook: true })];
    for (const view of views) {
      const page = draw(rows, { view });
      expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
      expect(page).not.toContain(hostile);
    }
    expect(draw(rows)).toContain("by &lt;script&gt;alert(1)&lt;/script&gt;");
    const page = draw(rows, { filter: `level:easy ${hostile}` });
    expect(page).toContain("level:easy &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(page).not.toContain(hostile);
  });
});

describe("featured", () => {
  it("fills the most cooked, the newest cook-written and the newest with a photo, in that order", () => {
    const rows = [
      row("old-cooked", { cooked: 3, created_at: day(1) }),
      row("new-cooked", { cooked: 3, created_at: day(2) }),
      row("less-cooked", { cooked: 1, created_at: day(9) }),
      row("cook-old", { written_by_cook: true, created_at: day(3) }),
      row("cook-new", { written_by_cook: true, created_at: day(4) }),
      row("photo-old", { photos: 2, created_at: day(5) }),
      row("photo-new", { photos: 1, created_at: day(6) }),
    ];
    expect(featured(rows).map(({ row: { id }, why }) => [id, why])).toEqual([
      ["new-cooked", "most cooked"],
      ["cook-new", "new from a cook"],
      ["photo-new", "newest photo"],
    ]);
  });

  it("features no recipe twice: a slot takes the next one", () => {
    const rows = [
      row("star", { cooked: 5, written_by_cook: true, photos: 1, created_at: day(9) }),
      row("cook", { written_by_cook: true, created_at: day(2) }),
      row("photo", { photos: 1, created_at: day(1) }),
    ];
    expect(featured(rows).map(({ row: { id } }) => id)).toEqual(["star", "cook", "photo"]);
  });

  it("leaves an empty slot out: with no cooks, two slots", () => {
    const rows = [row("cook", { written_by_cook: true, created_at: day(2) }), row("photo", { photos: 1, created_at: day(1) }), row("plain", { created_at: day(3) })];
    expect(featured(rows).map(({ row: { id } }) => id)).toEqual(["cook", "photo"]);
    expect(featured([row("plain")])).toEqual([]);
  });
});

describe("the recipes page's markup", () => {
  const photographed = row("a", {
    title: "Porchetta",
    total_minutes: 280,
    attachment_ids: ["c0ffee00-0000-4000-8000-000000000001"],
    photos: 3,
    steps: [
      { label: "Score", text: `Score the skin in a tight grid. ${"Keep the blade shallow. ".repeat(12)}`, attachment_ids: ["c0ffee00-0000-4000-8000-000000000002"] },
      { label: "Roast", text: "Roast it.", attachment_ids: ["c0ffee00-0000-4000-8000-000000000003"] },
    ],
  });

  it("previews the first recipe: cover, the labelled strip, title, facts, step 1's first lines and a link", () => {
    const page = draw([photographed, row("b")]);
    const preview = page.split('<span class="lg">preview</span>')[1]!;
    expect(preview).toContain(`src="${apiHost}/attachments/c0ffee00-0000-4000-8000-000000000001/content"`);
    expect([...preview.matchAll(/<small>(cover|step \d+)<\/small>/g)].map((m) => m[1])).toEqual(["cover", "step 1", "step 2"]);
    expect(preview).toContain("<h2>Porchetta</h2>");
    expect(preview).toContain("4 h 40 · easy · pork · 4 servings");
    expect(preview).toContain("Score the skin in a tight grid.");
    expect(preview).not.toContain("Keep the blade shallow. ".repeat(12));
    expect(preview).toMatch(/<a class="go" href="\/recipes\/a">[^<]*open the recipe<\/a>/);
  });

  it("draws a recipe with no photo as the terminal tile, never a grey box", () => {
    const page = draw([row("plain-one")], { view: "gallery" });
    expect(page).toContain("$ sudo cook plain-one");
    expect(page).toContain("✓ 1 step, 2 ingredients");
    expect(draw([row("plain-one")])).toContain("$ sudo cook plain-one");
  });

  it("lists each row with its time, level and main, and by its cook", () => {
    const page = draw([photographed, row("b", { total_minutes: 240, written_by_cook: true, author_handle: "alice" }), row("c")]);
    expect(listed(page)).toEqual(["b", "a", "c"]);
    expect(page).toContain("4 h 40");
    expect(page).toContain(">4 h<");
    expect(page).toContain(">35 min<");
    expect(page).toContain("easy · pork · by alice");
  });

  it("puts the table's columns in order: photo, name, time, level, main, by, photos", () => {
    const page = draw([photographed, row("b")], { view: "table" });
    expect([...page.matchAll(/<th[^>]*>([^<]+)<\/th>/g)].map((m) => m[1]!.toLowerCase())).toEqual(["photo", "name", "time", "level", "main", "by", "photos"]);
    expect(page).toContain('href="/recipes/b"');
  });

  it("loads every image lazily", () => {
    for (const view of views) {
      const images = [...draw([photographed, row("b")], { view }).matchAll(/<img [^>]*>/g)].map((m) => m[0]);
      expect(images.length).toBeGreaterThan(0);
      for (const image of images) expect(image).toContain('loading="lazy"');
    }
  });

  it("marks the featured first, repeats none below, and links the views", () => {
    const rows = [row("n1", { created_at: day(9) }), row("cook", { written_by_cook: true, created_at: day(2) }), row("n2", { created_at: day(8) }), row("photo", { photos: 1, created_at: day(1) })];
    const page = draw(rows);
    expect(listed(page)).toEqual(["cook", "photo", "n1", "n2"]);
    expect(page.match(/▲/g)).toHaveLength(2);
    for (const view of views) expect(page).toContain(`href="/recipes${view === "split" ? "" : `?view=${view}`}"`);
    const gallery = draw(rows, { view: "gallery" });
    expect(gallery).toContain('class="feat"');
    expect(gallery.match(/href="\/recipes\/cook"/g)).toHaveLength(1);
  });

  it("shows a page of rows and a more link, and page 2 repeats no featured recipe", () => {
    const rows = [row("cook", { written_by_cook: true, created_at: day(1) }), ...[9, 8, 7, 6].map((n) => row(`n${n}`, { created_at: day(n) }))];
    const first = draw(rows, {}, 3);
    expect(listed(first)).toEqual(["cook", "n9", "n8"]);
    expect(first).toContain('href="/recipes?page=2"');
    const second = draw(rows, { page: 2 }, 3);
    expect(listed(second)).toEqual(["n7", "n6"]);
    expect(second).not.toContain("▲");
    expect(second).not.toContain("page=3");
    expect(draw(rows, { view: "table", filter: "level:easy" }, 3)).toContain('href="/recipes?filter=level%3Aeasy&amp;view=table&amp;page=2"');
  });

  it("shows the applied query with clear, and features nothing under a query", () => {
    const rows = [row("cook", { written_by_cook: true, created_at: day(1) }), row("n9", { created_at: day(9) })];
    const page = draw(rows, { filter: "level:easy", matched: 2, total: 16 });
    expect(page).toMatch(/<b>&gt;<\/b>\s*<span>level:easy<\/span>/);
    expect(page).toMatch(/<a class="clear" href="\/recipes">clear<\/a>/);
    expect(page).toContain("recipes ─ 2 of 16");
    expect(listed(page)).toEqual(["cook", "n9"]);
    expect(page).not.toContain("▲");
    expect(draw(rows)).not.toContain('class="clear"');
  });
});

describe("/recipes", () => {
  // The publishing files run beside this one, so a recipe can go live between the page and the read
  // it is checked against. Compare the two again until they come from one moment.
  const oneMoment = { timeout: 15_000, interval: 250 };

  it("opens in the split view, featured first and not repeated, then the newest", async () => {
    await vi.waitFor(async () => {
      // A URL of each try's own: the edge keeps /recipes for a minute, and other files publish meanwhile.
      const res = await at(`${site}/recipes?try=${crypto.randomUUID()}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(res.headers.get("cache-control")).toBe("public, max-age=60");
      const page = await res.text();
      expect(page).toContain('class="split"');
      const rows = await listPublished(split, undefined, indexCap);
      const top = featured(rows).map(({ row: { id } }) => id);
      const expected = [...top, ...rows.map(({ id }) => id).filter((id) => !top.includes(id))].slice(0, 60);
      const ids = listed(page);
      expect(ids).toEqual(expected);
      expect(new Set(ids).size).toBe(ids.length);
      expect(page.match(/▲/g) ?? []).toHaveLength(top.length);
    }, oneMoment);
  });

  it("with a filter, lists exactly the index's answer, features nothing and offers clear", async () => {
    await vi.waitFor(async () => {
      const res = await at(`${site}/recipes?filter=${encodeURIComponent(own)}&try=${crypto.randomUUID()}`);
      expect(res.status).toBe(200);
      const page = await res.text();
      expect(listed(page)).toEqual((await index(own)).items.map(({ id }) => id));
      expect(page).not.toContain("▲");
      expect(page).toContain(`<span>${own}</span>`);
      expect(page).toMatch(/<a class="clear" href="\/recipes">clear<\/a>/);
      expect(page).toContain(`recipes ─ 4 of ${await countPublished(split, undefined)}`);
      expect(page).toContain(`<h2>Index fixture ${listed(page)[0]}</h2>`);
    }, oneMoment);
  });

  it("draws the gallery and the table, and page 2 repeats no featured recipe", async () => {
    expect(await (await at(`${site}/recipes?view=gallery`)).text()).toContain('class="grid"');
    expect(await (await at(`${site}/recipes?view=table`)).text()).toContain("<table");
    // A cook finished between the two reads can change the most cooked, which sends the old one to page 2.
    await vi.waitFor(async () => {
      const top = featured(await listPublished(split, undefined, indexCap)).map(({ row: { id } }) => id);
      const second = await at(`${site}/recipes?page=2&try=${crypto.randomUUID()}`);
      expect(second.status).toBe(200);
      const ids = listed(await second.text());
      for (const id of top) expect(ids).not.toContain(id);
    }, oneMoment);
  });

  it("answers a filter that does not parse with the parser's message", async () => {
    const res = await at(`${site}/recipes?filter=${encodeURIComponent("total_minutes:[* TO 45")}`);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("missing `]`");
  });

  it("sends /recipes/ to /recipes with a 308", async () => {
    const res = await at(`${site}/recipes/`);
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("/recipes");
  });
});

describe("the worker pages' header", () => {
  it("links recipes on the 404 page and on a recipe's page", async () => {
    const missing = await at(`${site}/no-such-page-here`);
    expect(missing.status).toBe(404);
    const recipe = await at(`${site}/recipes/carbonara`);
    expect(recipe.status).toBe(200);
    for (const page of [await missing.text(), await recipe.text()]) expect(page).toMatch(/<header[\s\S]*<a href="\/recipes">\[0\] recipes<\/a>[\s\S]*<\/header>/);
  });
});
