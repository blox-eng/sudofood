import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { Hono } from "hono";
import { decodeJwt } from "jose";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import worker from "../src/index.ts";
import { notFoundPage } from "../src/web/pages.ts";
import { type RecipePage, readRecipePage, recipeDocument } from "../src/web/recipe.ts";
// After the recipe module: the API's modules import each other in a ring that only loads from the web side first.
import { contentUrl } from "../src/api/attachment.ts";
import { photosOf } from "../src/api/photos.ts";
import { readHosts } from "../src/config.ts";
import { variationFromCook } from "../src/domain/replace.ts";
import type { Cook } from "../src/domain/resolve.ts";
import type { Version } from "../src/domain/version.ts";

const fixture = inject("auth");

async function service(path: string, init: RequestInit) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    ...init,
    headers: { apikey: fixture.secretKey, "content-type": "application/json", prefer: "return=representation" },
  });
  expect(res.ok, await res.clone().text()).toBe(true);
  return res;
}

function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (value && typeof value === "object") return Object.entries(value).flatMap(([key, inner]) => [key, ...keysOf(inner)]);
  return [];
}

// A published recipe with a done cook who has a photo of their own and one at step 3 (nobody else uses this cook).
const cookHandle = "pgtap_cook_handle";
async function withCookPhotos<T>(run: (fixtureCook: { slug: string; cookId: string; photos: [string, string]; label: string }) => Promise<T>): Promise<T> {
  const slug = "cook-photo-fixture";
  const cookId = crypto.randomUUID();
  const photos = [crypto.randomUUID(), crypto.randomUUID()] as [string, string];
  const v1 = ((await (await service("/recipe_versions?recipe_id=eq.carbonara&version=eq.1&select=body", { method: "GET" })).json()) as { body: { steps: { label: string }[] } }[])[0]!.body;
  const user = decodeJwt(fixture.cookO).sub;
  await service("/attachments", { method: "POST", body: JSON.stringify(photos.map((id) => ({ id, user_id: user, status: "uploaded" }))) });
  await service("/recipes", { method: "POST", body: JSON.stringify({ id: slug, title: "Cook photo fixture" }) });
  try {
    await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: slug, version: 1, body: { ...v1, title: "Cook photo fixture" } }) });
    expect((await fetch(`${fixture.setupUrl}/versions/${slug}/1/publish`, { method: "POST" })).status).toBe(204);
    await service("/cooks", {
      method: "POST",
      body: JSON.stringify({ id: cookId, user_id: user, handle: cookHandle, recipe_id: slug, version: 1, servings: 2, body: v1, status: "done", rating: 4, notes: "a private note", attachment_ids: [photos[0]] }),
    });
    await service("/observations", { method: "POST", body: JSON.stringify({ cook_id: cookId, id: "o1", step: 3, note: "an observation note", attachment_ids: [photos[1]] }) });
    return await run({ slug, cookId, photos, label: v1.steps[2]!.label });
  } finally {
    await service(`/cooks?id=eq.${cookId}`, { method: "DELETE" });
    expect((await fetch(`${fixture.setupUrl}/versions/${slug}/1`, { method: "DELETE" })).status).toBe(204);
    await service(`/recipes?id=eq.${slug}`, { method: "DELETE" });
    await service(`/attachments?id=in.(${photos.join(",")})`, { method: "DELETE" });
  }
}

// A published recipe (carbonara's body under another title), optionally a variation of another recipe.
async function publishVariation(slug: string, title: string, basedOn?: string) {
  const v1 = ((await (await service("/recipe_versions?recipe_id=eq.carbonara&version=eq.1&select=body", { method: "GET" })).json()) as { body: object }[])[0]!.body;
  const parent = basedOn && ((await (await service(`/recipes?id=eq.${basedOn}&select=uuid`, { method: "GET" })).json()) as { uuid: string }[])[0]!.uuid;
  await service("/recipes", { method: "POST", body: JSON.stringify({ id: slug, title, ...(parent && { based_on_uuid: parent }) }) });
  await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: slug, version: 1, body: { ...v1, title } }) });
  expect((await fetch(`${fixture.setupUrl}/versions/${slug}/1/publish`, { method: "POST" })).status).toBe(204);
}

// fam-mother > fam-one > fam-two; fam-mother > fam-gone (rejected) > fam-orphan. fam-one has one done cook, rated 4.
async function withFamily<T>(run: () => Promise<T>): Promise<T> {
  const slugs = ["fam-mother", "fam-one", "fam-two", "fam-gone", "fam-orphan"];
  const cookId = crypto.randomUUID();
  try {
    await publishVariation("fam-mother", "Family mother");
    await publishVariation("fam-one", "Family one", "fam-mother");
    await publishVariation("fam-two", "Family two", "fam-one");
    await publishVariation("fam-gone", "Family gone", "fam-mother");
    await publishVariation("fam-orphan", "Family orphan", "fam-gone");
    await service("/recipes?id=eq.fam-gone", { method: "PATCH", body: JSON.stringify({ status: "rejected" }) });
    const v1 = ((await (await service("/recipe_versions?recipe_id=eq.fam-one&version=eq.1&select=body", { method: "GET" })).json()) as { body: object }[])[0]!.body;
    await service("/cooks", {
      method: "POST",
      body: JSON.stringify({ id: cookId, user_id: decodeJwt(fixture.cookO).sub, handle: cookHandle, recipe_id: "fam-one", version: 1, servings: 2, body: v1, status: "done", rating: 4 }),
    });
    return await run();
  } finally {
    await service(`/cooks?id=eq.${cookId}`, { method: "DELETE" });
    for (const slug of [...slugs].reverse()) {
      await fetch(`${fixture.setupUrl}/versions/${slug}/1`, { method: "DELETE" });
      await service(`/recipes?id=eq.${slug}`, { method: "DELETE" });
    }
  }
}

// A published recipe with one account's three done cooks: a 👍 with a hostile comment, a hidden later
// 👎 with a comment of its own, and a cook with no vote.
const hostileComment = "<script>alert(1)</script>";
async function withVotes<T>(run: (fixtureVotes: { slug: string; handle: string; user: string; email: string }) => Promise<T>): Promise<T> {
  const slug = "vote-fixture";
  const user = decodeJwt(fixture.cookO).sub!;
  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  try {
    await publishVariation(slug, "Vote fixture");
    const v1 = ((await (await service(`/recipe_versions?recipe_id=eq.${slug}&version=eq.1&select=body`, { method: "GET" })).json()) as { body: object }[])[0]!.body;
    const cook = (id: string, more: object) =>
      service("/cooks", { method: "POST", body: JSON.stringify({ id, user_id: user, recipe_id: slug, version: 1, servings: 2, body: v1, status: "done", ...more }) });
    const [first] = (await (await cook(ids[0]!, { vote: "up", vote_comment: hostileComment })).json()) as { handle: string }[];
    await cook(ids[1]!, { vote: "down", vote_comment: "a hidden comment" });
    await cook(ids[2]!, {});
    await service(`/cooks?id=eq.${ids[1]}`, { method: "PATCH", body: JSON.stringify({ hidden: true }) });
    const account = (await (await fetch(`${fixture.issuer}/admin/users/${user}`, { headers: { apikey: fixture.secretKey, authorization: `Bearer ${fixture.secretKey}` } })).json()) as { email: string };
    return await run({ slug, handle: first!.handle, user, email: account.email });
  } finally {
    await service(`/cooks?id=in.(${ids.join(",")})`, { method: "DELETE" });
    expect((await fetch(`${fixture.setupUrl}/versions/${slug}/1`, { method: "DELETE" })).status).toBe(204);
    await service(`/recipes?id=eq.${slug}`, { method: "DELETE" });
  }
}

