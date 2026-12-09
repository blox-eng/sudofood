import { env } from "cloudflare:workers";
import { base64url, decodeJwt, exportJWK, exportSPKI, generateKeyPair, importJWK, SignJWT, type JWK } from "jose";
import { afterAll, describe, expect, inject, it, vi } from "vitest";
import worker from "../src/index.ts";

const fixture = inject("auth");
const { access } = fixture;
const origin = "http://localhost:8787";

const words = {
  ownerOnly: "Only sudo.food&#39;s owner can open this page.",
  formExpired: "This form has expired. Go back, reload the page and try again.",
  person: "Confirm you&#39;re a person, then send again.",
  thanks: "Thanks. The owner will look at this cook log.",
  noReason: "Say what&#39;s wrong with this cook log, then send again.",
  longReason: "Keep the reason under 1,000 characters, then send again.",
  photoKept: "The photo could not be removed, so the cook log is kept. Try again in a few minutes.",
};
// Cloudflare's documented test secret that fails every token, and the dummy token its test keys take.
const alwaysFail = "2x0000000000000000000000000000000AA";
const dummyToken = "XXXX.DUMMY.TOKEN.XXXX";

const call = (path: string, init: RequestInit = {}, overrides: Partial<Env> = {}) =>
  worker.fetch(new Request(`${origin}${path}`, init), { ...env, ...overrides });

const rest = (path: string, init: RequestInit = {}) =>
  fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    ...init,
    headers: { apikey: env.SUPABASE_SECRET_KEY, "content-type": "application/json", prefer: "return=representation", ...init.headers },
  });
const storage = (key: string, init: RequestInit = {}) =>
  fetch(`${env.SUPABASE_URL}/storage/v1/object/photos/${key}`, { ...init, headers: { apikey: env.SUPABASE_SECRET_KEY, ...init.headers } });

// Logs written as cook C, whose handle reads like an instruction; every one is removed afterwards.
const created: string[] = [];
const storedKeys: string[] = [];
afterAll(async () => {
  for (const id of created) {
    await (await rest(`/reports?log_id=eq.${id}`, { method: "DELETE" })).body?.cancel();
    await (await rest(`/cook_logs?id=eq.${id}`, { method: "DELETE" })).body?.cancel();
  }
  for (const key of storedKeys) await (await storage(key, { method: "DELETE" })).body?.cancel();
});

async function newLog(notes = ""): Promise<string> {
  const res = await call("/v1/logs", {
    method: "POST",
    headers: { authorization: `Bearer ${fixture.cookC}`, "content-type": "application/json" },
    body: JSON.stringify({ recipe_id: "carbonara", rating: 3, notes }),
  });
  expect(res.status).toBe(201);
  const { id } = (await res.json()) as { id: string };
  created.push(id);
  return id;
}

async function report(id: string, reason: string) {
  const res = await rest("/reports", { method: "POST", body: JSON.stringify({ log_id: id, reason }) });
  expect(res.status).toBe(201);
}

async function row(id: string): Promise<{ hidden: boolean; photo_key: string | null } | undefined> {
  return ((await (await rest(`/cook_logs?id=eq.${id}&select=hidden,photo_key`)).json()) as { hidden: boolean; photo_key: string | null }[])[0];
}

const reportsOf = async (id: string) => (await (await rest(`/reports?log_id=eq.${id}&select=reason`)).json()) as { reason: string }[];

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

function adminPost(path: string, headers: Record<string, string>) {
  return call(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: "" });
}

