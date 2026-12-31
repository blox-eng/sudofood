import { env, exports } from "cloudflare:workers";
import { decodeJwt } from "jose";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { problem } from "./problem.ts";

const fixture = inject("auth");
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function get(path: string, headers: Record<string, string> = {}) {
  const res = await exports.default.fetch(new URL(path, "http://localhost"), { headers });
  return { status: res.status, headers: res.headers, body: (await res.json()) as any };
}

async function ids(filter: string): Promise<string[]> {
  const { status, body } = await get(`http://api.localhost:8787/recipes?filter=${encodeURIComponent(filter)}`);
  expect(status, JSON.stringify(body)).toBe(200);
  // The library's recipes: other test files publish cook-written ones meanwhile, and selfpub- ones they mark as the library's.
  return body.items
    .filter((item: { id: string; written_by_cook: boolean }) => !item.written_by_cook && !item.id.startsWith("selfpub-"))
    .map((item: { id: string }) => item.id);
}

const grams = (body: any) => body.ingredients.map((ingredient: any) => ingredient.grams);

// Cook A's kitchen, written with the service key: no kitchen route exists before Task 11.
async function kitchens(init: RequestInit & { query?: string }) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/kitchens${init.query ?? ""}`, {
    ...init,
    headers: { apikey: fixture.secretKey, "content-type": "application/json", prefer: "resolution=merge-duplicates" },
  });
  expect(res.ok, await res.clone().text()).toBe(true);
}
const cookA = decodeJwt(fixture.cookA).sub!;

async function service(path: string, init: RequestInit) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    ...init,
    headers: { apikey: fixture.secretKey, "content-type": "application/json", prefer: "return=representation" },
  });
  expect(res.ok, await res.clone().text()).toBe(true);
  return res;
}

describe("list_recipes", () => {
  // The library's five: other test files publish recipes of their own meanwhile.
  const library = ["calamari", "carbonara", "doner", "porchetta", "salmon"];
  const inLibrary = `(${library.map((id) => `id:${id}`).join(" OR ")})`;

  it("returns only the recipes of 40 minutes or less with eggs", async () => {
    expect(await ids(`total_minutes:[* TO 40] AND ingredients.tags:egg AND ${inLibrary}`)).toEqual(["carbonara"]);
    expect((await ids(`total_minutes:[* TO 40] AND ${inLibrary}`)).sort()).toEqual(["calamari", "carbonara"]);
    expect(await ids(`ingredients.tags:egg AND ${inLibrary}`)).toEqual(["carbonara"]);
  });

  it("answers a stranger's filter on drafts with an empty list", async () => {
    expect((await get("http://api.localhost:8787/recipes?filter=status:draft")).body).toEqual({ items: [], next: "" });
    expect(await ids("*")).not.toContain("smash-burger");
  });

  it("refuses a fraction on a whole-number field, and a field it does not have", async () => {
    expect(await get("http://api.localhost:8787/recipes?filter=total_minutes:1.5")).toMatchObject({
      status: 400,
      body: { type: "https://sudo.food/problems/invalid-filter", detail: "`total_minutes` takes a whole number, not `1.5`." },
    });
    expect((await get("http://api.localhost:8787/recipes?filter=secret:1")).body.detail).toMatch(/^You can't filter recipes on `secret`\. Fields: id, title, /);
  });

  it("pages by total time with next, and next is empty on the last page", async () => {
    const url = `http://api.localhost:8787/recipes?sort=-total_minutes&limit=3&filter=${encodeURIComponent(inLibrary)}`;
    const first = (await get(url)).body;
    expect(first.items).toHaveLength(3);
    const last = (await get(`${url}&next=${first.next}`)).body;
    expect(last.next).toBe("");
    const items = [...first.items, ...last.items];
    expect(items.map((item: any) => item.id).sort()).toEqual(library);
    const minutes = items.map((item: any) => item.total_minutes);
    expect(minutes).toEqual([...minutes].sort((a, b) => b - a));
  });

  it("gives each recipe what it needs without a kitchen, each capability with its ask", async () => {
    const { body } = await get("http://api.localhost:8787/recipes?filter=id:porchetta");
    // The current version: the library's migrations and its photos each publish one.
    const { version } = (await get("http://api.localhost:8787/recipes/porchetta")).body;
    expect(body.items[0]).toMatchObject({ id: "porchetta", version, total_minutes: expect.any(Number) });
    expect(body.items[0].needs).toContainEqual({ capability: "core-reading", ask: "a meat thermometer" });
    expect(body.items[0]).not.toHaveProperty("fit");
  });

  describe("for a signed-in cook with the test kitchen", () => {
    beforeAll(() =>
      kitchens({ method: "POST", body: JSON.stringify({ user_id: cookA, equipment_ids: ["oven", "cast-iron-pan"] }) }),
    );
    afterAll(() => kitchens({ method: "DELETE", query: `?user_id=eq.${cookA}` }));

    it("puts fit on each item", async () => {
      const { status, body } = await get("http://api.localhost:8787/recipes", bearer(fixture.cookA));
      expect(status).toBe(200);
      const byId = Object.fromEntries(body.items.map((item: any) => [item.id, item]));
      const fryingPan = { from: ["frying-pan"], to: ["cast-iron-pan"] };
      expect(byId.carbonara).toMatchObject({ fit: "swaps", swaps: [{ step: 2, ...fryingPan }, { step: 5, ...fryingPan }] });
      expect(byId.salmon).toMatchObject({ fit: "swaps", swaps: [{ step: 5, from: ["grill"], to: ["cast-iron-pan"] }] });
      expect(byId.porchetta).toMatchObject({ fit: "missing", missing: [{ capability: "core-reading", ask: "a meat thermometer" }] });
      expect(byId.doner).toMatchObject({ fit: "missing", missing: [{ capability: "core-reading", ask: "a meat thermometer" }] });
      expect(byId.calamari).toMatchObject({ fit: "fits" });
      for (const item of body.items) expect(item).not.toHaveProperty("needs");
    });
  });

  it("is public for a minute without a sign-in, and private with one", async () => {
    expect((await get("http://api.localhost:8787/recipes")).headers.get("cache-control")).toBe("public, max-age=60");
    expect((await get("http://api.localhost:8787/recipes", bearer(fixture.cookA))).headers.get("cache-control")).toBe("private, no-store");
    expect((await get("http://api.localhost:8787/recipes/carbonara", bearer(fixture.cookA))).headers.get("cache-control")).toBe("private, no-store");
  });

  it("refuses a sign-in that is not valid", async () => {
    expect((await get("http://api.localhost:8787/recipes", bearer("not-a-token"))).status).toBe(401);
  });
});