// A cook-written variation of a cook-written mother and of a library variation, published as their author's account:
// the mother has no note, the variation a hostile one. The author's email is read from the auth admin API.
const variationNote = "<script>alert(1)</script>";
async function withCookWritten<T>(run: (fixtureWritten: { mother: string; child: string; library: string; handle: string; user: string; email: string }) => Promise<T>): Promise<T> {
  const slugs = { mother: "cw-mother", child: "cw-child", library: "cw-library" };
  const user = decodeJwt(fixture.cookO).sub!;
  const handle = ((await (await service(`/profiles?user_id=eq.${user}&select=handle`, { method: "GET" })).json()) as { handle: string }[])[0]!.handle;
  const v1 = ((await (await service("/recipe_versions?recipe_id=eq.carbonara&version=eq.1&select=body", { method: "GET" })).json()) as { body: object }[])[0]!.body;
  const publish = async (slug: string, title: string, more: object, body: object) => {
    await service("/recipes", { method: "POST", body: JSON.stringify({ id: slug, title, ...more }) });
    await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: slug, version: 1, body: { ...v1, title, ...body } }) });
    expect((await fetch(`${fixture.setupUrl}/versions/${slug}/1/publish`, { method: "POST" })).status).toBe(204);
  };
  try {
    await publish(slugs.mother, "Cook mother", { author_id: user, written_by_cook: true }, {});
    const parent = ((await (await service(`/recipes?id=eq.${slugs.mother}&select=uuid`, { method: "GET" })).json()) as { uuid: string }[])[0]!.uuid;
    await publish(slugs.child, "Cook child", { author_id: user, written_by_cook: true, based_on_uuid: parent }, { note: variationNote });
    await publish(slugs.library, "Library child", { based_on_uuid: parent }, {});
    const account = (await (await fetch(`${fixture.issuer}/admin/users/${user}`, { headers: { apikey: fixture.secretKey, authorization: `Bearer ${fixture.secretKey}` } })).json()) as { email: string };
    return await run({ ...slugs, handle, user, email: account.email });
  } finally {
    for (const slug of [slugs.library, slugs.child, slugs.mother]) {
      await fetch(`${fixture.setupUrl}/versions/${slug}/1`, { method: "DELETE" });
      await service(`/recipes?id=eq.${slug}`, { method: "DELETE" });
    }
  }
}

