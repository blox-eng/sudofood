import { env } from "cloudflare:workers";
import { base64url, exportJWK, exportSPKI, generateKeyPair, importJWK, SignJWT, type JWK } from "jose";
import { afterAll, describe, expect, inject, it } from "vitest";
import worker from "../src/index.ts";

const fixture = inject("auth");
const { access } = fixture;
const origin = "http://localhost:8787";

const ownerOnly = "Only sudo.food&#39;s owner can open this page.";
const ownerPage = "Drafts wait here until you publish or reject them.";

const call = (path: string, init: RequestInit = {}, overrides: Partial<Env> = {}) =>
  worker.fetch(new Request(new URL(path, origin), init), { ...env, ...overrides });

// --- Cloudflare Access tokens, as the team would sign them, and every way to forge one ---

type Claims = Record<string, unknown>;

function ownerClaims(overrides: Claims = {}): Claims {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: access.teamDomain,
    aud: [access.aud],
    sub: "owner-subject",
    email: access.ownerEmail,
    type: "app",
    iat: now,
    nbf: now,
    exp: now + 600,
    ...overrides,
  };
}

async function accessJwt(overrides: Claims = {}, key: JWK = access.key): Promise<string> {
  return new SignJWT(ownerClaims(overrides)).setProtectedHeader({ alg: "RS256", kid: access.key.kid }).sign(await importJWK(key, "RS256"));
}

const unsigned = (header: Claims, claims: Claims) =>
  `${base64url.encode(JSON.stringify(header))}.${base64url.encode(JSON.stringify(claims))}.`;

const asOwner = async (headers: Record<string, string> = {}) => ({ "cf-access-jwt-assertion": await accessJwt(), ...headers });

async function refused(res: Response) {
  expect(res.status).toBe(403);
  const page = await res.text();
  expect(page).toContain(ownerOnly);
  expect(page).not.toContain(ownerPage);
}

describe("/admin refuses everyone but the owner, with no rule at the edge", () => {

  it("refuses a request with no Cf-Access-Jwt-Assertion", async () => {
    await refused(await call("/admin"));
  });

  it("refuses a token signed by a key that is not the team's", async () => {
    const { privateKey } = await generateKeyPair("RS256", { extractable: true });
    const forged = await accessJwt({}, { ...(await exportJWK(privateKey)), kid: access.key.kid });
    await refused(await call("/admin", { headers: { "cf-access-jwt-assertion": forged } }));
  });

  it("refuses a token for another Access application", async () => {
    await refused(await call("/admin", { headers: { "cf-access-jwt-assertion": await accessJwt({ aud: ["another-application"] }) } }));
  });

  it("refuses a token from another team", async () => {
    const other = await accessJwt({ iss: "https://another-team.cloudflareaccess.com" });
    await refused(await call("/admin", { headers: { "cf-access-jwt-assertion": other } }));
  });

  it("refuses an expired token", async () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    const expired = await accessJwt({ iat: past - 600, nbf: past - 600, exp: past });
    await refused(await call("/admin", { headers: { "cf-access-jwt-assertion": expired } }));
  });

  it("refuses an unsigned token (alg none)", async () => {
    const none = unsigned({ alg: "none", kid: access.key.kid, typ: "JWT" }, ownerClaims());
    await refused(await call("/admin", { headers: { "cf-access-jwt-assertion": none } }));
  });

  it("refuses an HS256 token signed with the team's public key", async () => {
    const { d, p, q, dp, dq, qi, ...publicJwk } = access.key;
    const pem = await exportSPKI((await importJWK({ ...publicJwk, key_ops: undefined }, "RS256", { extractable: true })) as CryptoKey);
    const confused = await new SignJWT(ownerClaims())
      .setProtectedHeader({ alg: "HS256", kid: access.key.kid })
      .sign(new TextEncoder().encode(pem));
    await refused(await call("/admin", { headers: { "cf-access-jwt-assertion": confused } }));
  });

  it("refuses a valid team token for someone who is not the owner", async () => {
    const stranger = await accessJwt({ email: "someone-else@example.test" });
    await refused(await call("/admin", { headers: { "cf-access-jwt-assertion": stranger } }));
    const service = await accessJwt({ email: undefined, common_name: "a-service-token" });
    await refused(await call("/admin", { headers: { "cf-access-jwt-assertion": service } }));
  });

  it("refuses an email that only matches the owner's after Unicode lowercasing (KELVIN SIGN)", async () => {
    const kelvin = await accessJwt({ email: "\u212Aate@example.test" });
    await refused(await call("/admin", { headers: { "cf-access-jwt-assertion": kelvin } }, { OWNER_EMAIL: "kate@example.test" }));
    const kate = await accessJwt({ email: "Kate@example.test" });
    expect((await call("/admin", { headers: { "cf-access-jwt-assertion": kate } }, { OWNER_EMAIL: "kate@example.test" })).status).toBe(200);
  });

  it("refuses the owner's token when a live sudo.food is set to an http team address", async () => {
    await refused(await call("/admin", { headers: await asOwner() }, { PUBLIC_ORIGIN: "https://sudo.food" }));
  });

  it("refuses a cook's own bearer token, cookie session, or Supabase token in Access's header", async () => {
    await refused(await call("/admin", { headers: { authorization: `Bearer ${fixture.cookA}` } }));
    await refused(await call("/admin", { headers: { cookie: `__Host-sf_access=${fixture.cookAFirstParty}` } }));
    await refused(await call("/admin", { headers: { "cf-access-jwt-assertion": fixture.cookA } }));
  });

  it("refuses the owner's token while Access is not configured", async () => {
    const headers = await asOwner();
    await refused(await call("/admin", { headers }, { ACCESS_AUD: "" }));
    await refused(await call("/admin", { headers }, { ACCESS_TEAM_DOMAIN: "" }));
    await refused(await call("/admin", { headers }, { OWNER_EMAIL: "" }));
  });

  it("lets the owner in", async () => {
    const res = await call("/admin", { headers: await asOwner() });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(ownerPage);
  });
});