describe("/admin refuses everyone but the owner, with no rule at the edge", () => {
  async function refused(res: Response) {
    expect(res.status).toBe(403);
    const page = await res.text();
    expect(page).toContain(words.ownerOnly);
    expect(page).not.toContain("Hide");
  }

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

  it("refuses hide, show and delete without the owner's token, and changes nothing", async () => {
    const id = await newLog();
    for (const action of ["hide", "show", "delete"]) {
      await refused(await adminPost(`/admin/logs/${id}/${action}`, { origin }));
      await refused(await adminPost(`/admin/logs/${id}/${action}`, { origin, authorization: `Bearer ${fixture.cookA}` }));
      await refused(await adminPost(`/admin/logs/${id}/${action}`, { origin, cookie: `__Host-sf_access=${fixture.cookAFirstParty}` }));
    }
    expect(await row(id)).toMatchObject({ hidden: false });
  });

  it("refuses the owner's hide, show and delete without sudo.food's Origin, and changes nothing", async () => {
    const id = await newLog();
    for (const action of ["hide", "show", "delete"]) {
      for (const from of [undefined, "https://evil.example", "null"]) {
        const res = await adminPost(`/admin/logs/${id}/${action}`, await asOwner(from === undefined ? {} : { origin: from }));
        expect(res.status).toBe(403);
        expect(await res.text()).toContain(words.formExpired);
      }
    }
    expect(await row(id)).toMatchObject({ hidden: false });
  });
});

describe("the report form", () => {
  // from: the Origin header, or null for none.
  function send(id: string, fields: Record<string, string>, from: string | null = origin, overrides: Partial<Env> = {}) {
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
    if (from !== null) headers.origin = from;
    return call(`/forms/report/${id}`, { method: "POST", headers, body: new URLSearchParams(fields) }, overrides);
  }

  it("is linked from every log page and carries Turnstile", async () => {
    const id = await newLog();
    const page = await (await call(`/cooks/${id}`)).text();
    expect(page).toContain(`href="/forms/report/${id}"`);
    expect(page).toContain(">Report<");

    const form = await call(`/forms/report/${id}`);
    expect(form.status).toBe(200);
    const html = await form.text();
    expect(html).toContain('name="reason"');
    expect(html).toContain('data-action="report"');
    // The Worker checks this widget's tokens itself; the sign-in widget's go only to Supabase.
    expect(html).toContain(`data-sitekey="${env.TURNSTILE_SITE_KEY}"`);
    expect(html).not.toContain(env.TURNSTILE_SIGNIN_SITE_KEY);
    expect(form.headers.get("content-security-policy")).toContain("https://challenges.cloudflare.com");
  });

  it("adds a reports row and thanks the visitor", async () => {
    const id = await newLog();
    const res = await send(id, { reason: "spam <b>link</b>", "cf-turnstile-response": dummyToken });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(words.thanks);
    expect(await reportsOf(id)).toEqual([{ reason: "spam <b>link</b>" }]);
  });

  it("refuses a report without Turnstile, one Turnstile fails, or one from another site, and keeps the reason", async () => {
    const id = await newLog();
    const missing = await send(id, { reason: "rude" });
    expect(missing.status).toBe(400);
    const page = await missing.text();
    expect(page).toContain(words.person);
    expect(page).toContain(">rude</textarea>");

    const failed = await send(id, { reason: "rude", "cf-turnstile-response": dummyToken }, origin, { TURNSTILE_SECRET: alwaysFail });
    expect(failed.status).toBe(400);
    expect(await failed.text()).toContain(words.person);

    for (const from of [null, "https://evil.example"]) {
      const foreign = await send(id, { reason: "rude", "cf-turnstile-response": dummyToken }, from);
      expect(foreign.status).toBe(403);
      expect(await foreign.text()).toContain(words.formExpired);
    }
    expect(await reportsOf(id)).toEqual([]);
  });

  it("asks for a reason of at most 1,000 characters", async () => {
    const id = await newLog();
    const empty = await send(id, { reason: "   ", "cf-turnstile-response": dummyToken });
    expect(empty.status).toBe(400);
    expect(await empty.text()).toContain(words.noReason);
    const long = await send(id, { reason: "x".repeat(1001), "cf-turnstile-response": dummyToken });
    expect(long.status).toBe(400);
    expect(await long.text()).toContain(words.longReason);
    expect(await reportsOf(id)).toEqual([]);
  });

  it("answers the 404 page for an unknown, malformed or hidden log", async () => {
    const hidden = await newLog();
    await (await rest(`/cook_logs?id=eq.${hidden}`, { method: "PATCH", body: JSON.stringify({ hidden: true }) })).body?.cancel();
    for (const id of [crypto.randomUUID(), "not-a-log", hidden]) {
      expect((await call(`/forms/report/${id}`)).status).toBe(404);
      expect((await send(id, { reason: "spam", "cf-turnstile-response": dummyToken })).status).toBe(404);
    }
    expect(await reportsOf(hidden)).toEqual([]);
  });
});