describe("readRecipePage", () => {
  it("gives a published recipe as the page shows it", async () => {
    const page = (await readRecipePage(env, "carbonara"))!;

    expect(page).toMatchObject({ slug: "carbonara", title: expect.any(String), level: expect.stringMatching(/^(easy|medium|hard)$/) });
    expect(Number.isInteger(page.totalMinutes) && Number.isInteger(page.servings)).toBe(true);
    expect(page.ingredients.length).toBeGreaterThan(0);
    expect(page.ingredients[0]).toEqual({ name: expect.any(String), grams: expect.any(Number), estimated: expect.any(Boolean) });
    expect(page.steps[0]).toEqual({ label: expect.any(String), text: expect.any(String), images: [] });
    expect(page.rating.count).toBeGreaterThanOrEqual(0);
    expect(page.rating.average === null).toBe(page.rating.count === 0);
    expect(page.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("reads a cook-written recipe's handle and note, and never the author's email, user id or author id", async () => {
    await withCookWritten(async ({ child, mother, library, handle, user, email }) => {
      const page = (await readRecipePage(env, child))!;

      expect(page).toMatchObject({ handle, note: variationNote });
      expect(JSON.stringify(page)).not.toContain(email);
      expect(JSON.stringify(page)).not.toContain(user);
      expect(keysOf(page)).not.toContain("author_id");
      expect(keysOf(page)).not.toContain("email");
      expect(keysOf(page)).not.toContain("user_id");

      const motherPage = (await readRecipePage(env, mother))!;
      expect(motherPage).toMatchObject({ handle });
      expect(motherPage).not.toHaveProperty("note");
      expect(motherPage.variations).toEqual([
        { slug: child, title: "Cook child", handle, rating: { count: 0, average: null } },
        { slug: library, title: "Library child", rating: { count: 0, average: null } },
      ]);
      expect(JSON.stringify(motherPage)).not.toContain(email);
      expect(JSON.stringify(motherPage)).not.toContain(user);
    });
  });

  it("gives a library recipe no handle and no note", async () => {
    const page = (await readRecipePage(env, "carbonara"))!;

    expect(page).not.toHaveProperty("handle");
    expect(page).not.toHaveProperty("note");
  });

  it("gives the moment the current version was published", async () => {
    await publishVariation("published-at-fixture", "Published at fixture");
    try {
      expect((await readRecipePage(env, "published-at-fixture"))!.publishedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    } finally {
      expect((await fetch(`${fixture.setupUrl}/versions/published-at-fixture/1`, { method: "DELETE" })).status).toBe(204);
      await service("/recipes?id=eq.published-at-fixture", { method: "DELETE" });
    }
  });

  it("has no image for a recipe with no photo", async () => {
    expect((await readRecipePage(env, "salmon"))!.image).toBeUndefined();
  });

  it("gives the cover photo's address for a recipe with one", async () => {
    const rows = (await (await service("/recipes?id=eq.calamari&select=attachment_ids", { method: "GET" })).json()) as { attachment_ids: string[] }[];
    const attachment_ids = rows[0]!.attachment_ids;
    expect(attachment_ids.length).toBeGreaterThan(0);

    expect((await readRecipePage(env, "calamari"))!.image).toBe(contentUrl(env, attachment_ids[0]!));
  });

  it("gives no image while photos are not switched on", async () => {
    expect((await readRecipePage({ ...env, SUPABASE_S3_REGION: "GO-LIVE" }, "calamari"))!.image).toBeUndefined();
  });

  it("gives each step's photo addresses from the current version's body, and none while photos are not switched on", async () => {
    const photos = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const v1 = ((await (await service("/recipe_versions?recipe_id=eq.carbonara&version=eq.1&select=body", { method: "GET" })).json()) as { body: { steps: object[] } }[])[0]!.body;
    const steps = v1.steps.map((step, i) => ({ ...step, ...(i === 1 && { attachment_ids: photos.slice(0, 2) }), ...(i === 2 && { attachment_ids: photos.slice(2) }) }));
    await service("/attachments", { method: "POST", body: JSON.stringify(photos.map((id) => ({ id, user_id: null, status: "uploaded" }))) });
    await service("/recipes", { method: "POST", body: JSON.stringify({ id: "step-photo-fixture", title: "Step photo fixture" }) });
    try {
      await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: "step-photo-fixture", version: 1, body: { ...v1, title: "Step photo fixture", steps } }) });
      expect((await fetch(`${fixture.setupUrl}/versions/step-photo-fixture/1/publish`, { method: "POST" })).status).toBe(204);

      const page = (await readRecipePage(env, "step-photo-fixture"))!;
      expect(page.steps.map((step) => step.images)).toEqual(steps.map((_, i) => (i === 1 ? photos.slice(0, 2) : i === 2 ? photos.slice(2) : [])).map((ids) => ids.map((id) => contentUrl(env, id))));
      const off = (await readRecipePage({ ...env, SUPABASE_S3_REGION: "GO-LIVE" }, "step-photo-fixture"))!;
      expect(off.steps.every((step) => step.images.length === 0) && off.image === undefined).toBe(true);
    } finally {
      expect((await fetch(`${fixture.setupUrl}/versions/step-photo-fixture/1`, { method: "DELETE" })).status).toBe(204);
      await service("/recipes?id=eq.step-photo-fixture", { method: "DELETE" });
      await service(`/attachments?id=in.(${photos.join(",")})`, { method: "DELETE" });
    }
  });

  it("reads the done cooks' photos, the newest 12, with the step an observation's photo belongs to, and no cook's words", async () => {
    await withCookPhotos(async ({ slug, photos, label }) => {
      const spy = vi.spyOn(globalThis, "fetch");
      const page = (await readRecipePage(env, slug))!;
      const call = spy.mock.calls.find(([input]) => String(input instanceof Request ? input.url : input).endsWith("/rpc/recipe_cook_photos"))!;

      expect(JSON.parse(String(call[1]!.body))).toEqual({ recipe: slug, max: 12 });
      expect(page.cookPhotos).toEqual([{ image: contentUrl(env, photos[0]) }, { image: contentUrl(env, photos[1]), stepLabel: label }]);
      const off = (await readRecipePage({ ...env, SUPABASE_S3_REGION: "GO-LIVE" }, slug))!;
      expect(off.cookPhotos).toEqual([]);
      expect(JSON.stringify(page)).not.toMatch(new RegExp(`${cookHandle}|private note|observation note`));
    });
  });

  it("reads a mother's variations at any depth, with their rating lines, in a fixed number of calls and none of a rejected recipe", async () => {
    await withFamily(async () => {
      const spy = vi.spyOn(globalThis, "fetch");
      const page = (await readRecipePage(env, "fam-mother"))!;

      expect(databaseCalls(spy)).toBe(6);
      expect(page.variations).toEqual([
        { slug: "fam-one", title: "Family one", rating: { count: 1, average: 4 } },
        { slug: "fam-orphan", title: "Family orphan", basedOn: "removed", rating: { count: 0, average: null } },
        { slug: "fam-two", title: "Family two", basedOn: { slug: "fam-one", title: "Family one" }, rating: { count: 0, average: null } },
      ]);
      expect(page).not.toHaveProperty("basedOn");
      expect(page).not.toHaveProperty("family");
      expect(JSON.stringify(page)).not.toMatch(/fam-gone|Family gone/);
    });
  });

  it("reads what a variation is based on and its mother, and a removed parent as removed with no name", async () => {
    await withFamily(async () => {
      const two = (await readRecipePage(env, "fam-two"))!;
      expect(two).toMatchObject({ basedOn: { slug: "fam-one", title: "Family one" }, family: { slug: "fam-mother", title: "Family mother" }, variations: [] });

      const one = (await readRecipePage(env, "fam-one"))!;
      expect(one.basedOn).toEqual({ slug: "fam-mother", title: "Family mother" });
      expect(one).not.toHaveProperty("family");
      expect(one.variations.map((variation) => variation.slug)).toEqual(["fam-two"]);

      const orphan = (await readRecipePage(env, "fam-orphan"))!;
      expect(orphan).toMatchObject({ basedOn: "removed", family: { slug: "fam-mother", title: "Family mother" } });
      expect(JSON.stringify(orphan)).not.toMatch(/fam-gone|Family gone/);
    });
  });

  it("has no family for a recipe with none", async () => {
    // The doner: other test files publish copies of the carbonara while this one runs.
    const page = (await readRecipePage(env, "doner"))!;

    expect(page.variations).toEqual([]);
    expect(page).not.toHaveProperty("basedOn");
    expect(page).not.toHaveProperty("family");
  });

  it("marks a figure estimated when verify_fields holds its pointer", async () => {
    const salmon = (await readRecipePage(env, "salmon"))!;

    expect(salmon.ingredients.every((ingredient) => ingredient.estimated)).toBe(true);
    expect(salmon.estimatedTotalMinutes).toBe(true);
    expect(salmon.estimatedServings).toBe(true);
  });

  it("answers undefined for a draft, a rejected recipe and an unknown slug", async () => {
    const created = await service("/recipes", { method: "POST", body: JSON.stringify({ title: "Rejected" }) });
    const { id } = ((await created.json()) as { id: string }[])[0]!;
    try {
      await service(`/recipes?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ status: "rejected" }) });
      for (const slug of ["smash-burger", id, "no-such-recipe"]) expect(await readRecipePage(env, slug), slug).toBeUndefined();
    } finally {
      await service(`/recipes?id=eq.${id}`, { method: "DELETE" });
    }
  });

  it("gives the published current version, not a newer draft", async () => {
    const before = (await readRecipePage(env, "salmon"))!;
    const v1 = (await (await service("/recipe_versions?recipe_id=eq.salmon&version=eq.1&select=body", { method: "GET" })).json()) as { body: object }[];
    await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: "salmon", version: 2, body: { ...v1[0]!.body, title: "A draft title" } }) });
    try {
      expect({ ...(await readRecipePage(env, "salmon")), updatedAt: before.updatedAt }).toEqual(before);
      expect(before.title).not.toBe("A draft title");
    } finally {
      await service("/recipe_versions?recipe_id=eq.salmon&version=eq.2", { method: "DELETE" });
    }
  });

  it("carries no cook's notes or observations at any depth, and a handle only beside a vote's comment", async () => {
    for (const slug of ["carbonara", "calamari", "salmon"]) {
      const { votes, ...rest } = (await readRecipePage(env, slug))!;
      const keys = keysOf(rest);
      for (const forbidden of ["notes", "handle", "observations"]) expect(keys, `${slug} ${forbidden}`).not.toContain(forbidden);
      for (const comment of votes.comments) expect(Object.keys(comment).sort()).toEqual(["comment", "handle", "vote"]);
    }
  });

  it("reads each account's latest vote from a done, non-hidden cook, and its comment with the handle, never an email or a user id", async () => {
    await withVotes(async ({ slug, handle, user, email }) => {
      const page = (await readRecipePage(env, slug))!;

      expect(page.votes).toEqual({ up: 1, down: 0, comments: [{ handle, comment: hostileComment, vote: "up" }] });
      const text = JSON.stringify(page);
      expect(text).not.toContain("a hidden comment");
      expect(text).not.toContain(user);
      expect(text).not.toContain(email);
    });
  });
});


const site = "https://sudo.food";
const split = { ...env, PUBLIC_ORIGIN: site, API_URL: "https://api.sudo.food", MCP_URL: "https://mcp.sudo.food" };

const carbonara: RecipePage = {
  slug: "carbonara",
  title: "Tagliatelle Carbonara",
  level: "easy",
  totalMinutes: 35,
  servings: 2,
  ingredients: [
    { name: "Fresh tagliatelle (raw weight)", grams: 200, estimated: false },
    { name: "Black pepper", estimated: false },
  ],
  steps: [
    { label: "Boil the pasta", text: "Boil the pasta in salted water for 4 minutes.", images: [] },
    { label: "Toss it", text: "Toss the pasta with the eggs off the heat.", images: [] },
  ],
  rating: { count: 0, average: null },
  votes: { up: 0, down: 0, comments: [] },
  cookPhotos: [],
  strip: [],
  variations: [],
  updatedAt: "2026-12-14T00:00:00+00:00",
  estimatedTotalMinutes: false,
  estimatedServings: false,
};

async function draw(page: RecipePage) {
  const res = await new Hono<{ Bindings: Env }>().get("/", (c) => recipeDocument(c, page)).request("/", {}, split);
  const markup = await res.text();
  const block = /<script nonce="[^"]+" type="application\/ld\+json">([^]*?)<\/script>/.exec(markup)?.[1] ?? "";
  return { res, markup, block, visible: await visibleText(markup), ld: block ? JSON.parse(block) : undefined };
}

// The text a reader sees: the parser's text outside script and style, entities decoded.
async function visibleText(markup: string): Promise<string> {
  let text = "";
  let hidden = 0;
  const hide = { element: (element: Element) => {
    hidden++;
    element.onEndTag(() => void hidden--);
  } };
  await new HTMLRewriter()
    .on("script", hide)
    .on("style", hide)
    .onDocument({ text: (chunk) => void (hidden === 0 && (text += ` ${chunk.text}`)) })
    .transform(new Response(markup))
    .text();
  return text
    .replace(/&quot;|&#39;|&lt;|&gt;|&amp;/g, (entity) => ({ "&quot;": '"', "&#39;": "'", "&lt;": "<", "&gt;": ">", "&amp;": "&" })[entity]!)
    .replace(/\s+/g, " ");
}

describe("recipeDocument", () => {
  it("escapes a stranger's words in the page and in the JSON-LD", async () => {
    const hostile = { ...carbonara, title: "</script><script>alert(1)</script>", steps: [{ label: "Go", text: "<img src=x onerror=alert(1)>", images: [] }] };
    const { markup, block, ld } = await draw(hostile);

    expect(markup).not.toContain("<script>alert");
    expect(markup).not.toContain("<img src=x");
    expect(block).toContain("\\u003c/script>");
    expect(block).not.toContain("</script>");
    expect(ld.name).toBe(hostile.title);
    expect(ld.recipeInstructions[0].text).toBe("<img src=x onerror=alert(1)>");
  });

  describe("the cook's credit", () => {
    it("shows a hostile note as text, never as markup", async () => {
      const { markup, visible } = await draw({ ...carbonara, handle: "alice_cooks", note: variationNote });

      expect(markup).not.toContain("<script>alert");
      expect(visible).toContain("alice_cooks's note: <script>alert(1)</script>");
    });

    it("shows no by line and no note on a library recipe", async () => {
      const { visible } = await draw(carbonara);

      expect(visible).not.toContain(" by ");
      expect(visible).not.toContain("note:");
    });

    it("never shows the author's email or ids on the live page, and escapes the note", async () => {
      await withCookWritten(async ({ child, mother, library, handle, user, email }) => {
        for (const slug of [child, mother, library]) {
          const markup = await (await at(`${site}/recipes/${slug}`)).text();

          for (const word of [email, user]) expect(markup).not.toContain(word);
          expect(markup).not.toContain("<script>alert");
        }
        const visible = await visibleText(await (await at(`${site}/recipes/${library}`)).text());
        expect(visible).not.toContain(` by ${handle}`);
      });
    });

    it("keeps a note that closes a script out of the JSON-LD and the meta tags, and every script block whole", async () => {
      const note = "</script><script>alert(1)</script>";
      const plain = await draw(carbonara);
      const { markup, block } = await draw({ ...carbonara, handle: "alice_cooks", note });
      const scripts = (plain.markup.match(/<script\b/g) ?? []).length;

      expect(scripts).toBeGreaterThan(0);
      expect(block).not.toContain("alert(1)");
      for (const tag of markup.match(/<meta\b[^>]*>/g) ?? []) expect(tag).not.toContain("alert(1)");
      expect((markup.match(/<script\b/g) ?? []).length).toBe(scripts);
      expect((markup.match(/<\/script>/g) ?? []).length).toBe(scripts);
    });

    it("draws by <handle> beside the based-on line, and the note under it", async () => {
      const { markup, visible } = await draw({ ...carbonara, handle: "alice_cooks", note: "less salt", basedOn: { slug: "one", title: "Carbonara one" } });

      expect(visible).toContain("based on Carbonara one · by alice_cooks");
      expect(visible).toContain("alice_cooks's note: less salt");
      expect(markup.indexOf("by alice_cooks")).toBeLessThan(markup.indexOf("alice_cooks's note"));
    });

    it("draws by <handle> alone with no parent, and no note line when there is no note", async () => {
      const { visible } = await draw({ ...carbonara, handle: "alice_cooks" });

      expect(visible).toContain("by alice_cooks");
      expect(visible).not.toContain("note:");
    });

    it("lists a cook-written variation as <title> by <handle> and a library one by its title alone", async () => {
      const { markup, visible } = await draw({
        ...carbonara,
        variations: [
          { slug: "one", title: "Carbonara one", handle: "alice_cooks", rating: { count: 0, average: null } },
          { slug: "two", title: "Carbonara two", rating: { count: 0, average: null } },
          { slug: "three", title: "Carbonara three", handle: "<b>bob</b>", rating: { count: 0, average: null } },
        ],
      });

      expect(visible).toContain("Carbonara one by alice_cooks");
      expect(visible).toContain("Carbonara two");
      expect(visible).not.toContain("Carbonara two by");
      expect(markup).not.toContain("<b>bob</b>");
    });
  });

  it("states the recipe as schema.org Recipe JSON-LD", async () => {
    const { res, ld } = await draw(carbonara);

    expect(res.status).toBe(200);
    expect(ld).toMatchObject({
      "@context": "https://schema.org",
      "@type": "Recipe",
      name: "Tagliatelle Carbonara",
      recipeYield: "2 servings",
      totalTime: "PT35M",
      recipeIngredient: ["200 g Fresh tagliatelle (raw weight)", "Black pepper"],
      recipeInstructions: [
        { "@type": "HowToStep", name: "Boil the pasta", text: "Boil the pasta in salted water for 4 minutes." },
        { "@type": "HowToStep", name: "Toss it", text: "Toss the pasta with the eggs off the heat." },
      ],
      author: { "@type": "Organization", name: "sudo.food" },
    });
    expect(ld).not.toHaveProperty("datePublished");
    expect(ld.description).toBe("Tagliatelle Carbonara. 2 servings, 35 min, easy.");
  });

  it("gives the JSON-LD the same description as the meta tag", async () => {
    for (const page of [carbonara, { ...carbonara, title: "Long ".repeat(60) }, { ...carbonara, servings: 1, estimatedServings: true }]) {
      const { markup, ld } = await draw(page);
      expect(ld.description).toBe(/<meta name="description" content="([^"]*)">/.exec(markup)?.[1]);
    }
  });

  it("states the publish date in the JSON-LD and on the page only when there is one", async () => {
    const dated = await draw({ ...carbonara, publishedAt: "2026-12-01T09:30:00+00:00" });
    expect(dated.ld.datePublished).toBe("2026-12-01");
    expect(dated.visible).toContain("published 2026-12-01");

    const undated = await draw(carbonara);
    expect(undated.ld).not.toHaveProperty("datePublished");
    expect(undated.visible).not.toContain("published ");
  });

  it("shows on the page everything the JSON-LD states", async () => {
    const { ld, visible } = await draw({ ...carbonara, rating: { count: 2, average: 4.5 } });

    for (const line of [ld.name, ld.recipeYield, "35 min", ...ld.recipeIngredient, ...ld.recipeInstructions.map((step: { text: string }) => step.text), "4.5/5 from 2 done cooks"]) {
      expect(visible, line).toContain(line);
    }
    expect(ld.aggregateRating).toEqual({ "@type": "AggregateRating", ratingValue: 4.5, ratingCount: 2, bestRating: 5, worstRating: 1 });
  });

  it("states no rating when no done cook rated it", async () => {
    const { ld, visible } = await draw(carbonara);

    expect(ld).not.toHaveProperty("aggregateRating");
    expect(visible).not.toContain("done cook");
  });

  describe("the votes", () => {
    const voted = { ...carbonara, rating: { count: 1, average: 5 }, votes: { up: 1, down: 0, comments: [{ handle: "cook-one", comment: "Silky.", vote: "up" as const }] } };

    it("shows the 👍 and 👎 counts under the rating, then each comment with its handle", async () => {
      const { markup, visible } = await draw(voted);

      expect(visible).toContain("👍 1 · 👎 0");
      expect(visible).toContain("👍 cook-one: Silky.");
      expect(markup.indexOf("5/5 from 1 done cook")).toBeLessThan(markup.indexOf("👍 1 · 👎 0"));
    });

    it("keeps a stranger's comment and handle as text", async () => {
      const { markup, visible } = await draw({ ...voted, votes: { up: 0, down: 1, comments: [{ handle: "<b>x</b>", comment: hostileComment, vote: "down" }] } });

      expect(markup).not.toContain("<script>alert");
      expect(markup).not.toContain("<b>x</b>");
      expect(visible).toContain(`👎 <b>x</b>: ${hostileComment}`);
    });

    it("draws no vote line with no votes", async () => {
      const { visible } = await draw(carbonara);

      expect(visible).not.toContain("👍");
      expect(visible).not.toContain("👎");
    });
  });

  it("has no image and no img tag with no photo, and both with one", async () => {
    const bare = await draw(carbonara);
    expect(bare.ld).not.toHaveProperty("image");
    expect(bare.markup).not.toContain("<img");
    expect(bare.markup).not.toContain("og:image");

    const photo = `${split.API_URL}/attachments/6f1c0e6e-0c1c-4d4b-9d3e-0a6d2d1f7a11/content`;
    const shown = await draw({ ...carbonara, image: photo });
    expect(shown.ld.image).toBe(photo);
    expect(shown.markup).toContain(`<img src="${photo}" alt="Tagliatelle Carbonara">`);
    expect(shown.markup).toContain(`<meta property="og:image" content="${photo}">`);
  });

  describe("the family", () => {
    const rated = { count: 2, average: 4.5 };
    const mother = { ...carbonara, variations: [
      { slug: "one", title: "Carbonara one", rating: rated },
      { slug: "two", title: "Carbonara two", basedOn: { slug: "one", title: "Carbonara one" }, rating: { count: 0, average: null } },
      { slug: "three", title: "Carbonara three", basedOn: "removed" as const, rating: { count: 0, average: null } },
    ] };

    it("lists the variations with links and rating lines, and what a deeper one is based on", async () => {
      const { markup, visible } = await draw(mother);
      const panel = /<section><span class="label">\[\d\] variations<\/span>([^]*?)<\/section>/.exec(markup)![1]!;

      expect(panel).toContain('<a href="/recipes/one">Carbonara one</a>');
      expect(panel).toContain('<a href="/recipes/two">Carbonara two</a>');
      expect(visible).toContain("4.5/5 from 2 done cooks");
      expect(visible).toContain("based on Carbonara one");
      expect(visible).toContain("based on a removed recipe");
      expect(panel).not.toContain("/recipes/removed");
      expect(visible.match(/done cook/g)).toHaveLength(1);
    });

    it("draws no panel and no line with no family", async () => {
      const { visible } = await draw(carbonara);

      expect(visible).not.toContain("variations");
      expect(visible).not.toContain("based on");
      expect(visible).not.toContain("family:");
    });

    it("says what a variation is based on, linked, and its mother when that differs", async () => {
      const { markup, visible } = await draw({ ...carbonara, basedOn: { slug: "one", title: "Carbonara one" }, family: { slug: "mother", title: "Carbonara mother" } });

      expect(markup).toContain('based on <a href="/recipes/one">Carbonara one</a>');
      expect(markup).toContain('family: <a href="/recipes/mother">Carbonara mother</a>');
      expect(visible).not.toContain("variations");
    });

    it("says a removed parent is removed, with no name and no link", async () => {
      const { markup, visible } = await draw({ ...carbonara, basedOn: "removed" });

      expect(visible).toContain("based on a removed recipe");
      expect(markup).not.toMatch(/based on <a/);
    });

    it("keeps a stranger's title as text", async () => {
      const hostile = '<img src=x onerror=alert(1)>';
      const { markup } = await draw({ ...mother, basedOn: { slug: "one", title: hostile }, family: { slug: "m", title: hostile }, variations: [{ slug: "one", title: hostile, rating: rated }] });

      expect(markup).not.toContain("<img src=x");
    });
  });

  describe("the cooks' photos", () => {
    const [a, b] = [4, 5].map((n) => `${split.API_URL}/attachments/6f1c0e6e-0c1c-4d4b-9d3e-0a6d2d1f7a0${n}/content`) as [string, string];
    const cooked = { ...carbonara, cookPhotos: [{ image: a, stepLabel: "Toss it" }, { image: b }] };

    it("draws a panel of them, each lazy, with its step label below it when it has one", async () => {
      const { markup, visible } = await draw(cooked);
      const panel = /<section><span class="label">\[\d\] from the cooks<\/span>([^]*?)<\/section>/.exec(markup)![1]!;

      expect(panel).toContain(`<figure><img src="${a}" alt="Tagliatelle Carbonara, Toss it" loading="lazy"><figcaption>Toss it</figcaption></figure>`);
      expect(panel).toContain(`<figure><img src="${b}" alt="Tagliatelle Carbonara" loading="lazy"></figure>`);
      expect(visible).toContain("from the cooks");
    });

    it("draws no panel with none", async () => {
      expect((await draw(carbonara)).markup).not.toContain("from the cooks");
    });

    it("keeps a stranger's step label as text", async () => {
      const { markup } = await draw({ ...cooked, cookPhotos: [{ image: a, stepLabel: "<img src=x onerror=alert(1)>" }] });

      expect(markup).not.toContain("<img src=x");
      expect(markup).toContain("&lt;img src=x onerror=alert(1)&gt;");
    });

    it("leaves them out of the JSON-LD", async () => {
      const { block } = await draw(cooked);

      expect(block).not.toContain(a);
      expect(block).not.toContain(b);
    });
  });

  describe("step photos", () => {
    const [one, two, three] = [1, 2, 3].map((n) => `${split.API_URL}/attachments/6f1c0e6e-0c1c-4d4b-9d3e-0a6d2d1f7a0${n}/content`) as [string, string, string];
    const photographed = { ...carbonara, steps: [carbonara.steps[0]!, { ...carbonara.steps[1]!, images: [two, three] }] };

    it("draws each photo under its step's text, with the recipe and the step as its alt", async () => {
      const { markup } = await draw(photographed);
      const second = /<li><h3>2 Toss it<\/h3>([^]*?)<\/li>/.exec(markup)![1]!;

      expect(second.indexOf("eggs off the heat.")).toBeGreaterThan(-1);
      expect(second.indexOf("<img")).toBeGreaterThan(second.indexOf("eggs off the heat."));
      expect(second).toContain(`<img src="${two}" alt="Tagliatelle Carbonara, Toss it" loading="lazy">`);
      expect(second).toContain(`<img src="${three}" alt="Tagliatelle Carbonara, Toss it" loading="lazy">`);
      expect(/<li><h3>1 Boil the pasta<\/h3>[^]*?<\/li>/.exec(markup)![0]).not.toContain("<img");
    });

    it("keeps a stranger's step label as text in the alt", async () => {
      const { markup } = await draw({ ...photographed, steps: [{ label: '"><script>alert(1)</script>', text: "x", images: [two] }] });

      expect(markup).not.toContain("<script>alert");
      expect(markup).toContain('alt="Tagliatelle Carbonara, &quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"');
    });

    it("lets every image but the cover load on scroll", async () => {
      const { markup } = await draw({ ...photographed, image: one });
      const tags = markup.match(/<img [^>]*>/g)!;

      expect(tags).toHaveLength(3);
      expect(tags.filter((tag) => !tag.includes('loading="lazy"'))).toEqual([`<img src="${one}" alt="Tagliatelle Carbonara">`]);
    });

    it("lists the cover first, then the step photos, in the JSON-LD, and each photographed step's own", async () => {
      const { ld } = await draw({ ...photographed, image: one });

      expect(ld.image).toEqual([one, two, three]);
      expect(ld.recipeInstructions[1].image).toEqual([two, three]);
      expect(ld.recipeInstructions[0]).not.toHaveProperty("image");
    });

    it("states no image and draws no img with no photo", async () => {
      const { ld, markup } = await draw(carbonara);

      expect(ld).not.toHaveProperty("image");
      expect(markup).not.toContain("<img");
    });
  });

  it("draws a step's own minutes and core target under its text and in its HowToStep, ≈ when unchecked", async () => {
    const steps: RecipePage["steps"] = [
      { ...carbonara.steps[0]!, minutes: { value: 4, estimated: false } },
      { label: "Render", text: "Render the pancetta.", images: [], target: { core_c: 63, rest_minutes: 3, estimated: false } },
      { label: "Sear", text: "Sear the chicken.", images: [], minutes: { value: 5, estimated: true }, target: { core_c: 74, rest_minutes: 0, estimated: true } },
    ];
    const { ld, visible } = await draw({ ...carbonara, steps });

    expect(ld.recipeInstructions.map((step: { text: string }) => step.text)).toEqual([
      "Boil the pasta in salted water for 4 minutes. 4 min",
      "Render the pancetta. Core 63 °C, rest 3 min",
      "Sear the chicken. ≈ 5 min · ≈ Core 74 °C",
    ]);
    for (const step of ld.recipeInstructions) expect(visible).toContain(step.text);
    expect(visible).toContain("≈ estimate, not yet checked");
  });

  it("shows an ingredient with no grams by its name alone", async () => {
    const { visible, ld } = await draw(carbonara);

    expect(visible).toContain("Black pepper");
    expect(visible).not.toContain("g Black pepper");
    expect(ld.recipeIngredient).toContain("Black pepper");
  });

  it("marks a figure nobody has checked with ≈ and says so once", async () => {
    const checked = await draw(carbonara);
    expect(checked.visible).not.toContain("≈");

    const estimated = await draw({
      ...carbonara,
      ingredients: [{ name: "Fresh tagliatelle", grams: 200, estimated: true }, { name: "Black pepper", estimated: false }],
      estimatedTotalMinutes: true,
    });
    expect(estimated.visible).toContain("≈ 200 g Fresh tagliatelle");
    expect(estimated.visible).toContain("≈ 35 min");
    expect(estimated.visible).not.toContain("≈ 2 servings");
    expect(estimated.visible).toContain("≈ estimate, not yet checked");
    expect(estimated.visible.match(/not yet checked/g)).toHaveLength(1);
  });

  it("describes itself to a search: description, canonical and Open Graph", async () => {
    const { markup } = await draw(carbonara);

    const description = /<meta name="description" content="([^"]*)">/.exec(markup)?.[1];
    expect(description).toBe("Tagliatelle Carbonara. 2 servings, 35 min, easy.");
    expect(markup).toContain(`<link rel="canonical" href="${site}/recipes/carbonara">`);
    expect(markup).toContain('<meta property="og:title" content="Tagliatelle Carbonara">');
    expect(markup).toContain(`<meta property="og:url" content="${site}/recipes/carbonara">`);
    const long = await draw({ ...carbonara, title: "Long ".repeat(60) });
    expect(/<meta name="description" content="([^"]*)">/.exec(long.markup)?.[1]!.length).toBeLessThanOrEqual(160);
  });

  it("lets this page show images from the API and lets the edge keep it for a minute", async () => {
    const { res } = await draw(carbonara);

    expect(res.headers.get("content-security-policy")).toContain(`img-src 'self' ${split.API_URL}`);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
  });

  it("tells the cook how to connect their assistant", async () => {
    const { visible, markup } = await draw(carbonara);

    expect(visible).toContain("https://mcp.sudo.food");
    for (const step of ["Add a remote MCP server.", "Paste the address.", "Sign in with your email when it asks."]) expect(visible).toContain(step);
    expect(markup).toContain('href="/"');
  });
});

describe("renderPage without the recipe page's options", () => {
  it("keeps its old headers and carries no description, canonical or JSON-LD", async () => {
    const res = await new Hono<{ Bindings: Env }>().get("/", (c) => notFoundPage(c)).request("/", {}, split);
    const markup = await res.text();

    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-security-policy")).toContain("img-src 'self';");
    for (const absent of ['name="description"', 'rel="canonical"', "ld+json", "og:"]) expect(markup).not.toContain(absent);
  });
});

const apiHost = "https://api.sudo.food";
const cached = ["carbonara", "calamari", "page-fixture", "cook-photo-fixture", "vote-fixture"];

// Waits for the edge cache's write too, so the next test starts from an empty cache.
async function at(url: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(url, { redirect: "manual", ...init }), split, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const databaseCalls = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.filter(([input]) => String(input instanceof Request ? input.url : input).startsWith(env.SUPABASE_URL)).length;

beforeEach(() => Promise.all(cached.map((slug) => caches.default.delete(`${site}/recipes/${slug}`))));
afterEach(() => vi.restoreAllMocks());

describe("/recipes/<slug> on the site", () => {
  it("answers a published recipe's page, which the browser asks for again each time, with its JSON-LD", async () => {
    const res = await at(`${site}/recipes/carbonara`);
    const markup = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(res.headers.has("x-cache")).toBe(false);
    expect(markup).toContain('type="application/ld+json"');
    expect(markup).toContain("<h1>");
  });

  it("sends a trailing slash on to the page with a 308", async () => {
    const res = await at(`${site}/recipes/carbonara/`);

    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("/recipes/carbonara");
  });

  it("answers the 404 page, never cached, for a slug that is not a slug, a draft or an unknown recipe", async () => {
    for (const path of ["/recipes/Carbonara", "/recipes/..%2fadmin", "/recipes/carbonara.json", "/recipes/smash-burger", "/recipes/no-such-recipe"]) {
      const res = await at(`${site}${path}`);

      expect(res.status, path).toBe(404);
      expect(res.headers.get("cache-control"), path).toBe("no-store");
      expect(await res.text(), path).toContain("404: dinner not found");
    }
  });

  it("still answers the REST recipe on the API host", async () => {
    const res = await at(`${apiHost}/recipes/carbonara`);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: "carbonara", status: "published" });
  });

  it("answers the second request from the edge cache with no database call", async () => {
    const first = await at(`${site}/recipes/carbonara`);
    const body = await first.text();
    const spy = vi.spyOn(globalThis, "fetch");

    const second = await at(`${site}/recipes/carbonara`);

    expect(second.status).toBe(200);
    expect(second.headers.get("x-cache")).toBe("hit");
    expect(second.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(second.headers.get("content-security-policy")).toBe(first.headers.get("content-security-policy"));
    expect(await second.text()).toBe(body);
    expect(databaseCalls(spy)).toBe(0);
  });

  it("shows a done cook's photos and no word of theirs, and drops them within the cache's time once the cook is hidden", async () => {
    await withCookPhotos(async ({ slug, cookId, photos, label }) => {
      const shown = await (await at(`${site}/recipes/${slug}`)).text();

      expect(shown).toContain(`src="${apiHost}/attachments/${photos[0]}/content"`);
      expect(shown).toContain(`<figure><img src="${apiHost}/attachments/${photos[1]}/content" alt="Cook photo fixture, ${label}" loading="lazy"><figcaption>${label}</figcaption></figure>`);
      for (const word of [cookHandle, "private note", "observation note"]) expect(shown).not.toContain(word);

      await service(`/cooks?id=eq.${cookId}`, { method: "PATCH", body: JSON.stringify({ hidden: true }) });
      await caches.default.delete(`${site}/recipes/${slug}`);
      const gone = await (await at(`${site}/recipes/${slug}`)).text();

      expect(gone).not.toContain(photos[0]);
      expect(gone).not.toContain(photos[1]);
      expect(gone).not.toContain("from the cooks");
    });
  });

  it("shows the votes and the comment with its handle, as text, and no hidden cook's comment", async () => {
    await withVotes(async ({ slug, handle, user, email }) => {
      const markup = await (await at(`${site}/recipes/${slug}`)).text();
      const visible = await visibleText(markup);

      expect(visible).toContain("👍 1 · 👎 0");
      expect(visible).toContain(`👍 ${handle}: ${hostileComment}`);
      expect(markup).not.toContain("<script>alert");
      for (const word of ["a hidden comment", user, email]) expect(markup).not.toContain(word);
    });
  });

  it("answers a HEAD after a GET from the same cache entry, with no body", async () => {
    await at(`${site}/recipes/carbonara`);
    const spy = vi.spyOn(globalThis, "fetch");

    const head = await at(`${site}/recipes/carbonara`, { method: "HEAD" });

    expect(head.status).toBe(200);
    expect(head.headers.get("x-cache")).toBe("hit");
    expect(await head.text()).toBe("");
    expect(databaseCalls(spy)).toBe(0);
  });

  it("answers the down page, not a cached one, when the database cannot be reached", async () => {
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      return url.startsWith(env.SUPABASE_URL) ? Promise.reject(new TypeError("fetch failed")) : real(input, init);
    });
    expect((await at(`${site}/recipes/calamari`)).status).toBe(503);

    vi.restoreAllMocks();
    expect((await at(`${site}/recipes/calamari`)).status).toBe(200);
  });

  it("goes live the moment a recipe is published: its 404 was never kept", async () => {
    const v1 = ((await (await service("/recipe_versions?recipe_id=eq.carbonara&version=eq.1&select=body", { method: "GET" })).json()) as { body: object }[])[0]!.body;
    await service("/recipes", { method: "POST", body: JSON.stringify({ id: "page-fixture", title: "Page fixture" }) });
    try {
      await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: "page-fixture", version: 1, body: { ...v1, title: "Page fixture" } }) });
      expect((await at(`${site}/recipes/page-fixture`)).status).toBe(404);

      expect((await fetch(`${fixture.setupUrl}/versions/page-fixture/1/publish`, { method: "POST" })).status).toBe(204);
      const live = await at(`${site}/recipes/page-fixture`);

      expect(live.status).toBe(200);
      expect(await live.text()).toContain("Page fixture");
    } finally {
      expect((await fetch(`${fixture.setupUrl}/versions/page-fixture/1`, { method: "DELETE" })).status).toBe(204);
      await service("/recipes?id=eq.page-fixture", { method: "DELETE" });
    }
  });
});

describe("a cook's variation on its page", () => {
  // Built as a save builds it: a cook of carbonara with own chicken thigh for the guanciale and 9 minutes
  // recorded at step 4, through variationFromCook, published as the cook's own recipe.
  it("shows a variation's own minutes and core temperature in its steps", async () => {
    const slug = "variation-figures";
    const cookId = crypto.randomUUID();
    // The API as the test stack runs it: a cook's token is checked against the local issuer.
    const api = (path: string, method: string, body?: unknown) =>
      worker.fetch(
        new Request(`http://api.localhost:8787${path}`, { method, headers: { authorization: `Bearer ${fixture.cookO}`, "content-type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }) }),
        env,
        createExecutionContext(),
      );
    // The current version, the one a cook starts from: version 1 is the take the library replaced.
    const current = ((await (await service("/recipes_current?id=eq.carbonara&select=body", { method: "GET" })).json()) as { body: Version }[])[0]!.body;
    try {
      expect((await api(`/cooks/${cookId}`, "PUT", { recipe_id: "carbonara", servings: current.base_servings })).status).toBe(201);
      const swapped = await api(`/cooks/${cookId}/ingredients/guanciale/replacement`, "PUT", { name: "chicken thigh", tags: ["chicken"] });
      expect(swapped.status, await swapped.clone().text()).toBe(200);
      const cook = ((await (await service(`/cooks?id=eq.${cookId}&select=body`, { method: "GET" })).json()) as { body: Cook }[])[0]!.body;
      const { body } = variationFromCook(current, cook, [{ step: 4, actual: { minutes: 9 }, created_at: "2026-12-16T10:00:00Z" }], {});
      expect(body.steps[3]!.minutes).toBe(9);
      expect(body.steps[2]!.target!.core_c).toBe(74);

      await service("/recipes", { method: "POST", body: JSON.stringify({ id: slug, title: body.title, author_id: decodeJwt(fixture.cookO).sub, written_by_cook: true }) });
      await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: slug, version: 1, body }) });
      expect((await fetch(`${fixture.setupUrl}/versions/${slug}/1/publish`, { method: "POST" })).status).toBe(204);
      await caches.default.delete(`${site}/recipes/${slug}`);

      const markup = await (await at(`${site}/recipes/${slug}`)).text();
      const steps = [...markup.matchAll(/<li><h3>[^]*?<\/li>/g)].map(([item]) => item);
      const ld = JSON.parse(/<script nonce="[^"]+" type="application\/ld\+json">([^]*?)<\/script>/.exec(markup)![1]!);

      expect(steps[3]).toContain("9 min");
      expect(steps[2]).toContain("74 °C");
      expect(ld.recipeInstructions[3].text).toContain("9 min");
      expect(ld.recipeInstructions[2].text).toContain("74 °C");
      expect(ld.recipeIngredient.some((line: string) => line.includes("chicken thigh"))).toBe(true);
      expect(ld.recipeIngredient.some((line: string) => line.toLowerCase().includes("guanciale"))).toBe(false);
      const ingredients = /<span class="label">\[\d\] ingredients<\/span>([^]*?)<\/section>/.exec(markup)![1]!;
      expect(ingredients).toContain("chicken thigh");
    } finally {
      await api(`/cooks/${cookId}`, "DELETE");
      await fetch(`${fixture.setupUrl}/versions/${slug}/1`, { method: "DELETE" });
      await service(`/recipes?id=eq.${slug}`, { method: "DELETE" });
      await caches.default.delete(`${site}/recipes/${slug}`);
    }
  });
});