// --- what the owner does on /admin: publish and reject drafts, hide and delete reported cooks ---

const author = fixture.cookL;
const authorId = JSON.parse(atob(author.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).sub as string;
const service = { apikey: fixture.secretKey, "content-type": "application/json" };
const rest = (path: string, init: RequestInit = {}) => fetch(`${env.SUPABASE_URL}/rest/v1${path}`, { ...init, headers: { ...service, ...(init.headers as Record<string, string>) } });
const send = (token: string, method: string, path: string, body: unknown) =>
  call(path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
// Cloudflare's documented test secret that fails every token, and the dummy token its test keys take.
const alwaysFail = "2x0000000000000000000000000000000AA";
const dummyToken = "XXXX.DUMMY.TOKEN.XXXX";

const asOwnerForm = async (fields: Record<string, string>, headers: Record<string, string> = { origin }) =>
  ({ method: "POST", headers: await asOwner(headers), body: new URLSearchParams(fields) }) as RequestInit;

// The fields of the /admin form for one draft or cook, as the owner's browser would send them back.
function formFor(page: string, action: string, id: string): Record<string, string> {
  const forms = page.match(/<form[\s\S]*?<\/form>/g) ?? [];
  const form = forms.find((candidate) => candidate.includes(`action="${action}"`) && candidate.includes(`value="${id}"`));
  if (!form) expect.fail(`No ${action} form for ${id} on /admin.`);
  return Object.fromEntries([...form.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g)].map((match) => [match[1]!, match[2]!]));
}

const adminPage = async () => {
  const res = await call("/admin", { headers: await asOwner() });
  expect(res.status).toBe(200);
  return res.text();
};

let carbonara: Record<string, unknown> | undefined;
async function recipeBody(title: string): Promise<Record<string, unknown>> {
  if (carbonara === undefined) {
    const res = await call("http://api.localhost:8787/recipes/carbonara/versions/1", { headers: { authorization: `Bearer ${author}` } });
    carbonara = ((await res.json()) as { body: Record<string, unknown> }).body;
  }
  return { ...carbonara, title };
}

// A recipe draft of cook R's, written with its own token straight through PostgREST, past the API.
async function straightDraft(change: (body: Record<string, unknown>) => Promise<Record<string, unknown>>): Promise<string> {
  const body = await change(await recipeBody(`Straight ${crypto.randomUUID().slice(0, 8)}`));
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/create_recipe_draft`, {
    method: "POST",
    headers: { apikey: fixture.publishableKey, authorization: `Bearer ${fixture.cookRFirstParty}`, "content-type": "application/json" },
    body: JSON.stringify({ title: body.title, attachment_ids: [], body }),
  });
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return JSON.parse(text) as string;
}

async function doneCook(): Promise<string> {
  const id = crypto.randomUUID();
  expect((await send(author, "PUT", `http://api.localhost:8787/cooks/${id}`, { recipe_id: "carbonara", servings: 2 })).status).toBe(201);
  expect((await send(author, "PATCH", `http://api.localhost:8787/cooks/${id}`, { status: "done", notes: "Silky." })).status).toBe(200);
  return id;
}

function reportForm(cookId: string, fields: Record<string, string>, from = origin) {
  return call(`/report/${cookId}`, { method: "POST", headers: { origin: from }, body: new URLSearchParams(fields) });
}

// The author has 10 draft writes a day (a new recipe takes 2): the refusals share one draft, which the
// owner rejects last.
let shared: Promise<{ recipe_id: string }> | undefined;
const sharedDraft = () =>
  (shared ??= (async () => {
    const res = await send(author, "POST", "http://api.localhost:8787/recipes", await recipeBody(`Shared ${crypto.randomUUID()}`));
    expect(res.status).toBe(201);
    return (await res.json()) as { recipe_id: string };
  })());

// Other files list the published catalog as the starter library, so what a test publishes leaves as
// soon as it is checked: published versions only with their triggers off, through the setup server.
async function unpublishRecipe(slug: string, versions: number[]) {
  for (const version of versions) expect((await fetch(`${fixture.setupUrl}/versions/${slug}/${version}`, { method: "DELETE" })).status).toBe(204);
  expect((await rest(`/recipes?id=eq.${slug}`, { method: "DELETE" })).ok).toBe(true);
}

const reportsOf = async (cookId: string) => (await (await rest(`/reports?select=reason&cook_id=eq.${cookId}`)).json()) as { reason: string }[];

afterAll(async () => {
  await rest(`/cooks?user_id=eq.${authorId}`, { method: "DELETE" });
});

describe("/admin acts only for the owner, from sudo.food itself", () => {
  it("refuses every action without Access, or from another site, and changes nothing", async () => {
    const draft = await sharedDraft();
    const cook = await doneCook();
    const fields = formFor(await adminPage(), "/admin/publish", draft.recipe_id);
    const actions: [string, Record<string, string>][] = [
      ["/admin/publish", { ...fields, slug: `hostile-${crypto.randomUUID().slice(0, 8)}` }],
      ["/admin/reject", { kind: "recipe", id: draft.recipe_id, version: "1" }],
      ["/admin/hide", { cook_id: cook }],
      ["/admin/delete", { cook_id: cook }],
    ];
    for (const [path, form] of actions) {
      await refused(await call(path, { method: "POST", headers: { origin }, body: new URLSearchParams(form) }));
      await refused(await call(path, { method: "POST", headers: { origin, authorization: `Bearer ${fixture.cookA}` }, body: new URLSearchParams(form) }));
      expect((await call(path, await asOwnerForm(form, { origin: "https://evil.example" }))).status, path).toBe(403);
      expect((await call(path, await asOwnerForm(form, {}))).status, path).toBe(403);
    }
    expect(await (await rest(`/recipe_versions?select=status&recipe_id=eq.${draft.recipe_id}`)).json()).toEqual([{ status: "draft" }]);
    expect(await (await rest(`/cooks?select=hidden&id=eq.${cook}`)).json()).toEqual([{ hidden: false }]);
  });

  it("refuses to publish a draft that changed after the owner read it", async () => {
    const draft = await sharedDraft();
    const fields = formFor(await adminPage(), "/admin/publish", draft.recipe_id);
    expect((await send(author, "PATCH", `http://api.localhost:8787/recipes/${draft.recipe_id}`, { total_minutes: 5 })).status).toBe(200);
    const res = await call("/admin/publish", await asOwnerForm({ ...fields, slug: `changed-${crypto.randomUUID().slice(0, 8)}` }));
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("The draft changed after it was reviewed. Review it again.");
    expect(await (await rest(`/recipe_versions?select=status&recipe_id=eq.${draft.recipe_id}`)).json()).toEqual([{ status: "draft" }]);
  });

  it("refuses a report from the web form without a passing Turnstile token, from another site, or of a cook not public", async () => {
    const cook = await doneCook();
    expect((await reportForm(cook, { reason: "Spam." })).status).toBe(400);
    expect((await reportForm(cook, { reason: "Spam.", "cf-turnstile-response": dummyToken })).status).toBe(200);
    const failing = await worker.fetch(
      new Request(`${origin}/report/${cook}`, { method: "POST", headers: { origin }, body: new URLSearchParams({ reason: "Again.", "cf-turnstile-response": dummyToken }) }),
      { ...env, TURNSTILE_SECRET: alwaysFail },
    );
    expect(failing.status).toBe(400);
    expect((await reportForm(cook, { reason: "Elsewhere.", "cf-turnstile-response": dummyToken }, "https://evil.example")).status).toBe(403);
    expect(await reportsOf(cook)).toEqual([{ reason: "Spam." }]);

    const cooking = crypto.randomUUID();
    expect((await send(author, "PUT", `http://api.localhost:8787/cooks/${cooking}`, { recipe_id: "carbonara", servings: 2 })).status).toBe(201);
    expect((await call(`/report/${cooking}`)).status).toBe(404);
    expect((await reportForm(cooking, { reason: "Private.", "cf-turnstile-response": dummyToken })).status).toBe(404);
    expect(await reportsOf(cooking)).toEqual([]);
  });
});

describe("the owner publishes drafts on /admin", () => {
  it("publishes a recipe draft under the owner's slug, and its author's next version after it", async () => {
    const title = `Admin carbonara ${crypto.randomUUID().slice(0, 8)}`;
    const created = await send(author, "POST", "http://api.localhost:8787/recipes", await recipeBody(title));
    expect(created.status).toBe(201);
    const draft = (await created.json()) as { recipe_id: string; version: number; status: string };
    expect(draft).toMatchObject({ version: 1, status: "draft" });

    const edited = await send(author, "PATCH", `http://api.localhost:8787/recipes/${draft.recipe_id}`, { total_minutes: 40 });
    expect(edited.status).toBe(200);
    expect(await edited.json()).toMatchObject({ recipe_id: draft.recipe_id, version: 1, status: "draft", body: { total_minutes: 40 } });

    const page = await adminPage();
    expect(page.indexOf(draft.recipe_id)).toBeLessThan(page.indexOf("reported cooks"));
    expect(page).toContain(title);
    const slug = `admin-${crypto.randomUUID().slice(0, 8)}`;
    const published = await call("/admin/publish", await asOwnerForm({ ...formFor(page, "/admin/publish", draft.recipe_id), slug }));
    expect(published.status).toBe(303);
    try {
      const found = await call(`http://api.localhost:8787/recipes?filter=${encodeURIComponent(`title:"${title}"`)}`, { headers: { authorization: `Bearer ${author}` } });
      expect(((await found.json()) as { items: { id: string }[] }).items.map((item) => item.id)).toEqual([slug]);

      const next = await send(author, "PATCH", `http://api.localhost:8787/recipes/${slug}`, { total_minutes: 45 });
      expect(next.status).toBe(200);
      expect(await next.json()).toMatchObject({ recipe_id: slug, version: 2, status: "draft", body: { total_minutes: 45 } });
      const current = (await (await call(`http://api.localhost:8787/recipes/${slug}`, { headers: { authorization: `Bearer ${author}` } })).json()) as { version: number; total_minutes: number };
      expect(current).toMatchObject({ version: 1, total_minutes: 40 });

      const second = await call("/admin/publish", await asOwnerForm({ ...formFor(await adminPage(), "/admin/publish", slug), slug }));
      expect(second.status).toBe(303);
      const versions = await (await rest(`/recipe_versions?select=version,status,minutes:body->total_minutes&recipe_id=eq.${slug}&order=version`)).json();
      expect(versions).toEqual([
        { version: 1, status: "published", minutes: 40 },
        { version: 2, status: "published", minutes: 45 },
      ]);
    } finally {
      await unpublishRecipe(slug, [2, 1]);
    }
  });

  it("publishes a technique draft, which its author then cannot change (409)", async () => {
    const created = await send(author, "POST", "http://api.localhost:8787/techniques", {
      name: `Admin sear ${crypto.randomUUID().slice(0, 8)}`,
      principle: "A dry, hot surface browns.",
      heats: true,
    });
    expect(created.status).toBe(201);
    const draft = (await created.json()) as { id: string; status: string; heats: boolean };
    expect(draft).toMatchObject({ status: "draft", heats: true });
    const slug = `sear-${crypto.randomUUID().slice(0, 8)}`;
    const res = await call("/admin/publish", await asOwnerForm({ ...formFor(await adminPage(), "/admin/publish", draft.id), slug }));
    try {
      expect(res.status).toBe(303);
      expect(await (await rest(`/techniques?select=status,heats&id=eq.${slug}`)).json()).toEqual([{ status: "published", heats: true }]);

      const late = await send(author, "PATCH", `http://api.localhost:8787/techniques/${slug}`, { name: "Renamed" });
      expect(late.status).toBe(409);
      expect(((await late.json()) as { type: string }).type).toBe("https://sudo.food/problems/published-technique");
    } finally {
      await rest(`/techniques?id=eq.${slug}`, { method: "DELETE" });
    }
  });

  it("refuses a draft written straight to PostgREST that breaks the target rule (422), and it stays a draft", async () => {
    const id = await straightDraft(async (body) => ({
      ...body,
      steps: (body.steps as Record<string, unknown>[]).map((step, n) => {
        if (n !== 4) return step;
        const { target: _, ...rest } = step;
        return rest;
      }),
    }));
    const refused = await call("/admin/publish", await asOwnerForm({ ...formFor(await adminPage(), "/admin/publish", id), slug: `straight-${crypto.randomUUID().slice(0, 8)}` }));
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("Step 5 (sear) heats beef and states no target");
    expect(await (await rest(`/recipe_versions?select=status&recipe_id=eq.${id}`)).json()).toEqual([{ status: "draft" }]);
  });

  it("refuses a draft whose food is tagged \"Chicken\", capitalised, and heated with no target (422)", async () => {
    const id = await straightDraft(async (body) => ({
      ...body,
      ingredients: (body.ingredients as Record<string, unknown>[]).map((ingredient) =>
        ingredient.id === "beef-sirloin" ? { ...ingredient, name: "Thigh", tags: ["Chicken"] } : ingredient,
      ),
      steps: (body.steps as Record<string, unknown>[]).map((step, n) => {
        if (n !== 4) return step;
        const { target: _, ...rest } = step;
        return rest;
      }),
    }));
    const refused = await call("/admin/publish", await asOwnerForm({ ...formFor(await adminPage(), "/admin/publish", id), slug: `straight-${crypto.randomUUID().slice(0, 8)}` }));
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("Step 5 (sear) heats chicken and states no target");
    expect(await (await rest(`/recipe_versions?select=status&recipe_id=eq.${id}`)).json()).toEqual([{ status: "draft" }]);
  });

  it("refuses a recipe draft written straight to PostgREST without the steps' ingredient_ids (422), and it stays a draft", async () => {
    const id = await straightDraft(async (body) => ({
      ...body,
      steps: (body.steps as Record<string, unknown>[]).map(({ ingredient_ids: _, ...step }) => step),
    }));
    const refused = await call("/admin/publish", await asOwnerForm({ ...formFor(await adminPage(), "/admin/publish", id), slug: `straight-${crypto.randomUUID().slice(0, 8)}` }));
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("The draft is not valid");
    expect(await (await rest(`/recipe_versions?select=status&recipe_id=eq.${id}`)).json()).toEqual([{ status: "draft" }]);
  });

  it("refuses a technique draft written straight to PostgREST that the API would refuse (422)", async () => {
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/techniques?select=id`, {
      method: "POST",
      headers: {
        apikey: fixture.publishableKey,
        authorization: `Bearer ${fixture.cookRFirstParty}`,
        "content-type": "application/json",
        prefer: "return=representation",
      },
      body: JSON.stringify({ name: "Loose", principle: "x", grade_hints: { eggs: 42 }, parameters: { heat: "high" } }),
    });
    const text = await res.text();
    expect(res.status, text).toBe(201);
    const id = (JSON.parse(text) as { id: string }[])[0]!.id;
    const refused = await call("/admin/publish", await asOwnerForm({ ...formFor(await adminPage(), "/admin/publish", id), slug: `loose-${crypto.randomUUID().slice(0, 8)}` }));
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("The draft is not valid");
    expect(await (await rest(`/techniques?select=status&id=eq.${id}`)).json()).toEqual([{ status: "draft" }]);
  });

  it("rejects a draft, which leaves /admin and takes no new version", async () => {
    const draft = await sharedDraft();
    const res = await call("/admin/reject", await asOwnerForm(formFor(await adminPage(), "/admin/reject", draft.recipe_id)));
    expect(res.status).toBe(303);
    expect(await (await rest(`/recipes?select=status&id=eq.${draft.recipe_id}`)).json()).toEqual([{ status: "rejected" }]);
    expect(await adminPage()).not.toContain(draft.recipe_id);
    expect((await send(author, "PATCH", `http://api.localhost:8787/recipes/${draft.recipe_id}`, { total_minutes: 9 })).status).toBe(409);
  });
});

describe("a published recipe names only published techniques and equipment", () => {
  // Cook N sends a technique; cook L's recipe uses it by its draft id. Cook N's kitchen (an oven and a
  // cast-iron pan) cooks the carbonara.
  const other = fixture.cookN;
  const otherId = JSON.parse(atob(other.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).sub as string;
  const tslug = `fold-${crypto.randomUUID().slice(0, 8)}`;
  const rslug = `folded-${crypto.randomUUID().slice(0, 8)}`;
  const title = `Folded carbonara ${crypto.randomUUID().slice(0, 8)}`;

  afterAll(async () => {
    await rest(`/cooks?user_id=eq.${otherId}`, { method: "DELETE" });
    const published = (await (await rest(`/recipe_versions?select=status&recipe_id=eq.${rslug}&status=eq.published`)).json()) as unknown[];
    if (published.length > 0) await unpublishRecipe(rslug, [1]);
    await rest(`/techniques?id=eq.${tslug}`, { method: "DELETE" });
  });

  it("refuses the recipe while its technique is a draft (422), and publishes it once the technique is published and the recipe reviewed again", async () => {
    const tech = (await (await send(other, "POST", "http://api.localhost:8787/techniques", { name: "Gentle fold", principle: "Fold slowly.", heats: false })).json()) as { id: string };
    const body = await recipeBody(title);
    const steps = (body.steps as { technique: string }[]).map((step, n) => (n === 0 ? { ...step, technique: tech.id } : step));
    const created = await send(author, "POST", "http://api.localhost:8787/recipes", { ...body, steps });
    expect(created.status).toBe(201);
    const recipe = (await created.json()) as { recipe_id: string };

    const early = await call("/admin/publish", await asOwnerForm({ ...formFor(await adminPage(), "/admin/publish", recipe.recipe_id), slug: rslug }));
    expect(early.status).toBe(422);
    expect(await early.text()).toContain(`The recipe names techniques or equipment that are not published: ${tech.id}. Publish them first.`);

    const reviewed = formFor(await adminPage(), "/admin/publish", recipe.recipe_id);
    expect((await call("/admin/publish", await asOwnerForm({ ...formFor(await adminPage(), "/admin/publish", tech.id), slug: tslug }))).status).toBe(303);
    const [draft] = (await (await rest(`/recipe_versions?select=body&recipe_id=eq.${recipe.recipe_id}`)).json()) as { body: { steps: { technique: string }[] } }[];
    expect(draft!.body.steps[0]!.technique).toBe(tslug);

    const stale = await call("/admin/publish", await asOwnerForm({ ...reviewed, slug: rslug }));
    expect(stale.status).toBe(409);
    const published = await call("/admin/publish", await asOwnerForm({ ...formFor(await adminPage(), "/admin/publish", recipe.recipe_id), slug: rslug }));
    expect(published.status).toBe(303);
  });

  it("makes only that recipe unfit when its technique leaves the catalog: the lists and the carbonara still answer", async () => {
    expect((await rest(`/techniques?id=eq.${tslug}`, { method: "PATCH", body: JSON.stringify({ status: "rejected" }) })).ok).toBe(true);
    expect((await send(other, "PUT", "http://api.localhost:8787/kitchens/me", { equipment_ids: ["oven", "cast-iron-pan"] })).status).toBe(200);

    const anyone = await call("http://api.localhost:8787/recipes?limit=100");
    expect(anyone.status).toBe(200);
    expect(((await anyone.json()) as { items: { id: string }[] }).items.map((item) => item.id)).toContain(rslug);
    const mine = await call("http://api.localhost:8787/recipes?limit=100", { headers: { authorization: `Bearer ${other}` } });
    expect(mine.status).toBe(200);
    const items = ((await mine.json()) as { items: { id: string; fit: string; missing?: unknown[] }[] }).items;
    expect(items.find((item) => item.id === rslug)).toMatchObject({
      fit: "missing",
      missing: [{ technique: tslug, reason: `names a technique sudo.food does not publish: ${tslug}` }],
    });
    expect(items.find((item) => item.id === "carbonara")).toMatchObject({ fit: "fits" });

    expect((await send(other, "PUT", `http://api.localhost:8787/cooks/${crypto.randomUUID()}`, { recipe_id: "carbonara", servings: 2 })).status).toBe(201);
    const refused = await send(other, "PUT", `http://api.localhost:8787/cooks/${crypto.randomUUID()}`, { recipe_id: rslug, servings: 2 });
    expect(refused.status).toBe(422);
    expect(((await refused.json()) as { detail: string }).detail).toContain(`names a technique sudo.food does not publish: ${tslug}.`);
  });
});

describe("the owner reads a draft's words as text", () => {
  it("escapes a draft that closes the page's <pre>, and the page runs only its own scripts", async () => {
    const hostile = "</pre><img src=x onerror=alert(1)>";
    const created = await send(fixture.cookN, "POST", "http://api.localhost:8787/techniques", { name: "Hostile principle", principle: hostile });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    try {
      const res = await call("/admin", { headers: await asOwner() });
      const page = await res.text();
      expect(page).toContain(id);
      expect(page).toContain("&lt;/pre&gt;&lt;img src=x onerror=alert(1)&gt;");
      expect(page).not.toContain("<img");
      const scripts = res.headers.get("content-security-policy")!.split("; ").find((d) => d.startsWith("script-src"));
      expect(scripts).toMatch(/^script-src 'nonce-[A-Za-z0-9+/]+=*'$/);
    } finally {
      await rest(`/techniques?id=eq.${id}`, { method: "DELETE" });
    }
  });
});

describe("reports reach the owner, who hides or deletes the cook", () => {
  it("lists reported cooks after the drafts, hides one at once, deletes another, and keeps the report of a deleted cook", async () => {
    const hidden = await doneCook();
    const deleted = await doneCook();
    expect((await call(`/report/${hidden}`)).status).toBe(200);
    expect((await reportForm(hidden, { reason: "Raw chicken advice.", "cf-turnstile-response": dummyToken })).status).toBe(200);
    const signedIn = await send(fixture.cookB, "POST", `http://api.localhost:8787/cooks/${deleted}/reports`, { reason: "Copied from a book." });
    expect(signedIn.status).toBe(201);
    expect((await send(fixture.cookB, "POST", `http://api.localhost:8787/cooks/${deleted}/reports`, { reason: "Again." })).status).toBe(409);

    // An anonymous read keeps the cook at the edge; the owner's hide takes it out at once.
    expect((await call(`http://api.localhost:8787/cooks/${hidden}`)).status).toBe(200);
    const page = await adminPage();
    expect(page.indexOf("Raw chicken advice.")).toBeGreaterThan(page.indexOf("reported cooks"));
    expect(page).toContain("Copied from a book.");

    expect((await call("/admin/hide", await asOwnerForm(formFor(page, "/admin/hide", hidden)))).status).toBe(303);
    expect(await (await rest(`/cooks?select=hidden&id=eq.${hidden}`)).json()).toEqual([{ hidden: true }]);
    expect((await call(`http://api.localhost:8787/cooks/${hidden}`)).status).toBe(404);

    expect((await call("/admin/delete", await asOwnerForm(formFor(page, "/admin/delete", deleted)))).status).toBe(303);
    expect(await (await rest(`/cooks?select=id&id=eq.${deleted}`)).json()).toEqual([]);
    const after = await adminPage();
    expect(after).toContain("Copied from a book.");
    expect(after).toContain("The cook was deleted.");
  });

  it("says so when the owner hides or deletes a cook id that no cook has", async () => {
    for (const path of ["/admin/hide", "/admin/delete"]) {
      const res = await call(path, await asOwnerForm({ cook_id: crypto.randomUUID() }));
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).toContain("No cook has that id.");
    }
  });

  it("reports through the API: a cook that is not public answers 404", async () => {
    const cooking = crypto.randomUUID();
    expect((await send(author, "PUT", `http://api.localhost:8787/cooks/${cooking}`, { recipe_id: "carbonara", servings: 2 })).status).toBe(201);
    expect((await send(fixture.cookB, "POST", `http://api.localhost:8787/cooks/${cooking}/reports`, { reason: "Hidden?" })).status).toBe(404);
    expect((await send(fixture.cookB, "POST", `http://api.localhost:8787/cooks/${cooking}/reports`, { reason: "" })).status).toBe(400);
  });
});

describe("/admin lists a suggested swap", () => {
  it("shows its sender and line, escaped, with a publish form under the recipe's id", async () => {
    // Filed with the service key, past the draft pool, which this file's drafts spend for cook L.
    const [carbonara] = (await (await rest("/recipes?select=uuid&id=eq.carbonara")).json()) as { uuid: string }[];
    const filed = await rest("/swap_suggestions?select=id", {
      method: "POST",
      headers: { prefer: "return=representation" },
      body: JSON.stringify({ recipe_uuid: carbonara!.uuid, line_id: "pancetta", swap: { id: "peas-and-beans", name: "Peas & beans", tags: ["peas"] }, author_id: authorId, base_version: 1 }),
    });
    expect(filed.ok, await filed.clone().text()).toBe(true);
    const [suggestion] = (await filed.json()) as { id: string }[];

    const page = await adminPage();
    expect(page).toContain(`swap ${suggestion!.id}`);
    expect(page).toContain("Peas &amp; beans");
    expect(page).not.toContain("Peas & beans");
    expect(page).toMatch(/cook-l-[0-9a-f]{4}/);
    expect(formFor(page, "/admin/publish", suggestion!.id)).toMatchObject({ kind: "swap", id: suggestion!.id, slug: "carbonara" });
    const rejected = await call("/admin/reject", await asOwnerForm(formFor(page, "/admin/reject", suggestion!.id)));
    expect(rejected.status).toBe(303);
  });
});