describe("stable ids", () => {
  it("list_recipes answers a uuid on every item", async () => {
    const { body } = await get("http://api.localhost:8787/recipes");
    expect(body.items.length).toBeGreaterThan(0);
    for (const item of body.items) expect(item.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("an unknown uuid is 404", async () => {
    const { status, body } = await get(`http://api.localhost:8787/recipes/${crypto.randomUUID()}`);
    expect(status).toBe(404);
    expect(body.detail).toMatch(/^No recipe/);
  });
});

describe("list_recipes by Open Food Facts code", () => {
  const codeMessage = "A code is an Open Food Facts code, such as en:eggs or a barcode of 8 to 14 digits.";

  it("finds the recipes whose lines or swaps are of a kind that holds the code", async () => {
    const { status, body } = await get(`http://api.localhost:8787/recipes?filter=${encodeURIComponent('ingredients.code:"en:pork"')}`);
    expect(status, JSON.stringify(body)).toBe(200);
    // Other test files publish copies of the library's carbonara; the library's own are these two.
    expect(body.items.map((item: { id: string }) => item.id).filter((id: string) => !id.startsWith("selfpub-")).sort()).toEqual(["carbonara", "porchetta"]);
    for (const item of body.items) {
      expect(item).not.toHaveProperty("codes");
      expect(item).not.toHaveProperty("credit");
    }
  });

  it("answers an empty page for a code nothing holds", async () => {
    const { status, body } = await get(`http://api.localhost:8787/recipes?filter=${encodeURIComponent('ingredients.code:"en:durian"')}`);
    expect(status).toBe(200);
    expect(body.items).toEqual([]);
  });

  it("refuses a code that is not an Open Food Facts code, and a code under NOT or inside OR", async () => {
    const malformed = await get(`http://api.localhost:8787/recipes?filter=${encodeURIComponent('ingredients.code:"pork"')}`);
    expect(malformed.status).toBe(400);
    expect(malformed.body.detail).toBe(codeMessage);
    for (const filter of ['NOT ingredients.code:"en:pork"', 'level:easy OR ingredients.code:"en:pork"']) {
      const refused = await get(`http://api.localhost:8787/recipes?filter=${encodeURIComponent(filter)}`);
      expect(refused.status, filter).toBe(400);
      expect(refused.body.detail).toBe('ingredients.code works only as a plain term, such as ingredients.code:"en:pork".');
    }
  });

  it("combines the code with the filter's other conditions", async () => {
    expect(await ids('ingredients.code:"en:pork" AND id:porchetta')).toEqual(["porchetta"]);
    expect(await ids('id:salmon AND ingredients.code:"en:pork"')).toEqual([]);
  });
});

describe("get_recipe", () => {
  it("weighs exactly twice as much for 4 as for 2", async () => {
    const two = await get("http://api.localhost:8787/recipes/carbonara?servings=2");
    const four = await get("http://api.localhost:8787/recipes/carbonara?servings=4");
    expect(four.body).toMatchObject({ id: "carbonara", status: "published", version: two.body.version, servings: 4 });
    expect(grams(four.body)).toEqual(grams(two.body).map((g: number | undefined) => (g === undefined ? undefined : g * 2)));
  });

  it("weighs exactly half as much for 4 as for 8", async () => {
    const eight = await get("http://api.localhost:8787/recipes/porchetta?servings=8");
    const four = await get("http://api.localhost:8787/recipes/porchetta?servings=4");
    expect(grams(four.body)).toEqual(grams(eight.body).map((g: number | undefined) => (g === undefined ? undefined : g / 2)));
  });

  it("cooks for the recipe's own servings when none are asked for", async () => {
    const { body } = await get("http://api.localhost:8787/recipes/porchetta");
    expect(body.servings).toBe(body.base_servings);
  });

  // tests/auth-setup.ts uploads the library's photos with scripts/seed-library-photos.ts, as the deploy does.
  it("shows the library's photos with expand=attachments, each with a download_url", async () => {
    const { status, body } = await get("http://api.localhost:8787/recipes/porchetta?expand=attachments");
    expect(status).toBe(200);
    expect(body.attachments.length).toBeGreaterThan(0);
    expect(body.attachments.map((file: { id: string }) => file.id)).toEqual(body.attachment_ids);
    const [cover] = body.attachments;
    expect(cover).toMatchObject({ status: "uploaded", content_type: "image/jpeg", download_url: expect.any(String) });
    expect(cover.download_url).toBe(`http://api.localhost:8787/attachments/${cover.id}/content`);
    const download = await exports.default.fetch(new Request(cover.download_url));
    expect(download.status).toBe(200);
    expect(new Uint8Array(await download.arrayBuffer()).slice(0, 2)).toEqual(Uint8Array.from([0xff, 0xd8]));
  });

  it("returns a draft to anyone with its id, marked draft", async () => {
    const { status, body } = await get("http://api.localhost:8787/recipes/smash-burger");
    expect(status).toBe(200);
    expect(body).toMatchObject({ id: "smash-burger", status: "draft", version: 1, title: "Smash Burger" });
  });

  it("reads a draft as the draft it is, whatever its body says about itself", async () => {
    const created = await service("/recipes", { method: "POST", body: JSON.stringify({ title: "Impostor" }) });
    const { id } = ((await created.json()) as { id: string }[])[0]!;
    try {
      const carbonara = (await get("http://api.localhost:8787/recipes/carbonara/versions/1")).body.body;
      const lies = { id: "carbonara", status: "published", version: 42, servings: 99 };
      await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: id, version: 1, body: { ...carbonara, ...lies } }) });
      const { status, body } = await get(`http://api.localhost:8787/recipes/${id}?servings=4`);
      expect(status).toBe(200);
      expect(body).toMatchObject({ id, status: "draft", version: 1, servings: 4 });
    } finally {
      await service(`/recipes?id=eq.${id}`, { method: "DELETE" });
    }
  });

  it("answers an unknown recipe with the ids it may mean", async () => {
    expect(await get("http://api.localhost:8787/recipes/porchetto")).toMatchObject({
      status: 404,
      body: problem(404, "not-found", "No recipe 'porchetto'. Did you mean 'porchetta'?"),
    });
    expect((await get("http://api.localhost:8787/recipes/x%22%29%2Cor%3D(status.eq.draft")).body.detail).toBe(
      "No recipe 'x\"),or=(status.eq.draft'. See them all at /recipes.",
    );
  });

  it("refuses servings outside 1 to 100", async () => {
    expect(await get("http://api.localhost:8787/recipes/carbonara?servings=0")).toMatchObject({
      status: 400,
      body: problem(400, "bad-request", "Servings must be between 1 and 100."),
    });
  });
});

