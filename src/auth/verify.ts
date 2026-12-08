import type { OpenAPIHono } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import { ApiError } from "../api/errors.ts";
import { type AuthConfig, readAuthConfig } from "../config.ts";
import { challenge } from "./metadata.ts";

export type Cook = { userId: string; token: string };

export type ApiEnv = { Bindings: Env; Variables: { cook: Cook } };

export const signInRequired = "This needs a sudo.food sign-in.";
export const signInInvalid = "That sign-in is not valid for sudo.food. Sign in again.";
export const signInUnavailable = "Sign-in is unavailable; reading still works.";

export class TokenRefused extends Error {}
export class SignInUnavailable extends Error {}

// Supabase signs with asymmetric keys only; a symmetric or unsigned token never matches the JWKS.
const algorithms = ["ES256", "RS256"];

// One cached key set per address, kept for the isolate's life; jose refetches on an unknown key id.
const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

// Loads the key set before jose looks a key up, so "sign-in is unavailable" means only that this
// fetch failed. Whatever the lookup itself throws (unknown key id, bad signature, malformed token)
// is the token's fault, which a client can craft, so it is a refusal.
function keySet(url: string): JWTVerifyGetKey {
  let keys = keySets.get(url);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(url));
    keySets.set(url, keys);
  }
  const remote = keys;
  return async (header, token) => {
    if (!remote.fresh) {
      try {
        await remote.reload();
      } catch (err) {
        throw new SignInUnavailable("The JWKS could not be fetched.", { cause: err });
      }
    }
    return remote(header, token);
  };
}

// Exactly this resource: a string, or a list of that one string. jose takes any list that holds it.
function onlyFor(aud: JWTPayload["aud"], resource: string): boolean {
  return aud === resource || (Array.isArray(aud) && aud.length === 1 && aud[0] === resource);
}

// Signature from the JWKS, issuer, audience = this server's MCP resource alone, a non-empty subject,
// issued at most 10 minutes ago (the access-token lifetime) and not more than 60 s ahead.
export async function verifyToken(token: string, config: AuthConfig): Promise<Cook> {
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, keySet(config.jwksUrl), {
      issuer: config.issuer,
      audience: config.resource,
      algorithms,
      requiredClaims: ["sub", "exp", "iat"],
      maxTokenAge: "10m",
      clockTolerance: 60,
    }));
  } catch (err) {
    if (err instanceof SignInUnavailable) throw err;
    throw new TokenRefused("The token is not valid for sudo.food.", { cause: err });
  }
  if (!onlyFor(payload.aud, config.resource)) throw new TokenRefused("The token names another audience too.");
  if (typeof payload.sub !== "string" || payload.sub === "") throw new TokenRefused("The token has no subject.");
  return { userId: payload.sub, token };
}

// Supabase's getUser: a signed-out or revoked session fails here while its token has not expired yet.
// Only the id is read from the answer; the email in it is never kept or echoed.
export async function checkSessionLive(cook: Cook, config: AuthConfig): Promise<void> {
  const headers: Record<string, string> = { authorization: `Bearer ${cook.token}` };
  if (config.apiKey) headers.apikey = config.apiKey;

  let res: Response;
  try {
    res = await fetch(config.userUrl, { headers });
  } catch (err) {
    throw new SignInUnavailable("The sign-in service did not answer.", { cause: err });
  }
  if (!res.ok) {
    await res.body?.cancel();
    if ([401, 403, 404].includes(res.status)) throw new TokenRefused(`The sign-in service refused the session (${res.status}).`);
    throw new SignInUnavailable(`The sign-in service answered ${res.status}.`);
  }
  const { id } = (await res.json()) as { id?: unknown };
  if (id !== cook.userId) throw new TokenRefused("The session belongs to another user.");
}

export type Access = { cook: Cook } | { refused: "missing" | "invalid" | "unavailable" };

// Only the Authorization header counts; a token in the query string or anywhere else is ignored.
export async function authenticate(authorization: string | undefined, env: Env, live: boolean): Promise<Access> {
  if (authorization === undefined) return { refused: "missing" };
  const token = /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/i.exec(authorization)?.[1];
  if (!token) return { refused: "invalid" };

  const config = readAuthConfig(env);
  try {
    const cook = await verifyToken(token, config);
    if (live) await checkSessionLive(cook, config);
    return { cook };
  } catch (err) {
    if (err instanceof SignInUnavailable) {
      console.error(err, err.cause);
      return { refused: "unavailable" };
    }
    if (err instanceof TokenRefused) return { refused: "invalid" };
    throw err;
  }
}

// What the API answers a request it cannot take as a cook's: 401 with the challenge, or 503.
export function refusal(env: Env, refused: "missing" | "invalid" | "unavailable"): ApiError {
  if (refused === "unavailable") return new ApiError(503, "sign_in_unavailable", signInUnavailable);
  const invalid = refused === "invalid";
  const message = invalid ? signInInvalid : signInRequired;
  return new ApiError(401, "sign_in_required", message, { "www-authenticate": challenge(env, invalid) });
}

function cookAccess(live: boolean): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    const access = await authenticate(c.req.header("authorization"), c.env, live);
    if (!("cook" in access)) throw refusal(c.env, access.refused);
    c.set("cook", access.cook);
    return next();
  };
}

type AccessRoute = { method: string; path: string; "x-access": string; "x-effect": string };

// Puts the sign-in check in front of every route marked x-access cook. Reads check the token; writes
// also ask Supabase that the session is still live. Refusals are ApiErrors for the app's onError.
// Call it before the routes are added.
export function addCookAccess(app: OpenAPIHono<ApiEnv>, routes: AccessRoute[]): OpenAPIHono<ApiEnv> {
  for (const route of routes.filter((candidate) => candidate["x-access"] === "cook")) {
    app.on(route.method.toUpperCase(), route.path.replace(/\{(\w+)\}/g, ":$1"), cookAccess(route["x-effect"] !== "read"));
  }
  return app;
}
