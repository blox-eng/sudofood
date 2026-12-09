import { env, exports } from "cloudflare:workers";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { errors, importJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { describe, expect, inject, it } from "vitest";
import { api } from "../src/api/app.ts";
import { onError } from "../src/api/errors.ts";
import { addCookAccess, type ApiEnv, TokenRefused, verifyToken } from "../src/auth/verify.ts";
import { readAuthConfig } from "../src/config.ts";
import worker from "../src/index.ts";
import { problem } from "./problem.ts";

const fixture = inject("auth");
const origin = "http://localhost:8787";
const resource = `${origin}/mcp`;
const challenge = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
const invalidChallenge = `${challenge}, error="invalid_token"`;
const unavailable = "Sign-in is unavailable; reading still works.";
const deadJwks = "http://127.0.0.1:9/auth/v1/.well-known/jwks.json";

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

// A token with the right claims, signed with the test key the test JWKS serves; each test breaks one thing.
async function mint(claims: JWTPayload = {}, key?: CryptoKey | Uint8Array): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload = { sub: crypto.randomUUID(), role: "authenticated", session_id: crypto.randomUUID() };
  return new SignJWT({ ...payload, iss: fixture.issuer, aud: resource, iat: now, exp: now + 600, ...claims })
    .setProtectedHeader({ alg: "ES256", kid: fixture.testKey.kid!, typ: "JWT" })
    .sign(key ?? (await importJWK(fixture.testKey, "ES256")));
}

function unsigned(claims: JWTPayload): string {
  const part = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${part({ alg: "none", typ: "JWT" })}.${part(claims)}.`;
}

const get = (path: string, headers: Record<string, string> = {}) => exports.default.fetch(`http://localhost${path}`, { headers });

// The Worker with other settings, as a deploy with a different JWKS address would run.
const withEnv = (overrides: Partial<Env>) => (path: string, headers: Record<string, string> = {}) =>
  worker.fetch(new Request(`http://localhost${path}`, { headers }), { ...env, ...overrides });

async function expectRefused(res: Response, wwwAuthenticate = invalidChallenge) {
  expect(res.status).toBe(401);
  expect(res.headers.get("www-authenticate")).toBe(wwwAuthenticate);
  const body = (await res.json()) as any;
  expect(body.type).toBe("https://sudo.food/problems/sign-in-required");
}

describe("a cook route without a good token", () => {
  it("answers 401 with the challenge that names the resource metadata", async () => {
    const res = await get("/v1/me");

    await expectRefused(res, challenge);
  });

  it("ignores a token in the query string", async () => {
    await expectRefused(await get(`/v1/me?access_token=${fixture.cookA}`), challenge);
  });

  it("refuses a token for another audience", async () => {
    await expectRefused(await get("/v1/me", bearer(await mint({ aud: "https://elsewhere.example/mcp" }))));
  });

  it("refuses a first-party sign-in token (aud authenticated)", async () => {
    await expectRefused(await get("/v1/me", bearer(await mint({ aud: ["authenticated"] }))));
    await expectRefused(await get("/v1/me", bearer(fixture.cookAFirstParty)));
  });

  it("refuses another issuer", async () => {
    await expectRefused(await get("/v1/me", bearer(await mint({ iss: "https://evil.example/auth/v1" }))));
  });

  it("refuses an expired token", async () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    await expectRefused(await get("/v1/me", bearer(await mint({ iat: past - 600, exp: past }))));
  });

  it("refuses a token signed by a key that is not in the JWKS", async () => {
    const { privateKey } = await generateKeyPair("ES256");
    await expectRefused(await get("/v1/me", bearer(await mint({}, privateKey))));
  });

  it("refuses an unsigned token (alg none)", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = unsigned({ sub: crypto.randomUUID(), iss: fixture.issuer, aud: resource, iat: now, exp: now + 600 });
    await expectRefused(await get("/v1/me", bearer(token)));
  });

  it("refuses an HMAC token signed with a guessable secret", async () => {
    const token = await new SignJWT({ sub: crypto.randomUUID() })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(fixture.issuer)
      .setAudience(resource)
      .setExpirationTime("10m")
      .sign(new TextEncoder().encode("a-guessable-shared-secret-of-32-characters-or-more"));
    await expectRefused(await get("/v1/me", bearer(token)));
  });

  it("refuses a header that is not a bearer token", async () => {
    await expectRefused(await get("/v1/me", { authorization: `Basic ${btoa("cook:pass")}` }));
  });
});