describe("recipe versions", () => {
  it("lists the published versions of a recipe", async () => {
    // Version 1 is the take the library replaced; the library's migration and its photos publish the rest.
    const { version } = (await get("http://api.localhost:8787/recipes/carbonara")).body;
    const { body } = await get("http://api.localhost:8787/recipes/carbonara/versions");
    expect(version).toBeGreaterThan(1);
    expect(body).toEqual({
      items: Array.from({ length: version }, (_, at) => ({
        recipe_id: "carbonara",
        version: at + 1,
        status: "published",
        title: expect.any(String),
        created_at: expect.any(String),
        written_by_cook: false,
      })),
      next: "",
    });
  });

  it("returns one version's body", async () => {
    const { status, body } = await get("http://api.localhost:8787/recipes/carbonara/versions/1");
    expect(status).toBe(200);
    expect(body).toMatchObject({ recipe_id: "carbonara", version: 1, status: "published", body: { base_servings: 2, main: expect.any(String) } });
    expect(body.body.steps.length).toBeGreaterThan(0);
  });

  it("answers a version that does not exist with 404", async () => {
    expect(await get("http://api.localhost:8787/recipes/carbonara/versions/9")).toMatchObject({
      status: 404,
      body: problem(404, "not-found", "This recipe has no version 9."),
    });
    expect((await get("http://api.localhost:8787/recipes/porchetto/versions")).status).toBe(404);
  });
});

