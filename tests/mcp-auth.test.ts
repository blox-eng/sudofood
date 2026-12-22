import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { decodeJwt, generateKeyPair, importJWK, SignJWT, type JWTPayload } from "jose";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { authenticate } from "../src/auth/verify.ts";
import worker from "../src/index.ts";

vi.mock("../src/auth/verify.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/auth/verify.ts")>();
  return { ...original, authenticate: vi.fn(original.authenticate) };
});

const fixture = inject("auth");
const origin = "http://localhost:8787";
const challenge = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
const invalidChallenge = `${challenge}, error="invalid_token"`;
const signInUnavailable = "Sign-in is unavailable; reading still works.";
const signInInvalid = "That sign-in is not valid for sudo.food. Sign in again.";
const deadJwks = "http://127.0.0.1:9/auth/v1/.well-known/jwks.json";

const accept = { accept: "application/json, text/event-stream", "content-type": "application/json" };
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const initialize = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};
const call = (id: number, name: string, args: object = {}) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

type Fetcher = (request: Request) => Response | Promise<Response>;
const withEnv = (overrides: Partial<Env>): Fetcher => (request) => worker.fetch(request, { ...env, ...overrides }, createExecutionContext());

const rpc = (body: unknown, headers: Record<string, string> = {}, fetcher: Fetcher = withEnv({})) =>
  fetcher(new Request("http://localhost/mcp", { method: "POST", headers: { ...accept, ...headers }, body: JSON.stringify(body) }));

async function messages(res: Response): Promise<any[]> {
  const text = await res.text();
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) return [JSON.parse(text)].flat();
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)));
}

// A token with the right claims, signed with the test key the test JWKS serves; each test breaks one thing.
async function mint(claims: JWTPayload = {}, key?: CryptoKey | Uint8Array): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload = { sub: crypto.randomUUID(), role: "authenticated", session_id: crypto.randomUUID() };
  return new SignJWT({ ...payload, iss: fixture.issuer, aud: `${origin}/mcp`, iat: now, exp: now + 600, ...claims })
    .setProtectedHeader({ alg: "ES256", kid: fixture.testKey.kid!, typ: "JWT" })
    .sign(key ?? (await importJWK(fixture.testKey, "ES256")));
}