describe("a cook route with a live sudo.food token", () => {
  it("reaches the route and answers the cook's handle, never an email", async () => {
    const res = await get("/v1/me", bearer(fixture.cookA));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ handle: fixture.handleA });
  });

  it("answers handle null for a cook who has not chosen one", async () => {
    const res = await get("/v1/me", bearer(fixture.cookB));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ handle: null });
  });

  it("checks real tokens against the local stack's own JWKS", async () => {
    const real = withEnv({ AUTH_JWKS_URL: fixture.stackJwksUrl });

    expect((await real("/v1/me", bearer(fixture.cookA))).status).toBe(200);
    await expectRefused(await real("/v1/me", bearer(fixture.cookAFirstParty)));

    // The first-party token's signature and issuer pass; only its audience is wrong.
    const config = readAuthConfig({ ...env, AUTH_JWKS_URL: fixture.stackJwksUrl });
    const refused = await verifyToken(fixture.cookAFirstParty, config).catch((err: Error) => err);
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).cause).toBeInstanceOf(errors.JWTClaimValidationFailed);
    expect(((refused as Error).cause as errors.JWTClaimValidationFailed).claim).toBe("aud");
  });
});

describe("the claims of a well-signed token", () => {
  const config = readAuthConfig(env);
  const now = () => Math.floor(Date.now() / 1000);

  it("takes aud as the resource alone, as a string or a one-item list", async () => {
    await expect(verifyToken(await mint({ aud: resource }), config)).resolves.toBeDefined();
    await expect(verifyToken(await mint({ aud: [resource] }), config)).resolves.toBeDefined();
  });

  it("refuses an aud list that also names another audience", async () => {
    await expectRefused(await get("/v1/me", bearer(await mint({ aud: [resource, "authenticated"] }))));
    await expectRefused(await get("/v1/me", bearer(await mint({ aud: [resource, "https://elsewhere.example/mcp"] }))));
  });

  it("refuses a token with no iat, or one issued more than 10 minutes ago", async () => {
    await expectRefused(await get("/v1/me", bearer(await mint({ iat: undefined }))));
    await expectRefused(await get("/v1/me", bearer(await mint({ iat: now() - 11 * 60, exp: now() + 600 }))));
  });

  it("refuses an iat more than 60 seconds ahead, and allows a little clock skew", async () => {
    await expectRefused(await get("/v1/me", bearer(await mint({ iat: now() + 120 }))));
    await expect(verifyToken(await mint({ iat: now() + 30 }), config)).resolves.toBeDefined();
  });

  it("refuses a sub that is missing, empty or not a string", async () => {
    for (const sub of [undefined, "", 42]) {
      await expectRefused(await get("/v1/me", bearer(await mint({ sub: sub as string }))), invalidChallenge);
    }
  });

  it("answers 401 with the challenge when the database refuses a token the Worker accepted", async () => {
    // Signed with the test key: the Worker's JWKS has it, the stack's PostgREST does not.
    await expectRefused(await get("/v1/me", bearer(await mint())));
  });
});

describe("a crafted token", () => {
  const config = readAuthConfig(env);

  async function crafted(): Promise<Record<string, string>> {
    const { privateKey } = await generateKeyPair("ES256");
    const now = Math.floor(Date.now() / 1000);
    const unknownKid = await new SignJWT({ sub: crypto.randomUUID(), iss: fixture.issuer, aud: resource, iat: now, exp: now + 600 })
      .setProtectedHeader({ alg: "ES256", kid: "unknown-kid" })
      .sign(privateKey);
    const [header, payload] = fixture.cookA.split(".");
    return {
      "unknown key id": unknownKid,
      "bad signature": `${header}.${payload}.${"A".repeat(86)}`,
      malformed: "abc.def.ghi",
    };
  }

  it("is refused as a token, never taken for the JWKS being down", async () => {
    for (const [what, token] of Object.entries(await crafted())) {
      const refused = await verifyToken(token, config).catch((err: Error) => err);
      expect(refused, what).toBeInstanceOf(TokenRefused);
    }
  });
});

describe("when the JWKS cannot be fetched", () => {
  const down = withEnv({ AUTH_JWKS_URL: deadJwks });

  it("answers a cook route 503 in plain words", async () => {
    const res = await down("/v1/me", bearer(await mint()));

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual(problem(503, "sign-in-unavailable", unavailable));
  });

  it("still answers reads, with or without a token", async () => {
    expect((await down("/v1/recipes?filter=total_minutes:%5B*%20TO%2040%5D")).status).toBe(200);
    expect((await down("/v1/recipes/carbonara", bearer(await mint()))).status).toBe(200);
  });
});