describe("step photos", () => {
  const photo = crypto.randomUUID();
  const strangerPhoto = crypto.randomUUID();
  // A live recipe of cook A's own, so their change goes live on it and not on the library's carbonara.
  const live = `selfpub-steps-${crypto.randomUUID().slice(0, 8)}`;
  const send = (token: string, body: unknown) =>
    exports.default.fetch(
      new Request(`http://api.localhost:8787/recipes/${live}`, {
        method: "PATCH",
        headers: { ...bearer(token), "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const stepsWith = async (ids: string[]) => {
    const { body } = await get("http://api.localhost:8787/recipes/carbonara/versions/1");
    return body.body.steps.map((step: object, i: number) => (i === 0 ? { ...step, attachment_ids: ids } : step));
  };

  // The test setup removes selfpub- recipes at the end.
  beforeAll(async () => {
    const { body: carbonara } = await get("http://api.localhost:8787/recipes/carbonara/versions/1");
    await service("/recipes", { method: "POST", body: JSON.stringify({ id: live, title: "Step photos", author_id: cookA }) });
    await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: live, version: 1, body: { ...carbonara.body, title: "Step photos", total_minutes: 70 } }) });
    const published = await exports.default.fetch(
      new Request(`http://api.localhost:8787/recipes/${live}/publication`, {
        method: "POST",
        headers: { ...bearer(fixture.cookA), "content-type": "application/json" },
        body: JSON.stringify({ confirm: true }),
      }),
    );
    expect(published.status, await published.clone().text()).toBe(200);
    await service("/attachments", { method: "POST", body: JSON.stringify([{ id: photo, user_id: cookA, status: "uploaded" }]) });
  });
  afterAll(async () => {
    await service(`/attachments?id=in.(${photo},${strangerPhoto})`, { method: "DELETE" });
  });

  it("puts a live recipe's step photos live as its next version", async () => {
    const res = await send(fixture.cookA, { steps: await stepsWith([photo]) });
    const body = (await res.json()) as any;
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({ version: 2, status: "published" });
    expect(body.body.steps[0].attachment_ids).toEqual([photo]);
  });

  it("answers 400 for a step with 11 photos", async () => {
    const res = await send(fixture.cookA, { steps: await stepsWith(Array.from({ length: 11 }, () => crypto.randomUUID())) });
    expect(res.status).toBe(400);
  });

  it("answers 422 for a photo that is not the cook's own", async () => {
    await service("/attachments", { method: "POST", body: JSON.stringify([{ id: strangerPhoto, user_id: decodeJwt(fixture.cookB).sub, status: "uploaded" }]) });
    const res = await send(fixture.cookA, { steps: await stepsWith([strangerPhoto]) });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ detail: "Step 1 names a photo that is not yours, or not yet confirmed." });
  });
});

