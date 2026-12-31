// Cooks on the local stack for the e2e tests, and the tokens their assistants hold.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, type Page } from "@playwright/test";
import { decodeJwt, decodeProtectedHeader, importJWK, type JWK, SignJWT } from "jose";

export const stack = JSON.parse(
  execFileSync("node_modules/.bin/supabase", ["status", "-o", "json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
) as { API_URL: string; DB_URL: string; SERVICE_ROLE_KEY: string; SECRET_KEY: string; PUBLISHABLE_KEY: string; MAILPIT_URL: string };
const authUrl = `${stack.API_URL}/auth/v1`;
const admin = { apikey: stack.SECRET_KEY, authorization: `Bearer ${stack.SERVICE_ROLE_KEY}`, "content-type": "application/json" };
const cookIds: string[] = [];

export async function call(url: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(url, init);
  const text = await res.text();
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${url} answered ${res.status}: ${text}`);
  return text ? JSON.parse(text) : undefined;
}

// A signed-in cook with a handle, holding the token an assistant gets: the stack's session, re-signed
// with aud = the MCP resource, as the access-token hook issues it (tests/auth-setup.ts does the same).
export async function assistantToken(resource: string): Promise<string> {
  const email = `site-${randomBytes(4).toString("hex")}@example.test`;
  const user = await call(`${authUrl}/admin/users`, { method: "POST", headers: admin, body: JSON.stringify({ email, email_confirm: true }) });
  cookIds.push(user.id);
  const link = await call(`${authUrl}/admin/generate_link`, { method: "POST", headers: admin, body: JSON.stringify({ type: "magiclink", email }) });
  const session = await call(`${authUrl}/verify`, {
    method: "POST",
    headers: { apikey: stack.PUBLISHABLE_KEY, "content-type": "application/json" },
    body: JSON.stringify({ type: "magiclink", token_hash: link.hashed_token }),
  });
  await call(`${stack.API_URL}/rest/v1/profiles`, {
    method: "POST",
    headers: { apikey: stack.PUBLISHABLE_KEY, authorization: `Bearer ${session.access_token}`, "content-type": "application/json" },
    body: JSON.stringify({ handle: `site_${randomBytes(3).toString("hex")}` }),
  });
  return forResource(session.access_token, resource);
}

// A browser session's token as the assistant of the same cook would hold it.
export async function forResource(session: string, resource: string): Promise<string> {
  const { kid, alg } = decodeProtectedHeader(session);
  const { key_ops, use, ext, ...jwk } = (JSON.parse(readFileSync("supabase/signing_keys.json", "utf8")) as JWK[]).find((key) => key.kid === kid)!;
  return new SignJWT({ ...decodeJwt(session), aud: resource })
    .setProtectedHeader({ alg: alg!, kid: kid!, typ: "JWT" })
    .sign(await importJWK(jwk, alg));
}

// The newest sign-in code in the stack's mail catcher.
export async function codeFor(address: string): Promise<string> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const found: any = await (await fetch(`${stack.MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:${address}`)}`)).json();
    const latest = found.messages?.[0];
    if (latest) {
      const message: any = await (await fetch(`${stack.MAILPIT_URL}/api/v1/message/${latest.ID}`)).json();
      const code = /\b(\d{6})\b/.exec(message.Text)?.[1];
      if (code) return code;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("No code arrived in the mail catcher.");
}

export async function turnstilePassed(page: Page) {
  await expect(page.locator('input[name="cf-turnstile-response"]')).not.toHaveValue("", { timeout: 20_000 });
}

export async function deleteCooks(): Promise<void> {
  for (const id of cookIds.splice(0)) await fetch(`${authUrl}/admin/users/${id}`, { method: "DELETE", headers: admin });
}
