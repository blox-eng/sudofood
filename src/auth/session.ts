// The cook's first-party Supabase session on sudo.food's own pages, kept in two cookies, and the
// calls to Supabase Auth those pages make with it. Assistants never see these cookies.
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { readAuthConfig, readConfig } from "../config.ts";
import { db } from "../store/db.ts";
import { SignInUnavailable, TokenRefused, verifyToken } from "./verify.ts";

export type PageEnv = { Bindings: Env };
export type PageContext = Context<PageEnv>;
export type Session = { userId: string; token: string };

const accessCookie = "sf_access";
const refreshCookie = "sf_refresh";
const cookieOptions = { prefix: "host", httpOnly: true, secure: true, sameSite: "Lax", path: "/" } as const;
const thirtyDays = 30 * 24 * 60 * 60;

type Tokens = { access_token: string; refresh_token: string };

// Supabase Auth, as the cook's browser would call it, with the cook's token when there is one.
export function auth(env: Env, path: string, init: { method?: string; token?: string; body?: unknown } = {}): Promise<Response> {
  const { issuer, apiKey } = readAuthConfig(env);
  const headers: Record<string, string> = { accept: "application/json" };
  if (apiKey) headers.apikey = apiKey;
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  return fetch(`${issuer}${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

// The cook a page request comes from, by the session cookie's signature alone, with no call to
// Supabase: it only keys the per-minute limits. A missing, expired or bad token is no cook.
export async function cookieCook(c: PageContext): Promise<string | undefined> {
  const token = getCookie(c, accessCookie, "host");
  if (!token) return undefined;
  try {
    return (await verifyToken(token, { ...readAuthConfig(c.env), resource: "authenticated" })).userId;
  } catch (err) {
    if (err instanceof TokenRefused || err instanceof SignInUnavailable) return undefined;
    throw err;
  }
}

export function startSession<E extends PageEnv>(c: Context<E>, tokens: Tokens): void {
  setCookie(c, accessCookie, tokens.access_token, { ...cookieOptions, maxAge: thirtyDays });
  setCookie(c, refreshCookie, tokens.refresh_token, { ...cookieOptions, maxAge: thirtyDays });
}

export function endSession<E extends PageEnv>(c: Context<E>): void {
  deleteCookie(c, accessCookie, cookieOptions);
  deleteCookie(c, refreshCookie, cookieOptions);
}

// Where the sign-in started (an assistant's approval page), so the email link returns there. It is a
// path on sudo.food (safeNext), read only by /auth pages, for the hour the link works.
const pendingCookie = "sudofood_pending";
// Ties the email link to the browser that asked for it: a random nonce and an HMAC of the nonce and
// the email. It names no email, and only the Worker's secret makes or checks one.
const bindingCookie = "sudofood_signin";
const bindingShape = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;
const signInPath = { httpOnly: true, secure: true, sameSite: "Lax", path: "/auth" } as const;
const signInOptions = { ...signInPath, maxAge: 60 * 60 };

export type Binding = { nonce: string; mac: string };
const bindingParts = (nonce: string, email: string) => ["signin-link", nonce, email.toLowerCase()];

// Called when the mail goes out: every sign-in, from an assistant or not.
export async function rememberSignIn(c: PageContext, email: string, next: string): Promise<void> {
  const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(16)).buffer);
  setCookie(c, bindingCookie, `${nonce}.${await sign(c.env, bindingParts(nonce, email))}`, signInOptions);
  setCookie(c, pendingCookie, next, signInOptions);
}

export function pendingNext(c: PageContext): string | undefined {
  return getCookie(c, pendingCookie);
}

export function signInBinding(c: PageContext): Binding | undefined {
  const match = bindingShape.exec(getCookie(c, bindingCookie) ?? "");
  return match ? { nonce: match[1]!, mac: match[2]! } : undefined;
}

// Whether the browser's binding was made for this email.
export function boundTo(env: Env, binding: Binding, email: string): Promise<boolean> {
  return checkSigned(env, bindingParts(binding.nonce, email), binding.mac);
}

export function forgetSignIn(c: PageContext): void {
  if (getCookie(c, pendingCookie) !== undefined) deleteCookie(c, pendingCookie, signInPath);
  if (getCookie(c, bindingCookie) !== undefined) deleteCookie(c, bindingCookie, signInPath);
}

// Too busy or down: it says nothing about the session, so nobody is signed out for it.
const cannotSay = (res: Response) => res.status === 429 || res.status >= 500;

async function userId(env: Env, token: string): Promise<string | null> {
  const res = await auth(env, "/user", { token });
  if (!res.ok) {
    await res.body?.cancel();
    if (cannotSay(res)) throw new Error(`Supabase Auth answered ${res.status} to /user.`);
    return null;
  }
  // Only the id; the email in this answer is never kept or shown.
  const { id } = (await res.json()) as { id?: unknown };
  return typeof id === "string" ? id : null;
}

// The signed-in cook, checked with Supabase on every request (getUser), so a signed-out or revoked
// session stops at once. An expired access token is refreshed once with the refresh cookie.
export async function currentSession<E extends PageEnv>(c: Context<E>): Promise<Session | null> {
  const token = getCookie(c, accessCookie, "host");
  if (token) {
    const id = await userId(c.env, token);
    if (id) return { userId: id, token };
  }

  const refresh = getCookie(c, refreshCookie, "host");
  if (!refresh) return null;
  const res = await auth(c.env, "/token?grant_type=refresh_token", { body: { refresh_token: refresh } });
  if (!res.ok) {
    await res.body?.cancel();
    if (cannotSay(res)) throw new Error(`Supabase Auth answered ${res.status} to a refresh.`);
    endSession(c);
    return null;
  }
  const tokens = (await res.json()) as Tokens & { user?: { id?: string } };
  startSession(c, tokens);
  const id = tokens.user?.id ?? (await userId(c.env, tokens.access_token));
  return id ? { userId: id, token: tokens.access_token } : null;
}

export async function handleOf(env: Env, session: Session): Promise<string | null> {
  const res = await db(env, session.token)("/profiles?select=handle");
  if (!res.ok) throw new Error(`profiles answered ${res.status}`);
  const rows = (await res.json()) as { handle: string }[];
  return rows[0]?.handle ?? null;
}

// Where to go after sign-in: a path on sudo.food, never another site. Anything else goes to the account.
export function safeNext(env: Env, next: unknown): string {
  const fallback = "/auth/account";
  if (typeof next !== "string" || !next.startsWith("/") || next.startsWith("//") || next.includes("\\")) return fallback;
  const { publicOrigin } = readConfig(env);
  const url = URL.parse(next, publicOrigin);
  if (!url || url.origin !== publicOrigin) return fallback;
  const path = `${url.pathname}${url.search}`;
  return path.startsWith("//") ? fallback : path;
}

async function hmacKey(env: Env): Promise<CryptoKey> {
  if (!env.AUTH_SECRET) throw new Error("AUTH_SECRET is not set.");
  return crypto.subtle.importKey("raw", new TextEncoder().encode(env.AUTH_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

const message = (parts: string[]) => new TextEncoder().encode(parts.join("\n"));

function toBase64Url(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
}

// A form token tied to the cook and to what the form acts on (an authorization request, the account).
export function formToken(env: Env, purpose: string, session: Session, subject = ""): Promise<string> {
  return sign(env, [purpose, session.userId, subject]);
}

// An HMAC of the parts with the Worker's secret; the first part names what it is for.
export async function sign(env: Env, parts: string[]): Promise<string> {
  return toBase64Url(await crypto.subtle.sign("HMAC", await hmacKey(env), message(parts)));
}

export function checkFormToken(env: Env, purpose: string, session: Session, subject: string, token: unknown): Promise<boolean> {
  return checkSigned(env, [purpose, session.userId, subject], token);
}

// Whether the token is sign(env, parts). crypto.subtle.verify compares in constant time.
export async function checkSigned(env: Env, parts: string[], token: unknown): Promise<boolean> {
  const signature = typeof token === "string" ? fromBase64Url(token) : null;
  if (!signature) return false;
  return crypto.subtle.verify("HMAC", await hmacKey(env), signature, message(parts));
}

// Wrong codes are counted by this, so the email itself is never stored.
export async function emailHmac(env: Env, email: string): Promise<string> {
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(env), message(["signin-failure", email]));
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