async function open(headers: Record<string, string>, fetcher?: Fetcher): Promise<Record<string, string>> {
  const res = await rpc(initialize, headers, fetcher);
  expect(res.status).toBe(200);
  await res.body?.cancel();
  const session = { ...headers, "mcp-protocol-version": "2025-11-25" };
  await (await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, session, fetcher)).body?.cancel();
  return session;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("every MCP request needs a checked sign-in", () => {
  it("answers initialize with no token 401 and the resource metadata", async () => {
    const res = await rpc(initialize);

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(challenge);
  });

  it("answers a read with no token 401, in a session or out of one", async () => {
    const session = await open(bearer(fixture.cookA));
    const { authorization, ...anonymous } = session;

    for (const headers of [{}, anonymous]) {
      const res = await rpc(call(1, "find_recipes"), headers);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe(challenge);
    }
  });

  it("answers a forged token 401 invalid_token", async () => {
    const { privateKey } = await generateKeyPair("ES256");
    const res = await rpc(initialize, bearer(await mint({}, privateKey)));

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(invalidChallenge);
  });

  it("answers a token for another audience 401", async () => {
    const res = await rpc(initialize, bearer(await mint({ aud: "https://sudo.food" })));

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(invalidChallenge);
  });

  it("answers GET and DELETE 405 with allow POST", async () => {
    const session = await open(bearer(fixture.cookA));

    for (const method of ["GET", "DELETE"]) {
      const res = await withEnv({})(new Request("http://localhost/mcp", { method, headers: session }));
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
  });

  it("refuses a revoked session on a cook tool", async () => {
    // Signed by a key the Worker trusts, for a session the sign-in service does not know.
    const res = await rpc(call(1, "get_me"), bearer(await mint()));

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(invalidChallenge);
    expect(JSON.stringify(await res.json())).toContain(signInInvalid);
  });

  it("answers a public job's part that needs a sign-in with the sign-in error, and no swaps, to a session the sign-in service does not know", async () => {
    // A done cook is anyone's to read; its swaps are a cook's read, for the signed-in cook's kitchen.
    const id = crypto.randomUUID();
    const as = (method: string, body?: object) =>
      worker.fetch(
        new Request(`http://api.localhost:8787/cooks/${id}`, {
          method,
          headers: { ...bearer(fixture.cookA), "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        env,
        createExecutionContext(),
      );
    expect((await as("PUT", { recipe_id: "carbonara", servings: 2 })).status).toBe(201);
    expect((await as("PATCH", { status: "done" })).ok).toBe(true);

    const [reply] = await messages(await rpc(call(1, "get_cook", { id, swaps_for: "guanciale" }), bearer(await mint())));
    await as("DELETE");

    expect(reply.result.isError, JSON.stringify(reply)).toBe(true);
    expect(reply.result.content).toHaveLength(1);
    expect(JSON.parse(reply.result.content[0].text)).toEqual({ code: "SIGN_IN", message: signInInvalid, retryable: false });
  });

  it("answers 503 with its words when sign-in is down", async () => {
    const down = withEnv({ AUTH_JWKS_URL: deadJwks });

    const res = await rpc(initialize, bearer(await mint()), down);

    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await res.json()).toEqual({ jsonrpc: "2.0", error: { code: -32001, message: signInUnavailable }, id: null });
  });

  describe("with keys cached before an outage", () => {
    const jwksUrl = "https://keys.example/auth/v1/.well-known/jwks.json";

    it("carries reads through and refuses a cook tool with 503", async () => {
      const real = globalThis.fetch;
      let outage = false;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === jwksUrl && !outage) return real(fixture.testJwksUrl);
        if (outage && (url === jwksUrl || url.startsWith(`${fixture.issuer}/user`))) throw new TypeError("sign-in is down");
        return real(input, init);
      });
      const cached = withEnv({ AUTH_JWKS_URL: jwksUrl });
      const token = await mint();
      const session = await open(bearer(token), cached);

      outage = true;
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 6 * 60_000);

      const [listed] = await messages(await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, session, cached));
      expect(listed.result.tools.length).toBeGreaterThan(0);

      const [recipe] = await messages(await rpc(call(2, "get_recipe", { id: "carbonara" }), session, cached));
      expect(recipe.result.isError).toBeFalsy();

      const kitchen = await rpc(call(3, "get_me"), session, cached);
      expect(kitchen.status).toBe(503);
      expect(kitchen.headers.get("retry-after")).toBe("60");
      expect(JSON.stringify(await kitchen.json())).toContain(signInUnavailable);
    });
  });

  it("ignores an x-sudofood-subject header the client sends: only the token names the cook", async () => {
    const sub = JSON.parse(atob(fixture.cookA.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).sub;
    const session = { "mcp-protocol-version": "2025-11-25", "x-sudofood-subject": sub };

    expect((await rpc(call(1, "get_me"), session)).status).toBe(401);
    // get_me answers the served cook's handle: cook A has one, cook B has none.
    const res = await rpc(call(2, "get_me"), { ...session, ...bearer(fixture.cookB) });
    expect(res.status).toBe(200);
    // Other files change cook B's kitchen while this one runs.
    const { kitchen: _, ...me } = JSON.parse((await messages(res))[0].result.content[0].text);
    expect(me).toEqual({ id: decodeJwt(fixture.cookB).sub, handle: null, level: 0, score: 0, next_score: 3, next: "3 more 👍 to level 1", limitless: false });
  });
});

const hsts = "max-age=31536000; includeSubDomains";
const preflight = (origin: string | null, fetcher: Fetcher = withEnv({})) =>
  fetcher(
    new Request("http://localhost/mcp", {
      method: "OPTIONS",
      headers: { ...(origin ? { origin } : {}), "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type" },
    }),
  );