describe("the photo strip, servings and checkpoints", () => {
  const current = async (slug: string) =>
    ((await (await service(`/recipes_current?id=eq.${slug}&select=title,attachment_ids,body`, { method: "GET" })).json()) as { title: string; attachment_ids: string[]; body: Version }[])[0]!;

  it("reads carbonara's photos in the photo rule's order, each with the step that first holds it, and each step's checkpoint question", async () => {
    const row = await current("carbonara");
    const want = photosOf(row, row.body.steps.map((step) => step.attachment_ids ?? []), row.title, readHosts(env).api);
    expect(want.length).toBeGreaterThan(1);
    expect(want.some((photo) => photo.step !== null)).toBe(true);

    const page = (await readRecipePage(env, "carbonara"))!;
    expect(page.strip).toEqual(want.map(({ id, step }) => ({ image: contentUrl(env, id), step })));
    expect(page.image).toBe(page.strip[0]!.image);
    expect(page.steps.map((step) => step.question)).toEqual(row.body.steps.map((step) => step.checkpoint?.question));
    expect((await readRecipePage({ ...env, SUPABASE_S3_REGION: "GO-LIVE" }, "carbonara"))!.strip).toEqual([]);
  });

  it("draws carbonara's strip as links, labelled cover or step <n>, each step photo inside its step and each question after its step text", async () => {
    const row = await current("carbonara");
    const page = (await readRecipePage(env, "carbonara"))!;
    const { markup, visible } = await draw(page);

    const strip = /<nav class="strip" aria-label="Photos">([^]*?)<\/nav>/.exec(markup)![1]!;
    const links = [...strip.matchAll(/<a href="([^"]+)"[^>]*><img src="([^"]+)" alt="([^"]*)" loading="lazy"><small>([^<]+)<\/small><\/a>/g)];
    expect(links.map(([, href, src]) => [href, src])).toEqual(page.strip.map(({ image }) => [image, image]));
    expect(links.map(([, , , , label]) => label)).toEqual(page.strip.map(({ step }) => (step === null ? "cover" : `step ${step}`)));
    expect(links.map(([, , , alt]) => alt)).toEqual(page.strip.map(({ step }) => (step === null ? row.title : `${row.title}, ${row.body.steps[step - 1]!.label}`)));
    expect(strip.match(/aria-current="true"/g)).toHaveLength(1);
    expect(markup).toContain(`<div class="shown"><img src="${page.strip[0]!.image}" alt="${row.title}"></div>`);

    const steps = [...markup.matchAll(/<li><h3>[^]*?<\/li>/g)].map(([item]) => item);
    expect(steps).toHaveLength(row.body.steps.length);
    page.steps.forEach((step, i) => {
      const item = steps[i]!;
      for (const src of step.images) expect(item).toContain(`<img src="${src}"`);
      if (step.question === undefined) return expect(item).not.toContain('class="check"');
      const asked = item.indexOf(`<p class="check">checkpoint: ${step.question}</p>`);
      expect(asked).toBeGreaterThan(item.indexOf("</h3>"));
      if (step.images.length > 0) expect(item.indexOf("<img")).toBeGreaterThan(asked);
    });
    expect(page.steps.some((step) => step.question) && page.steps.some((step) => step.images.length > 0)).toBe(true);
    expect(visible).toContain(`checkpoint: ${row.body.steps.find((step) => step.checkpoint)!.checkpoint!.question}`);
  });

  it("draws no strip for a single photo or none", async () => {
    const photo = `${split.API_URL}/attachments/6f1c0e6e-0c1c-4d4b-9d3e-0a6d2d1f7a11/content`;
    expect((await draw(carbonara)).markup).not.toContain('class="strip"');
    expect((await draw({ ...carbonara, image: photo, strip: [{ image: photo, step: null }] })).markup).not.toContain('class="strip"');
  });

  it("draws the servings at the base with − and + for the script, and every gram ready to scale", async () => {
    const { markup, visible } = await draw(carbonara);

    expect(markup).toContain('<span class="servings" data-servings="2" aria-live="polite">2 servings</span>');
    expect(markup).toMatch(/<button type="button" class="serve" data-add="-1" aria-label="Fewer servings" hidden>−<\/button>/);
    expect(markup).toMatch(/<button type="button" class="serve" data-add="1" aria-label="More servings" hidden>\+<\/button>/);
    expect(markup).toContain('<span data-grams="200">200</span> g Fresh tagliatelle (raw weight)');
    expect(visible).toContain("200 g Fresh tagliatelle (raw weight)");
    expect(markup).toContain('<script nonce="');
    expect(markup).toContain('src="/assets/recipe.js"');
  });
});