describe("a cook write", () => {
  // A write route on the real middleware; Task 11 brings the first real ones.
  const write = createRoute({
    method: "post",
    path: "/v1/test-write",
    operationId: "test_write",
    "x-access": "cook",
    "x-effect": "write",
    responses: { 200: { description: "ok", content: { "application/json": { schema: z.object({ ok: z.boolean() }) } } } },
  });
  const app = new OpenAPIHono<ApiEnv>();
  addCookAccess(app, [write]);
  app.onError(onError);
  app.openapi(write, (c) => c.json({ ok: true }, 200));
  const post = (token: string) =>
    app.request("http://localhost/v1/test-write", { method: "POST", headers: bearer(token) }, env);

  it("works with a live session and is refused once the session is revoked", async () => {
    expect((await post(fixture.revocable)).status).toBe(200);

    const logout = await fetch(`${fixture.issuer}/logout?scope=local`, {
      method: "POST",
      headers: bearer(fixture.revocableFirstParty),
    });
    expect(logout.status).toBe(204);

    await expectRefused(await post(fixture.revocable));
  });

  it("refuses a well-signed token whose session the sign-in service does not know", async () => {
    await expectRefused(await post(await mint()));
  });
});

describe("the protected resource metadata", () => {
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    it(`names the resource and Supabase's authorization server at ${path}`, async () => {
      const res = await get(path);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        resource,
        authorization_servers: [fixture.issuer],
        bearer_methods_supported: ["header"],
        resource_name: "sudo.food",
      });
    });
  }
});

describe("the route table", () => {
  async function operations() {
    const spec = (await (await get("/v1/openapi.json")).json()) as any;
    return Object.entries(spec.paths).flatMap(([path, methods]: [string, any]) =>
      Object.entries(methods).map(([method, op]: [string, any]) => ({ path, method, ...op })),
    );
  }

  it("marks every operation public, cook or owner", async () => {
    for (const op of await operations()) expect(["public", "cook", "owner"], op.operationId).toContain(op["x-access"]);
  });

  it("has no handler outside the documented operations", async () => {
    const documented = new Set((await operations()).map((op) => `${op.method.toUpperCase()} ${op.path.replace(/\{(\w+)\}/g, ":$1")}`));
    documented.add("GET /v1/openapi.json");
    const handlers = api.routes.filter((route) => route.method !== "ALL").map((route) => `${route.method} ${route.path}`);

    for (const handler of new Set(handlers)) expect(documented, handler).toContain(handler);
  });

  it("asks for sign-in on every cook operation", async () => {
    for (const op of (await operations()).filter((candidate) => candidate["x-access"] === "cook")) {
      const path = op.path.replace(/\{\w+\}/g, "x");
      const res = await exports.default.fetch(`http://localhost${path}`, { method: op.method.toUpperCase() });
      expect(res.status, op.operationId).toBe(401);
      expect(res.headers.get("www-authenticate"), op.operationId).toBe(challenge);
    }
  });
});

// --- /mcp ---

const accept = { accept: "application/json, text/event-stream", "content-type": "application/json" };

type Fetcher = (request: Request) => Response | Promise<Response>;
const workerFetch: Fetcher = (request) => exports.default.fetch(request);

async function rpc(body: unknown, headers: Record<string, string> = {}, fetcher = workerFetch) {
  return fetcher(new Request("http://localhost/mcp", { method: "POST", headers: { ...accept, ...headers }, body: JSON.stringify(body) }));
}

async function messages(res: Response): Promise<any[]> {
  const text = await res.text();
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) return [JSON.parse(text)].flat();
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)));
}

const initialize = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};
const call = (id: number, name: string, args: object = {}) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

async function open(headers: Record<string, string> = {}): Promise<Record<string, string>> {
  const res = await rpc(initialize, headers);
  expect(res.status).toBe(200);
  await res.body?.cancel();
  const session = { ...headers, "mcp-session-id": res.headers.get("mcp-session-id")!, "mcp-protocol-version": "2025-11-25" };
  await (await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, session)).body?.cancel();
  return session;
}

