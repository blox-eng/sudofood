import { env } from "cloudflare:workers";
import { base64url, exportJWK, exportSPKI, generateKeyPair, importJWK, SignJWT, type JWK } from "jose";
import { describe, expect, inject, it } from "vitest";
import worker from "../src/index.ts";

const fixture = inject("auth");
const { access } = fixture;
const origin = "http://localhost:8787";

const ownerOnly = "Only sudo.food&#39;s owner can open this page.";
const ownerPage = "Nothing waits for you here.";

const call = (path: string, init: RequestInit = {}, overrides: Partial<Env> = {}) =>
  worker.fetch(new Request(`${origin}${path}`, init), { ...env, ...overrides });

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

describe("/admin refuses everyone but the owner, with no rule at the edge", () => {
  async function refused(res: Response) {
    expect(res.status).toBe(403);
    const page = await res.text();
    expect(page).toContain(ownerOnly);
    expect(page).not.toContain(ownerPage);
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

  it("lets the owner in", async () => {
    const res = await call("/admin", { headers: await asOwner() });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(ownerPage);
  });
});
