import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context, MiddlewareHandler } from "hono";
import { createLocalJWKSet, createRemoteJWKSet, type JSONWebKeySet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import { ApiError } from "../api/errors.ts";
import { type AuthConfig, readAuthConfig } from "../config.ts";
import { challenge } from "./metadata.ts";

// clientId and expiresAt come from a token's claims; a first-party sign-in has no OAuth client.
export type Cook = { userId: string; token: string; clientId?: string; expiresAt?: number };

export type ApiEnv = { Bindings: Env; Variables: { cook: Cook } };

export const signInRequired = "This needs a sudo.food sign-in.";
export const signInInvalid = "That sign-in is not valid for sudo.food. Sign in again.";
export const signInUnavailable = "Sign-in is unavailable; reading still works.";

export class TokenRefused extends Error {}
export class SignInUnavailable extends Error {}

// Supabase signs with asymmetric keys only; a symmetric or unsigned token never matches the JWKS.
const algorithms = ["ES256", "RS256"];

// One key set per address, kept for the isolate's life; jose refetches on an unknown key id and once
// its copy is 5 minutes old. `good` is a copy of the last set jose loaded, taken after every load
// (jose's own refetches too), so it never holds a key jose has dropped; `goodAt` is when it loaded.
// `failedAt` is when a reload last failed.
type Source = {
  remote: ReturnType<typeof createRemoteJWKSet>;
  loaded?: JSONWebKeySet;
  good?: JWTVerifyGetKey;
  goodAt?: number;
  failedAt?: number;
};
const sources = new Map<string, Source>();
const cacheMaxAgeMs = 5 * 60_000;

// After a failed reload, the next 30 s answer from the last good keys (or "unavailable") without
// fetching, so one slow or broken JWKS costs one fetch, not one per request. The last good keys
// serve for at most 10 minutes after they loaded; past that, a key Supabase removed may be among
// them, so sign-in fails closed.
const failureCooldownMs = 30_000;
const goodForMs = 10 * 60_000;

function remember(keys: Source) {
  const jwks = keys.remote.jwks();
  if (!jwks || jwks === keys.loaded) return;
  keys.loaded = jwks;
  keys.good = createLocalJWKSet(jwks);
  keys.goodAt = Date.now();
}

// Loads the key set before jose looks a key up, so "sign-in is unavailable" means only that this
// fetch failed and no good keys are at hand. Whatever the lookup itself throws (unknown key id, bad
// signature, malformed token) is the token's fault, which a client can craft, so it is a refusal.
function keySet(url: string): JWTVerifyGetKey {
  let source = sources.get(url);
  if (!source) {
    source = { remote: createRemoteJWKSet(new URL(url), { cacheMaxAge: cacheMaxAgeMs }) };
    sources.set(url, source);
  }
  const keys = source;
  const fromRemote: JWTVerifyGetKey = async (header, token) => {
    try {
      return await keys.remote(header, token);
    } finally {
      remember(keys);
    }
  };
  const fromGood: JWTVerifyGetKey = (header, token) => {
    if (!keys.good || Date.now() - keys.goodAt! > goodForMs) throw new SignInUnavailable("No good JWKS loaded in the last 10 minutes.");
    return keys.good(header, token);
  };
  return async (header, token) => {
    if (keys.remote.fresh) return fromRemote(header, token);
    if (keys.failedAt !== undefined && Date.now() - keys.failedAt < failureCooldownMs) return fromGood(header, token);
    try {
      await keys.remote.reload();
    } catch (err) {
      keys.failedAt = Date.now();
      if (!keys.good) throw new SignInUnavailable("The JWKS could not be fetched.", { cause: err });
      return fromGood(header, token);
    }
    keys.failedAt = undefined;
    return fromRemote(header, token);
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
  const clientId = typeof payload.client_id === "string" ? payload.client_id : undefined;
  return { userId: payload.sub, token, clientId, expiresAt: payload.exp };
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
  if (refused === "unavailable") return new ApiError(503, "sign-in-unavailable", signInUnavailable);
  const invalid = refused === "invalid";
  const message = invalid ? signInInvalid : signInRequired;
  return new ApiError(401, "sign-in-required", message, {}, { "www-authenticate": challenge(env, invalid) });
}

export const cookAccess: MiddlewareHandler<ApiEnv> = async (c, next) => {
  const access = await authenticate(c.req.header("authorization"), c.env, true);
  if (!("cook" in access)) throw refusal(c.env, access.refused);
  c.set("cook", access.cook);
  return next();
};

// A public read takes an optional sign-in. With a live one it reads as the cook; while sign-in is
// unavailable it reads as anyone, since reading still works. A token that is not valid is refused.
export async function readerCook(c: Context<ApiEnv>): Promise<Cook | undefined> {
  const authorization = c.req.header("authorization");
  if (authorization === undefined) return undefined;
  const access = await authenticate(authorization, c.env, true);
  if ("cook" in access) return access.cook;
  if (access.refused === "unavailable") return undefined;
  throw refusal(c.env, access.refused);
}

export const readerToken = async (c: Context<ApiEnv>) => (await readerCook(c))?.token;

type AccessRoute = { method: string; path: string; "x-access": string; "x-effect": string };

// Puts the sign-in check in front of every route marked x-access cook: the token, and Supabase's word
// that its session is still live, for reads too, so a revoked assistant stops at once.
// Refusals are ApiErrors for the app's onError. Call it before the routes are added.
export function addCookAccess(app: OpenAPIHono<ApiEnv>, routes: AccessRoute[]): OpenAPIHono<ApiEnv> {
  for (const route of routes.filter((candidate) => candidate["x-access"] === "cook")) {
    app.on(route.method.toUpperCase(), route.path.replace(/\{(\w+)\}/g, ":$1"), cookAccess);
  }
  return app;
}