describe("/mcp and sign-in", () => {
  it("answers a cook tool call without a token with the 401 challenge, before the transport", async () => {
    const res = await rpc(call(1, "me"));

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(challenge);
  });

  it("answers the challenge inside an open session too", async () => {
    const session = await open();
    const res = await rpc(call(1, "me"), session);

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(challenge);
  });

  it("answers the challenge when a batch holds a cook tool call", async () => {
    const session = await open();
    const res = await rpc([call(1, "list_recipes", { filter: "total_minutes:[* TO 40]" }), call(2, "me")], session);

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(challenge);
  });

  it("runs a read tool without a token", async () => {
    const session = await open();
    const [reply] = await messages(await rpc(call(1, "list_recipes", { filter: "total_minutes:[* TO 40]" }), session));

    expect(reply.result.isError).toBeFalsy();
    expect(JSON.parse(reply.result.content[0].text).items.length).toBeGreaterThan(0);
  });

  it("refuses a first-party token and a token for another audience", async () => {
    for (const token of [fixture.cookAFirstParty, await mint({ aud: "https://elsewhere.example/mcp" })]) {
      const res = await rpc(call(1, "me"), bearer(token));
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe(invalidChallenge);
    }
  });

  it("refuses a bad token even on a read tool call", async () => {
    const session = await open();
    const res = await rpc(call(1, "list_recipes"), { ...session, ...bearer(await mint({ exp: 1 })) });

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(invalidChallenge);
  });

  it("runs a cook tool with a live token", async () => {
    const session = await open(bearer(fixture.cookA));
    const [reply] = await messages(await rpc(call(1, "me"), session));

    expect(reply.result.isError).toBeFalsy();
    expect(JSON.parse(reply.result.content[0].text)).toEqual({ handle: fixture.handleA });
  });

  it("binds a session to the first token's cook and refuses another cook or no token", async () => {
    const session = await open(bearer(fixture.cookA));
    const { authorization, ...anonymous } = session;

    expect((await rpc(call(1, "list_recipes"), { ...session, ...bearer(fixture.cookB) })).status).toBe(403);
    expect((await rpc(call(2, "list_recipes"), anonymous)).status).toBe(403);
    expect((await rpc(call(3, "list_recipes"), session)).status).toBe(200);
  });

  it("binds an anonymous session once a token arrives", async () => {
    const session = await open();

    expect((await rpc(call(1, "me"), { ...session, ...bearer(fixture.cookB) })).status).toBe(200);
    expect((await rpc(call(2, "me"), { ...session, ...bearer(fixture.cookA) })).status).toBe(403);
  });

  it("ignores a subject header the client sends", async () => {
    const session = await open(bearer(fixture.cookA));
    const { authorization, ...anonymous } = session;
    const sub = JSON.parse(atob(fixture.cookA.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).sub;

    expect((await rpc(call(1, "list_recipes"), { ...anonymous, "x-sudofood-subject": sub })).status).toBe(403);
  });

  it("answers 503 for a cook tool when the JWKS is down, and still runs reads", async () => {
    const down: Fetcher = (req) => worker.fetch(req, { ...env, AUTH_JWKS_URL: deadJwks });

    const res = await rpc(call(1, "me"), bearer(await mint()), down);
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).toContain(unavailable);

    const session = await open();
    const [reply] = await messages(await rpc(call(2, "list_recipes"), { ...session, ...bearer(await mint()) }, down));
    expect(reply.result.isError).toBeFalsy();
  });
});

describe("/mcp sessions while the JWKS cannot be fetched", () => {
  const down: Fetcher = (req) => worker.fetch(req, { ...env, AUTH_JWKS_URL: deadJwks });

  it("refuses another cook's token on a read in a bound session with 503", async () => {
    const session = await open(bearer(fixture.cookA));
    const res = await rpc(call(1, "list_recipes"), { ...session, ...bearer(fixture.cookB) }, down);

    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).toContain(unavailable);
  });

  it("never answers a random-key token in a bound session", async () => {
    const session = await open(bearer(fixture.cookA));
    const { privateKey } = await generateKeyPair("ES256");
    const res = await rpc(call(1, "list_recipes"), { ...session, ...bearer(await mint({}, privateKey)) }, down);

    expect([401, 503]).toContain(res.status);
  });

  it("refuses to close a bound session for an unchecked token, and the session stays open", async () => {
    const session = await open(bearer(fixture.cookA));
    const close = await down(new Request("http://localhost/mcp", { method: "DELETE", headers: { ...session, ...bearer(fixture.cookB) } }));
    expect(close.status).toBe(503);

    const [reply] = await messages(await rpc(call(2, "list_recipes"), session));
    expect(reply.result.isError).toBeFalsy();
  });

  it("refuses a JSON-RPC response (an elicitation answer) with an unchecked token", async () => {
    const session = await open(bearer(fixture.cookA));
    const answer = { jsonrpc: "2.0", id: 7, result: { action: "accept", content: { answer: "yes" } } };
    const res = await rpc(answer, { ...session, ...bearer(fixture.cookB) }, down);

    expect(res.status).toBe(503);
  });

  it("lets crafted tokens into the down path never: a bound session answers them 401", async () => {
    const session = await open(bearer(fixture.cookA));
    const { privateKey } = await generateKeyPair("ES256");
    const [header, payload] = fixture.cookA.split(".");
    const tokens = [await mint({}, privateKey), `${header}.${payload}.${"A".repeat(86)}`, "abc.def.ghi"];

    for (const token of tokens) {
      const res = await rpc(call(1, "list_recipes"), { ...session, ...bearer(token) });
      expect(res.status, token.slice(0, 12)).toBe(401);
    }
  });
});