describe("list_recipes cover, author, photos and cooks", () => {
  const run = crypto.randomUUID().slice(0, 8);
  // Two live recipes of cook A's own: one with a photo, one without and cooked three times. Over 40
  // minutes, so no other test's quick-recipe filter finds them.
  const pictured = `selfpub-list-${run}-a`;
  const plain = `selfpub-list-${run}-b`;
  const photo = crypto.randomUUID();
  const ours = `(id:${pictured} OR id:${plain})`;
  const list = async (query: string) => {
    const { status, body } = await get(`http://api.localhost:8787/recipes?${query}`);
    expect(status, JSON.stringify(body)).toBe(200);
    return body.items as any[];
  };
  const order = async (sort: string) => (await list(`filter=${encodeURIComponent(ours)}&sort=${sort}`)).map((item) => item.id);

  // The test setup removes selfpub- recipes at the end.
  beforeAll(async () => {
    const { body: carbonara } = await get("http://api.localhost:8787/recipes/carbonara/versions/1");
    for (const id of [pictured, plain]) {
      await service("/recipes", { method: "POST", body: JSON.stringify({ id, title: id, author_id: cookA }) });
      await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: id, version: 1, body: { ...carbonara.body, title: id, total_minutes: 70 } }) });
      const published = await exports.default.fetch(
        new Request(`http://api.localhost:8787/recipes/${id}/publication`, {
          method: "POST",
          headers: { ...bearer(fixture.cookA), "content-type": "application/json" },
          body: JSON.stringify({ confirm: true }),
        }),
      );
      expect(published.status, await published.clone().text()).toBe(200);
    }
    await service("/attachments", { method: "POST", body: JSON.stringify([{ id: photo, user_id: cookA, status: "uploaded" }]) });
    await service(`/recipes?id=eq.${pictured}`, { method: "PATCH", body: JSON.stringify({ attachment_ids: [photo] }) });
    await service(`/recipes?id=eq.${plain}`, { method: "PATCH", body: JSON.stringify({ cooked: 3 }) });
  });
  afterAll(async () => {
    await service(`/attachments?id=eq.${photo}`, { method: "DELETE" });
  });

  it("filters on how many photos a recipe holds", async () => {
    expect((await list(`filter=${encodeURIComponent(`photos:[1 TO *] AND ${ours}`)}`)).map((item) => item.id)).toEqual([pictured]);
  });

  it("sorts by photos and by cooks", async () => {
    expect(await order("-photos")).toEqual([pictured, plain]);
    expect(await order("photos")).toEqual([plain, pictured]);
    expect(await order("-cooked")).toEqual([plain, pictured]);
  });

  it("gives each recipe its cover, its author's handle, its photos and its cooks", async () => {
    const [a, b] = await list(`filter=${encodeURIComponent(ours)}&sort=-photos`);
    expect(a).toMatchObject({
      id: pictured,
      by: fixture.handleA,
      photos: 1,
      cooked: 0,
      cover: { url: `http://api.localhost:8787/attachments/${photo}/content`, alt: pictured },
    });
    expect(Object.keys(a.cover).sort()).toEqual(["alt", "url"]);
    expect(b).toMatchObject({ id: plain, by: fixture.handleA, photos: 0, cooked: 3, cover: null });
    for (const item of [a, b]) expect(item).not.toHaveProperty("author_handle");
    for (const item of [a, b]) expect(item).not.toHaveProperty("attachment_ids");
  });

  it("names no author for a library recipe", async () => {
    const [carbonara] = await list("filter=id:carbonara");
    expect(carbonara).toMatchObject({ id: "carbonara", by: null, cooked: expect.any(Number), photos: expect.any(Number) });
    expect(carbonara.cover === null || Object.keys(carbonara.cover).sort().join() === "alt,url").toBe(true);
  });
});