// Surface: authentication. The page is one edge copy for every reader, so the author's "+ photo" comes from the page's script.
describe("a recipe page whose author can add photos", () => {
  const author = fixture.photoLinkCooks[0]!;

  it("the page is the same bytes for the author and for a stranger", async () => {
    const slug = "selfpub-same-bytes";
    const v1 = ((await (await service("/recipe_versions?recipe_id=eq.carbonara&version=eq.1&select=body", { method: "GET" })).json()) as { body: object }[])[0]!.body;
    await service("/recipes", { method: "POST", body: JSON.stringify({ id: slug, title: "Same bytes", author_id: decodeJwt(author.session).sub, written_by_cook: true }) });
    try {
      await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: slug, version: 1, body: { ...v1, title: "Same bytes" } }) });
      expect((await fetch(`${fixture.setupUrl}/versions/${slug}/1/publish`, { method: "POST" })).status).toBe(204);
      const read = async (headers: HeadersInit) => {
        // Each reader's page is made anew: the edge copy would be the same by itself.
        await caches.default.delete(`${site}/recipes/${slug}`);
        const res = await at(`${site}/recipes/${slug}`, { headers });
        const body = await res.text();
        const nonce = /<style nonce="([^"]+)"/.exec(body)![1]!;
        expect(res.status).toBe(200);
        expect(res.headers.has("x-cache")).toBe(false);
        expect(res.headers.has("set-cookie")).toBe(false);
        return { body: body.replaceAll(nonce, ""), csp: res.headers.get("content-security-policy")!.replaceAll(nonce, "") };
      };
      const mine = await read({ cookie: `__Host-sf_access=${author.session}; __Host-sf_refresh=a-refresh-token` });
      const theirs = await read({});

      expect(mine).toEqual(theirs);
      expect(mine.body).toContain(`<ol class="steps" data-sitekey="${env.TURNSTILE_SITE_KEY}">`);
      for (const absent of ["+ photo", 'type="file"', decodeJwt(author.session).sub!]) expect(mine.body).not.toContain(absent);
      // The script loads Turnstile on the author's first tap; a reader's page never does.
      expect(mine.csp).toMatch(/script-src 'nonce-' https:\/\/challenges\.cloudflare\.com;.*frame-src https:\/\/challenges\.cloudflare\.com;/);
      expect(mine.body).not.toContain("challenges.cloudflare.com");
    } finally {
      await fetch(`${fixture.setupUrl}/versions/${slug}/1`, { method: "DELETE" });
      await service(`/recipes?id=eq.${slug}`, { method: "DELETE" });
      await caches.default.delete(`${site}/recipes/${slug}`);
    }
  });
});