describe("the owner's /admin", () => {
  it("lists logs by report count, then newest, with Hide and Delete buttons, escaping strangers' words", async () => {
    const twice = await newLog("<script>alert(1)</script>");
    const once = await newLog();
    const none = await newLog();
    await report(twice, "spam");
    await report(twice, "<img src=x onerror=alert(1)>");
    await report(once, "rude");

    const res = await call("/admin", { headers: await asOwner() });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const page = await res.text();
    const at = (id: string) => page.indexOf(`/admin/logs/${id}/hide`);
    expect(at(twice)).toBeGreaterThan(-1);
    expect(at(twice)).toBeLessThan(at(once));
    expect(at(once)).toBeLessThan(at(none));
    expect(page).toContain(`action="/admin/logs/${twice}/delete"`);
    expect(page).toContain("2 reports");
    expect(page).toContain(fixture.handleC);
    expect(page).not.toContain("<script>alert(1)</script>");
    expect(page).not.toContain("<img src=x");
    expect(page).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("hides a log from every public list and keeps it for the owner", async () => {
    const id = await newLog();
    await report(id, "spam");
    const res = await adminPost(`/admin/logs/${id}/hide`, await asOwner({ origin }));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/admin");

    expect(await row(id)).toMatchObject({ hidden: true });
    expect((await call(`/cooks/${id}`)).status).toBe(404);
    const latest = (await (await call("/v1/logs?limit=100")).json()) as { items: { id: string }[] };
    expect(latest.items.map((item) => item.id)).not.toContain(id);
    const ofRecipe = (await (await call("/v1/recipes/carbonara/logs?limit=100")).json()) as { items: { id: string }[] };
    expect(ofRecipe.items.map((item) => item.id)).not.toContain(id);

    const admin = await (await call("/admin", { headers: await asOwner() })).text();
    const end = admin.indexOf(`/admin/logs/${id}/delete`);
    expect(end).toBeGreaterThan(-1);
    expect(admin.slice(admin.lastIndexOf("<section>", end), end)).toContain("· hidden");
    expect(admin).not.toContain(`/admin/logs/${id}/hide`);
  });

  it("shows a hidden log again, on its public page, without touching the write ledger", async () => {
    const id = await newLog();
    const ledger = async () =>
      ((await (await fetch(fixture.ledgerUrl, { method: "POST", body: JSON.stringify({ user_id: decodeJwt(fixture.cookC).sub }) })).json()) as { count: number }).count;
    const before = await ledger();

    expect((await adminPost(`/admin/logs/${id}/hide`, await asOwner({ origin }))).status).toBe(303);
    const hidden = await (await call("/admin", { headers: await asOwner() })).text();
    expect(hidden).toContain(`action="/admin/logs/${id}/show"`);
    expect(hidden).toContain("Show again");
    expect((await call(`/cooks/${id}`)).status).toBe(404);

    const res = await adminPost(`/admin/logs/${id}/show`, await asOwner({ origin }));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/admin");
    expect(await row(id)).toMatchObject({ hidden: false });
    expect((await call(`/cooks/${id}`)).status).toBe(200);
    const shown = await (await call("/admin", { headers: await asOwner() })).text();
    expect(shown).toContain(`action="/admin/logs/${id}/hide"`);
    expect(shown).not.toContain(`action="/admin/logs/${id}/show"`);
    expect(await ledger()).toBe(before);
  });

  it("takes a hidden log's cached photo down at once, and serves it again once shown", async () => {
    const id = await newLog();
    const key = `${[...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("")}.jpg`;
    storedKeys.push(key);
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    expect((await storage(key, { method: "POST", headers: { "content-type": "image/jpeg" }, body: jpeg })).ok).toBe(true);
    await (await rest(`/cook_logs?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ photo_key: key }) })).body?.cancel();
    const cached = () => caches.default.match(new Request(`${origin}/photos/${key}`));

    const first = await call(`/photos/${key}`);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("public, max-age=300");
    await first.body?.cancel();
    expect(await cached()).toBeDefined();

    const real = globalThis.fetch;
    const storageReads: string[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === `/storage/v1/object/photos/${key}` && (init?.method ?? "GET") === "GET") storageReads.push(url.pathname);
      return real(input, init);
    });
    expect((await adminPost(`/admin/logs/${id}/hide`, await asOwner({ origin }))).status).toBe(303);
    const hidden = await call(`/photos/${key}`);
    expect(hidden.status).toBe(404);
    await hidden.body?.cancel();
    expect(await cached()).toBeUndefined();
    expect(storageReads).toEqual([]);
    spy.mockRestore();

    expect((await adminPost(`/admin/logs/${id}/show`, await asOwner({ origin }))).status).toBe(303);
    const shown = await call(`/photos/${key}`);
    expect(shown.status).toBe(200);
    expect(new Uint8Array(await shown.arrayBuffer())).toEqual(jpeg);
  });

  it("deletes a log, its reports and its stored photo", async () => {
    const id = await newLog();
    await report(id, "spam");
    const key = `${[...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("")}.jpg`;
    storedKeys.push(key);
    const stored = await storage(key, { method: "POST", headers: { "content-type": "image/jpeg" }, body: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) });
    expect(stored.ok).toBe(true);
    await (await rest(`/cook_logs?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ photo_key: key }) })).body?.cancel();
    const viewed = await call(`/photos/${key}`);
    expect(viewed.status).toBe(200);
    await viewed.body?.cancel();

    const res = await adminPost(`/admin/logs/${id}/delete`, await asOwner({ origin }));
    expect(res.status).toBe(303);
    expect(await row(id)).toBeUndefined();
    expect(await reportsOf(id)).toEqual([]);
    const photo = await storage(key);
    await photo.body?.cancel();
    expect(photo.status).toBeGreaterThanOrEqual(400);
    expect(await caches.default.match(new Request(`${origin}/photos/${key}`))).toBeUndefined();
  });

  it("keeps the log when its photo cannot be removed, so the owner can try again", async () => {
    const id = await newLog();
    const key = `${"ab".repeat(16)}.jpg`;
    await (await rest(`/cook_logs?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ photo_key: key }) })).body?.cancel();
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("/storage/v1/") && (init?.method ?? "GET") === "DELETE") return new Response("down", { status: 500 });
      return real(input, init);
    });
    try {
      const res = await adminPost(`/admin/logs/${id}/delete`, await asOwner({ origin }));
      expect(res.status).toBe(503);
      expect(await res.text()).toContain(words.photoKept);
    } finally {
      spy.mockRestore();
    }
    expect(await row(id)).toMatchObject({ photo_key: key });
  });

  it("answers 404 for a log that is not there", async () => {
    for (const action of ["hide", "show", "delete"]) {
      expect((await adminPost(`/admin/logs/${crypto.randomUUID()}/${action}`, await asOwner({ origin }))).status).toBe(404);
      expect((await adminPost(`/admin/logs/not-a-log/${action}`, await asOwner({ origin }))).status).toBe(404);
    }
  });
});