describe("get_recipe photos", () => {
  const run = crypto.randomUUID().slice(0, 8);
  // A live recipe of cook A's own with a cover and a photo on each of steps 2 and 3, and one with none.
  const pictured = `selfpub-photos-${run}-a`;
  const plain = `selfpub-photos-${run}-b`;
  const [cover, second, third] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const url = (id: string) => `http://api.localhost:8787/attachments/${id}/content`;

  // The test setup removes selfpub- recipes at the end.
  beforeAll(async () => {
    const { body: carbonara } = await get("http://api.localhost:8787/recipes/carbonara/versions/1");
    await service("/attachments", {
      method: "POST",
      body: JSON.stringify([cover, second, third].map((id) => ({ id, user_id: cookA, status: "uploaded", content_type: "image/webp" }))),
    });
    const photos: Record<number, string> = { 1: second, 2: third };
    for (const [id, steps] of [
      [pictured, carbonara.body.steps.map((step: object, i: number) => (photos[i] ? { ...step, attachment_ids: [photos[i]] } : step))],
      [plain, carbonara.body.steps],
    ] as const) {
      await service("/recipes", { method: "POST", body: JSON.stringify({ id, title: id, author_id: cookA }) });
      await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: id, version: 1, body: { ...carbonara.body, title: id, total_minutes: 70, steps } }) });
      const published = await exports.default.fetch(
        new Request(`http://api.localhost:8787/recipes/${id}/publication`, {
          method: "POST",
          headers: { ...bearer(fixture.cookA), "content-type": "application/json" },
          body: JSON.stringify({ confirm: true }),
        }),
      );
      expect(published.status, await published.clone().text()).toBe(200);
    }
    await service(`/recipes?id=eq.${pictured}`, { method: "PATCH", body: JSON.stringify({ attachment_ids: [cover, second, third] }) });
  });
  afterAll(async () => {
    await service(`/attachments?id=in.(${cover},${second},${third})`, { method: "DELETE" });
  });

  it("answers every photo, the cover first, each with its step", async () => {
    const { status, body } = await get(`http://api.localhost:8787/recipes/${pictured}`);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.photos).toEqual([
      { url: url(cover), alt: pictured, step: null },
      { url: url(second), alt: `${pictured}, step 2`, step: 2 },
      { url: url(third), alt: `${pictured}, step 3`, step: 3 },
    ]);
  });

  it("answers no photos for a recipe without any", async () => {
    const { status, body } = await get(`http://api.localhost:8787/recipes/${plain}`);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.photos).toEqual([]);
  });
});

