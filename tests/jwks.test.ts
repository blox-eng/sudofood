import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { SignInUnavailable, TokenRefused, verifyToken } from "../src/auth/verify.ts";
import type { AuthConfig } from "../src/config.ts";

// A JWKS that answers each fetch the way the next queued step says, serves the keys in `served`,
// and counts the fetches.
type Step = "ok" | "fail" | "hang";
const steps: Step[] = [];
let fetches = 0;
let served: JWK[] = [];
let server: Server;
let base = "";
let now = Date.now();
const issuer = "http://auth.test/auth/v1";
const resource = "http://localhost:8787/mcp";
const keys = {} as Record<"a" | "c", { jwk: JWK; token: string }>;

beforeAll(async () => {
  for (const kid of ["a", "c"] as const) {
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const token = await new SignJWT({ sub: `cook-${kid}` })
      .setProtectedHeader({ alg: "ES256", kid })
      .setIssuer(issuer)
      .setAudience(resource)
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(privateKey);
    keys[kid] = { jwk: { ...(await exportJWK(publicKey)), kid, alg: "ES256", use: "sig" }, token };
  }
  server = createServer((_, res) => {
    fetches++;
    const step = steps.shift() ?? "ok";
    if (step === "hang") return;
    if (step === "fail") return res.writeHead(500).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: served }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
afterEach(() => {
  vi.restoreAllMocks();
  now = Date.now();
  steps.length = 0;
  fetches = 0;
});

// Each case has its own address, so its key set starts empty.
const config = (path: string): AuthConfig => ({ resource, issuer, jwksUrl: `${base}/${path}`, userUrl: "", restUrl: "" });
const later = (ms: number) => {
  now += ms;
  vi.spyOn(Date, "now").mockReturnValue(now);
};
const minutes = 60_000;

it("a failed first fetch is not repeated by every request for 30 seconds", async () => {
  served = [keys.a.jwk];
  steps.push("fail");
  const set = config("fails-once");
  await expect(verifyToken(keys.a.token, set)).rejects.toBeInstanceOf(SignInUnavailable);
  for (let i = 0; i < 5; i++) await expect(verifyToken(keys.a.token, set)).rejects.toBeInstanceOf(SignInUnavailable);
  expect(fetches).toBe(1);

  later(31_000);
  await expect(verifyToken(keys.a.token, set)).resolves.toMatchObject({ userId: "cook-a" });
  expect(fetches).toBe(2);
});

it("a reload that hangs serves the last good keys, and is not retried for 30 seconds", async () => {
  served = [keys.a.jwk];
  const set = config("hangs-once");
  await expect(verifyToken(keys.a.token, set)).resolves.toMatchObject({ userId: "cook-a" });
  expect(fetches).toBe(1);

  // Past the 5-minute cache, the next reload hangs until its 5-second timeout.
  later(6 * minutes);
  steps.push("hang");
  await expect(verifyToken(keys.a.token, set)).resolves.toMatchObject({ userId: "cook-a" });
  for (let i = 0; i < 5; i++) await expect(verifyToken(keys.a.token, set)).resolves.toMatchObject({ userId: "cook-a" });
  expect(fetches).toBe(2);

  later(31_000);
  await expect(verifyToken(keys.a.token, set)).resolves.toMatchObject({ userId: "cook-a" });
  expect(fetches).toBe(3);
}, 20_000);

it("a key rotated out is refused while the endpoint is down", async () => {
  served = [keys.a.jwk];
  const set = config("rotates");
  await expect(verifyToken(keys.a.token, set)).resolves.toMatchObject({ userId: "cook-a" });

  // Supabase rotates: A is gone, C is new. C's unknown key id makes jose fetch the new set.
  served = [keys.c.jwk];
  later(31_000);
  await expect(verifyToken(keys.c.token, set)).resolves.toMatchObject({ userId: "cook-c" });

  // Then the endpoint fails past the cache: the last good keys are C alone.
  later(6 * minutes);
  steps.push("fail", "fail", "fail");
  await expect(verifyToken(keys.a.token, set)).rejects.toBeInstanceOf(TokenRefused);
  await expect(verifyToken(keys.c.token, set)).resolves.toMatchObject({ userId: "cook-c" });

  // Still down past jose's own cache of the old set: A is never trusted again.
  later(4.5 * minutes);
  steps.push("fail", "fail");
  await expect(verifyToken(keys.a.token, set)).rejects.toThrow();
});

it("the last good keys stop working 10 minutes after they loaded", async () => {
  served = [keys.a.jwk];
  const set = config("down-long");
  await expect(verifyToken(keys.a.token, set)).resolves.toMatchObject({ userId: "cook-a" });

  later(6 * minutes);
  steps.push("fail", "fail");
  await expect(verifyToken(keys.a.token, set)).resolves.toMatchObject({ userId: "cook-a" });

  later(5 * minutes);
  await expect(verifyToken(keys.a.token, set)).rejects.toBeInstanceOf(SignInUnavailable);
  expect(fetches).toBe(3);
});