describe("cross-origin requests to MCP", () => {
  it("answers a foreign Origin 403 before it checks any token", async () => {
    vi.mocked(authenticate).mockClear();

    const res = await rpc(initialize, { origin: "https://evil.example", ...bearer(fixture.cookA) });

    expect(res.status).toBe(403);
    const message = JSON.stringify(await res.json());
    expect(message).toContain("https://claude.ai");
    expect(message).toContain(origin);
    expect(authenticate).not.toHaveBeenCalled();
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it.each([
    "https://claude.ai.evil.example",
    "https://evilclaude.ai",
    "https://claude.ai:8443",
    "http://claude.ai",
    "https://claude.ai/",
    "http://localhost",
    "http://localhost.evil.example:6274",
    "http://127.0.0.1.evil.example",
    "https://localhost:6274",
    "null",
    `${origin}.evil.example`,
  ])("answers the look-alike Origin %s 403", async (foreign) => {
    vi.mocked(authenticate).mockClear();

    const res = await rpc(initialize, { origin: foreign });

    expect(res.status).toBe(403);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it.each([undefined, "https://claude.ai", "https://claude.com", "https://chatgpt.com", origin, "http://localhost:6274", "http://127.0.0.1:8080"])(
    "lets the Origin %s reach the token check",
    async (allowed) => {
      vi.mocked(authenticate).mockClear();

      const res = await rpc(initialize, allowed ? { origin: allowed } : {});

      expect(res.status).toBe(401);
      expect(authenticate).toHaveBeenCalledOnce();
      expect(res.headers.get("access-control-allow-origin")).toBe(allowed ?? null);
      if (allowed) expect(res.headers.get("vary")).toContain("Origin");
    },
  );

  it("answers a preflight from an allowed origin 204 with the CORS headers", async () => {
    const res = await preflight("https://claude.ai");

    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://claude.ai");
    const allowed = res.headers.get("access-control-allow-headers")!.toLowerCase();
    for (const name of ["authorization", "content-type", "mcp-protocol-version", "mcp-method", "mcp-name"]) expect(allowed).toContain(name);
    for (const name of ["mcp-session-id", "last-event-id"]) expect(allowed).not.toContain(name);
    expect(res.headers.get("access-control-expose-headers")).toBe("www-authenticate, retry-after");
    expect(res.headers.get("vary")?.toLowerCase()).toContain("origin");
  });

  it("answers a preflight from a foreign origin 403", async () => {
    const res = await preflight("https://evil.example");

    expect(res.status).toBe(403);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("carries security headers on every MCP response", async () => {
    const session = await open(bearer(fixture.cookA));
    const responses = [
      await rpc(initialize),
      await rpc(initialize, { origin: "https://evil.example" }),
      await rpc(initialize, bearer(fixture.cookA)),
      await rpc(call(1, "find_recipes"), session),
      await withEnv({})(new Request("http://localhost/mcp", { method: "GET", headers: session })),
      await preflight("https://claude.ai"),
      await preflight("https://evil.example"),
    ];

    for (const res of responses) {
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("strict-transport-security")).toBe(hsts);
      await res.body?.cancel();
    }
  });

  it("sends HSTS on the site", async () => {
    for (const path of ["/", "http://api.localhost:8787/recipes"]) {
      const res = await withEnv({})(new Request(new URL(path, "http://localhost")));
      expect(res.headers.get("strict-transport-security"), path).toBe(hsts);
      await res.body?.cancel();
    }
  });

  it("serves the metadata to any origin, cached for an hour", async () => {
    const res = await withEnv({})(new Request("http://localhost/.well-known/oauth-protected-resource"));

    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
  });
});

describe("the MCP host name", () => {
  const split = withEnv({ PUBLIC_ORIGIN: "https://sudo.food", API_URL: "https://api.sudo.food", MCP_URL: "https://mcp.sudo.food" });
  const post = (host: string) =>
    split(new Request(`https://${host}/`, { method: "POST", headers: accept, body: JSON.stringify(initialize) }));

  it.each(["mcp.sudo.food", "MCP.sudo.food", "mcp.sudo.food."])("reaches MCP at %s", async (host) => {
    const res = await post(host);

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
  });
});