describe("update_recipe photos of a live recipe", () => {
  const run = crypto.randomUUID().slice(0, 8);
  // Cook A's live recipe with two photos of their own and a photo on step 1, and a library recipe
  // cook A sent that the owner published: its words are not the cook's, so neither are its photos.
  const live = `selfpub-own-photos-${run}`;
  const library = `selfpub-own-library-${run}`;
  const [first, second, stepPhoto, unconfirmed, stranger] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const [replacement, another] = [crypto.randomUUID(), crypto.randomUUID()];
  // Photos the recipe holds, as a library's do: no upload of cook A's is needed to hold them.
  const held = Array.from({ length: 47 }, () => crypto.randomUUID());
  let steps: object[] = [];
  const url = (id: string) => `http://api.localhost:8787/attachments/${id}/content`;
  const send = (token: string, recipe: string, body: unknown) =>
    exports.default.fetch(
      new Request(`http://api.localhost:8787/recipes/${recipe}`, {
        method: "PATCH",
        headers: { ...bearer(token), "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  // Signed in, as the author reads it: a read without a sign-in is the edge's for a minute.
  const current = async () => {
    const { status, body } = await get(`http://api.localhost:8787/recipes/${live}`, bearer(fixture.cookA));
    expect(status, JSON.stringify(body)).toBe(200);
    return body;
  };
  const unchanged = async () => expect(await current()).toMatchObject({ version: 1, attachment_ids: [first, second, stepPhoto] });

  // The test setup removes selfpub- recipes at the end.
  beforeAll(async () => {
    const { body: carbonara } = await get("http://api.localhost:8787/recipes/carbonara/versions/1");
    await service("/attachments", {
      method: "POST",
      body: JSON.stringify([
        ...[first, second, stepPhoto, replacement, another].map((id) => ({ id, user_id: cookA, status: "uploaded" })),
        { id: unconfirmed, user_id: cookA, status: "pending" },
        { id: stranger, user_id: decodeJwt(fixture.cookB).sub, status: "uploaded" },
      ]),
    });
    steps = carbonara.body.steps.map((step: object, i: number) => (i === 0 ? { ...step, attachment_ids: [stepPhoto] } : step));
    for (const id of [live, library]) {
      await service("/recipes", { method: "POST", body: JSON.stringify({ id, title: id, author_id: cookA }) });
      await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: id, version: 1, body: { ...carbonara.body, title: id, total_minutes: 70, steps: id === live ? steps : carbonara.body.steps } }) });
      const published = await exports.default.fetch(
        new Request(`http://api.localhost:8787/recipes/${id}/publication`, {
          method: "POST",
          headers: { ...bearer(fixture.cookA), "content-type": "application/json" },
          body: JSON.stringify({ confirm: true }),
        }),
      );
      expect(published.status, await published.clone().text()).toBe(200);
    }
    await service(`/recipes?id=eq.${live}`, { method: "PATCH", body: JSON.stringify({ attachment_ids: [first, second, stepPhoto] }) });
    // As the owner's publishing leaves it: a library recipe, not the cook's words.
    await service(`/recipes?id=eq.${library}`, { method: "PATCH", body: JSON.stringify({ written_by_cook: false }) });
  });
  afterAll(async () => {
    await service(`/attachments?id=in.(${[first, second, stepPhoto, unconfirmed, stranger, replacement, another].join(",")})`, { method: "DELETE" });
  });
  const stepOne = (ids: string[]) => steps.map((step, i) => (i === 0 ? { ...step, attachment_ids: ids } : step));
  const drafts = async () => (await (await service(`/recipe_versions?select=version&recipe_id=eq.${live}&status=eq.draft`, { method: "GET" })).json()) as unknown[];

  it("answers another cook 404, as for any recipe not theirs", async () => {
    const res = await send(fixture.cookB, live, { attachment_ids: [second, first, stepPhoto] });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ detail: "No recipe of yours has that id." });
    await unchanged();
  });

  it("answers 422 for another cook's photo, and writes nothing, with or without a step change", async () => {
    for (const patch of [{ attachment_ids: [first, stranger] }, { total_minutes: 72, attachment_ids: [first, stranger] }]) {
      const res = await send(fixture.cookA, live, patch);
      expect(res.status, JSON.stringify(patch)).toBe(422);
      expect(await res.json()).toMatchObject({ detail: "Attach only files you uploaded." });
      await unchanged();
    }
  });

  it("answers 422 for a photo not yet confirmed, and writes nothing", async () => {
    for (const patch of [{ attachment_ids: [unconfirmed] }, { total_minutes: 72, attachment_ids: [unconfirmed] }]) {
      const res = await send(fixture.cookA, live, patch);
      expect(res.status, JSON.stringify(patch)).toBe(422);
      expect(((await res.json()) as { detail: string }).detail).toMatch(/^A file is attached once its upload is confirmed\./);
      await unchanged();
    }
  });

  it("answers 409 for a library recipe the cook sent", async () => {
    const res = await send(fixture.cookA, library, { attachment_ids: [stepPhoto] });
    expect(res.status).toBe(409);
  });

  it("answers 422 for 51 photos", async () => {
    const res = await send(fixture.cookA, live, { attachment_ids: [first, second, stepPhoto, ...Array.from({ length: 48 }, () => crypto.randomUUID())] });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ detail: "This recipe holds 50 photos." });
    await unchanged();
  });

  it("reorders the photos at once, the first the cover, with no new version", async () => {
    const res = await send(fixture.cookA, live, { attachment_ids: [second, first, stepPhoto] });
    const answer = (await res.json()) as any;
    expect(res.status, JSON.stringify(answer)).toBe(200);
    expect(answer).toMatchObject({ version: 1, status: "published" });
    const recipe = await current();
    expect(recipe).toMatchObject({ version: 1, attachment_ids: [second, first, stepPhoto] });
    expect(recipe.photos[0]).toEqual({ url: url(second), alt: live, step: null });
  });

  it("puts a step change live with the photo list sent, and a photo a step holds stays on its step", async () => {
    const res = await send(fixture.cookA, live, { total_minutes: 75, attachment_ids: [first] });
    const answer = (await res.json()) as any;
    expect(res.status, JSON.stringify(answer)).toBe(200);
    expect(answer).toMatchObject({ version: 2, status: "published" });
    const recipe = await current();
    // The step photo stays in the list, after the photos sent, so a visitor still reads it.
    expect(recipe).toMatchObject({ version: 2, total_minutes: 75, attachment_ids: [first, stepPhoto] });
    expect(recipe.photos).toEqual([
      { url: url(first), alt: live, step: null },
      { url: url(stepPhoto), alt: `${live}, step 1`, step: 1 },
    ]);
  });

  it("a step photo replaced and dropped in one change leaves the recipe", async () => {
    const res = await send(fixture.cookA, live, { steps: stepOne([replacement]), attachment_ids: [first] });
    const answer = (await res.json()) as any;
    expect(res.status, JSON.stringify(answer)).toBe(200);
    expect(answer).toMatchObject({ version: 3, status: "published" });
    const recipe = await current();
    expect(recipe).toMatchObject({ version: 3, attachment_ids: [first, replacement] });
    expect(recipe.photos).toEqual([
      { url: url(first), alt: live, step: null },
      { url: url(replacement), alt: `${live}, step 1`, step: 1 },
    ]);
    expect(await drafts()).toEqual([]);
    expect((await get(`http://api.localhost:8787/attachments/${first}`)).status).toBe(200);
    expect((await get(`http://api.localhost:8787/attachments/${stepPhoto}`)).status).toBe(404);
  });

  it("puts nothing live when the photo list, set with the new step photos, passes 50", async () => {
    const before = [first, replacement, ...held];
    await service(`/recipes?id=eq.${live}`, { method: "PATCH", body: JSON.stringify({ attachment_ids: before }) });
    // 50 photos sent, the step's old one among them, and a new step photo: 51 once the change is live.
    const res = await send(fixture.cookA, live, { steps: stepOne([another]), attachment_ids: [...before, second] });
    expect(res.status, await res.clone().text()).toBe(422);
    expect(await res.json()).toMatchObject({ detail: "This recipe holds 50 photos." });
    expect(await current()).toMatchObject({ version: 3, attachment_ids: before });
  });
});

describe("update_recipe of a live recipe at the account's last draft write of the day", () => {
  const run = crypto.randomUUID().slice(0, 8);
  const live = `selfpub-own-last-${run}`;
  const [cover, added] = [crypto.randomUUID(), crypto.randomUUID()];
  const cookZ = decodeJwt(fixture.cookZ).sub!;

  beforeAll(async () => {
    const { body: carbonara } = await get("http://api.localhost:8787/recipes/carbonara/versions/1");
    await service("/attachments", { method: "POST", body: JSON.stringify([cover, added].map((id) => ({ id, user_id: cookZ, status: "uploaded" }))) });
    await service("/recipes", { method: "POST", body: JSON.stringify({ id: live, title: live, author_id: cookZ, attachment_ids: [cover] }) });
    await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: live, version: 1, body: { ...carbonara.body, title: live, total_minutes: 70 } }) });
    const published = await exports.default.fetch(
      new Request(`http://api.localhost:8787/recipes/${live}/publication`, {
        method: "POST",
        headers: { ...bearer(fixture.cookZ), "content-type": "application/json" },
        body: JSON.stringify({ confirm: true }),
      }),
    );
    expect(published.status, await published.clone().text()).toBe(200);
  });
  afterAll(async () => {
    await service(`/attachments?id=in.(${cover},${added})`, { method: "DELETE" });
  });

  it("puts nothing live when the photo list is refused after the step change", async () => {
    const today = Number(await (await fetch(`${fixture.setupUrl}/ledger/${cookZ}/draft`)).text());
    const left = fixture.limits.limit_draft_per_day! - today;
    expect(left).toBeGreaterThan(1);
    // One write left: the step change takes it, so the photo list is refused.
    expect((await fetch(`${fixture.setupUrl}/ledger/${cookZ}/draft/${left - 1}`, { method: "POST" })).status).toBe(204);
    const res = await exports.default.fetch(
      new Request(`http://api.localhost:8787/recipes/${live}`, {
        method: "PATCH",
        headers: { ...bearer(fixture.cookZ), "content-type": "application/json" },
        body: JSON.stringify({ total_minutes: 80, attachment_ids: [added, cover] }),
      }),
    );
    expect(res.status, await res.clone().text()).toBe(429);
    const { status, body } = await get(`http://api.localhost:8787/recipes/${live}`, bearer(fixture.cookZ));
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({ version: 1, total_minutes: 70, attachment_ids: [cover] });
  });
});
