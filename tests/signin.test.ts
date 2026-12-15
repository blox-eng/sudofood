import { env } from "cloudflare:workers";
import { afterAll, describe, expect, inject, it, vi } from "vitest";
import { emailHmac } from "../src/auth/session.ts";
import { authenticate } from "../src/auth/verify.ts";
import worker from "../src/index.ts";

const fixture = inject("auth");
const admin = { apikey: fixture.secretKey, "content-type": "application/json" };
const origin = "http://localhost:8787";
const resource = `${origin}/mcp`;
const run = crypto.randomUUID().slice(0, 8);
let emails = 0;
const newEmail = () => {
  const email = `signin-${run}-${++emails}@example.test`;
  usedEmails.add(email);
  return email;
};

const words = {
  person: "Confirm you&#39;re a person, then send again.",
  wrongCode: "That code is wrong or expired. Send a new one.",
  tooMany: "Too many wrong codes. Try again in an hour.",
  taken: "That handle is taken.",
};
// Cloudflare's documented test secret that fails every token, and the dummy token its test keys take.
const alwaysFail = "2x0000000000000000000000000000000AA";
const dummyToken = "XXXX.DUMMY.TOKEN.XXXX";

type Options = { cookie?: string; from?: string; overrides?: Partial<Env> };

async function call(path: string, init: RequestInit = {}, overrides: Partial<Env> = {}): Promise<Response> {
  return worker.fetch(new Request(new URL(path, origin), init), { ...env, ...overrides });
}

const page = (path: string, cookie?: string) => call(path, cookie ? { headers: { cookie } } : {});

function post(path: string, fields: Record<string, string> | [string, string][], { cookie, from = origin, overrides }: Options = {}) {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", origin: from };
  if (cookie) headers.cookie = cookie;
  return call(path, { method: "POST", headers, body: new URLSearchParams(fields) }, overrides);
}

function cookiesOf(res: Response, jar = ""): string {
  const map = new Map(jar.split("; ").filter(Boolean).map((pair) => pair.split(/=(.*)/s).slice(0, 2) as [string, string]));
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const [name, value] = pair!.split(/=(.*)/s) as [string, string];
    if (value === "") map.delete(name);
    else map.set(name, value);
  }
  return [...map].map(([name, value]) => `${name}=${value}`).join("; ");
}

async function codeFor(email: string): Promise<string> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const found = (await (await fetch(`${fixture.mailUrl}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`)).json()) as any;
    const latest = found.messages?.[0];
    if (latest) {
      const message = (await (await fetch(`${fixture.mailUrl}/api/v1/message/${latest.ID}`)).json()) as any;
      const code = /\b(\d{6})\b/.exec(message.Text)?.[1];
      if (code) return code;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("No code arrived in the mail catcher.");
}

async function mailCount(email: string): Promise<number> {
  const found = (await (await fetch(`${fixture.mailUrl}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`)).json()) as any;
  return found.messages_count ?? found.messages?.length ?? 0;
}

const sendCode = (email: string, next = "", overrides?: Partial<Env>) =>
  post("/auth/sign-in", { email, next, "cf-turnstile-response": dummyToken }, { overrides });

const enterCode = (email: string, code: string, next = "", overrides?: Partial<Env>) =>
  post("/auth/code", { email, code, next, "cf-turnstile-response": dummyToken }, { overrides });

// A cook signed in with an email code: the session cookies and where the Worker sent them.
async function signIn(email = newEmail(), next = ""): Promise<{ cookie: string; location: string; email: string }> {
  expect((await sendCode(email, next)).status).toBe(200);
  const res = await enterCode(email, await codeFor(email), next);
  expect(res.status).toBe(303);
  return { cookie: cookiesOf(res), location: res.headers.get("location")!, email };
}

async function signInWithHandle(): Promise<{ cookie: string; handle: string; email: string }> {
  const { cookie, email } = await signIn();
  const handle = `cook_${crypto.randomUUID().slice(0, 8)}`;
  expect((await post("/auth/handle", { handle, next: "" }, { cookie })).status).toBe(303);
  return { cookie, handle, email };
}

const restUrl = fixture.issuer.replace("/auth/v1", "/rest/v1");
const usedEmails = new Set<string>();

afterAll(async () => {
  for (const email of usedEmails) {
    const key = await emailHmac(env, email.toLowerCase());
    await fetch(`${restUrl}/signin_failures?email_hmac=eq.${key}`, { method: "DELETE", headers: admin });
  }
  const { users } = (await (await fetch(`${fixture.issuer}/admin/users?per_page=1000`, { headers: admin })).json()) as any;
  for (const user of users.filter((u: any) => u.email?.startsWith(`signin-${run}-`) || u.email?.startsWith(`pw-${run}-`))) {
    await fetch(`${fixture.issuer}/admin/users/${user.id}`, { method: "DELETE", headers: admin });
  }
});

describe("sending a sign-in code", () => {
  it("asks for the Turnstile check when the form has no token, keeps the email and sends nothing", async () => {
    const email = newEmail();
    const res = await post("/auth/sign-in", { email, next: "" });

    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain(words.person);
    expect(html).toContain(`value="${email}"`);
    expect(await mailCount(email)).toBe(0);
  });

  it("is refused by Supabase when a script asks it straight for a code with no captcha token", async () => {
    const email = newEmail();
    const res = await fetch(`${fixture.issuer}/otp`, {
      method: "POST",
      headers: { apikey: fixture.publishableKey, "content-type": "application/json" },
      body: JSON.stringify({ email, create_user: true }),
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error_code: string }).error_code).toBe("captcha_failed");
    expect(await mailCount(email)).toBe(0);
  });

  it("passes the cook's Turnstile token to Supabase as its captcha token, and does not redeem it first", async () => {
    const real = globalThis.fetch;
    const otpBodies: unknown[] = [];
    const siteverify: string[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/auth/v1/otp")) otpBodies.push(JSON.parse(String(init?.body)));
      if (url.hostname === "challenges.cloudflare.com") siteverify.push(url.href);
      return real(input, init);
    });
    const email = newEmail();
    const res = await sendCode(email);
    spy.mockRestore();

    expect(res.status).toBe(200);
    await res.body?.cancel();
    expect(otpBodies).toEqual([{ email, create_user: true, gotrue_meta_security: { captcha_token: dummyToken } }]);
    expect(siteverify).toEqual([]);
  });

  it("asks for the Turnstile check again when Supabase's captcha refuses the token, and sends nothing", async () => {
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/auth/v1/otp")) {
        return Response.json({ code: 400, error_code: "captcha_failed", msg: "captcha protection: request disallowed" }, { status: 400 });
      }
      return real(input, init);
    });
    const email = newEmail();
    const res = await sendCode(email);
    spy.mockRestore();

    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain(words.person);
    expect(html).toContain(`value="${email}"`);
    expect(await mailCount(email)).toBe(0);
  });

  it("shows the sign-in widget, whose tokens only Supabase's captcha takes, apart from every other form's", async () => {
    expect(env.TURNSTILE_SIGNIN_SITE_KEY).toBeTruthy();
    expect(env.TURNSTILE_SIGNIN_SITE_KEY).not.toBe(env.TURNSTILE_SITE_KEY);
    const html = await (await page("/auth/sign-in")).text();
    expect(html).toContain(`data-sitekey="${env.TURNSTILE_SIGNIN_SITE_KEY}"`);
    expect(html).not.toContain(env.TURNSTILE_SITE_KEY);
  });

  it("sends a 6-digit code and asks for it, on a code form with the Worker's own widget", async () => {
    const email = newEmail();
    const res = await sendCode(email);

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('name="code"');
    // Supabase's captcha does not cover the code check, so the Worker checks this widget's token.
    expect(html).toContain(`data-sitekey="${env.TURNSTILE_SITE_KEY}"`);
    expect(html).not.toContain(env.TURNSTILE_SIGNIN_SITE_KEY);
    expect(await codeFor(email)).toMatch(/^\d{6}$/);
  });

  it("shows 'Sending…' on the button while it waits", async () => {
    const res = await page("/auth/sign-in");
    expect(res.headers.get("content-security-policy")).toContain("form-action 'self';");
    expect(await res.text()).toContain('data-busy="Sending…"');
  });

  it("refuses a POST from another site", async () => {
    const res = await post("/auth/sign-in", { email: newEmail(), "cf-turnstile-response": dummyToken }, { from: "https://evil.example" });
    expect(res.status).toBe(403);
  });
});

async function attempts(email: string): Promise<number> {
  const key = await emailHmac(env, email.toLowerCase());
  return ((await (await fetch(`${restUrl}/signin_failures?select=at&email_hmac=eq.${key}`, { headers: admin })).json()) as unknown[]).length;
}

describe("signing in with a passkey", () => {
  const options = (body: unknown) =>
    call("/auth/passkey/sign-in/options", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) });

  it("passes the page's Turnstile token to Supabase as its captcha token", async () => {
    const real = globalThis.fetch;
    const bodies: unknown[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/auth/v1/passkeys/authentication/options")) bodies.push(JSON.parse(String(init?.body)));
      return real(input, init);
    });
    const res = await options({ captcha: dummyToken });
    spy.mockRestore();

    expect(res.status).toBe(200);
    expect(((await res.json()) as { challenge_id?: string }).challenge_id).toBeTruthy();
    expect(bodies).toEqual([{ gotrue_meta_security: { captcha_token: dummyToken } }]);
  });

  it("asks for the Turnstile check when the page sends no token", async () => {
    const res = await options({});
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toBe("Confirm you're a person, then send again.");
  });
});

describe("entering the code", () => {
  it("asks for the Turnstile check on the code form too, keeps the email and counts nothing", async () => {
    const email = newEmail();
    await sendCode(email);
    for (const res of [
      await post("/auth/code", { email, code: "000000", next: "" }),
      await enterCode(email, "000000", "", { TURNSTILE_SECRET: alwaysFail }),
    ]) {
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(html).toContain(words.person);
      expect(html).toContain(`value="${email}"`);
    }
    expect(await attempts(email)).toBe(0);
  });

  it("lets at most five of 30 wrong codes sent at once reach the code check", async () => {
    const email = newEmail();
    await sendCode(email);
    const answers = await Promise.all(Array.from({ length: 30 }, () => enterCode(email, "000000", "")));
    const checked = answers.filter((res) => res.status === 400).length;
    const refused = answers.filter((res) => res.status === 429).length;

    expect(checked).toBeLessThanOrEqual(5);
    expect(checked + refused).toBe(30);
  });

  it("says a wrong code is wrong or expired", async () => {
    const email = newEmail();
    await sendCode(email);
    const res = await enterCode(email, "000000", "");

    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain(words.wrongCode);
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("stops the sixth wrong code for one email within the hour the code works, even before a right one", async () => {
    const email = newEmail();
    await sendCode(email);
    const code = await codeFor(email);
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) {
      expect(await (await enterCode(email, wrong, "")).text()).toContain(words.wrongCode);
    }

    const sixth = await enterCode(email.toUpperCase(), wrong, "");
    expect(sixth.status).toBe(429);
    expect(await sixth.text()).toContain(words.tooMany);
    const right = await enterCode(email, code, "");
    expect(right.status).toBe(429);
    expect(right.headers.getSetCookie()).toEqual([]);
  });

  it("counts wrong codes from earlier in the hour: five 30 minutes ago stop the sixth", async () => {
    const email = newEmail();
    const key = await emailHmac(env, email);
    const at = new Date(Date.now() - 30 * 60_000).toISOString();
    const seeded = await fetch(`${restUrl}/signin_failures`, { method: "POST", headers: admin, body: JSON.stringify(Array.from({ length: 5 }, () => ({ email_hmac: key, at }))) });
    expect(seeded.status).toBe(201);
    await sendCode(email);
    const code = await codeFor(email);

    const sixth = await enterCode(email, code === "000000" ? "111111" : "000000", "");
    expect(sixth.status).toBe(429);
    expect(await sixth.text()).toContain(words.tooMany);
  });

  it("counts wrong codes by an HMAC of the email, never the email", async () => {
    const email = newEmail();
    await sendCode(email);
    await enterCode(email, "000000", "");

    const res = await fetch(`${restUrl}/signin_failures?select=*`, { headers: admin });
    const rows = (await res.json()) as Record<string, unknown>[];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(JSON.stringify(row)).not.toContain("@");
      expect(row.email_hmac).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("signs the cook in with secure, HttpOnly, SameSite=Lax cookies and asks a new cook for a handle", async () => {
    const email = newEmail();
    await sendCode(email);
    const res = await enterCode(email, await codeFor(email), "/auth/account");

    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/auth/handle?next=%2Fauth%2Faccount");
    const cookies = res.headers.getSetCookie();
    expect(cookies.length).toBeGreaterThan(0);
    for (const cookie of cookies) {
      expect(cookie).toMatch(/^__Host-/);
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("Secure");
      expect(cookie).toContain("SameSite=Lax");
      expect(cookie).toContain("Path=/");
    }
  });
});

describe("a redirect after sign-in", () => {
  for (const next of ["https://evil.example/", "//evil.example/", "/\\evil.example", "javascript:alert(1)", "http://localhost:8787@evil.example/"]) {
    it(`never leaves sudo.food for ${next}`, async () => {
      const form = await (await page(`/auth/sign-in?next=${encodeURIComponent(next)}`)).text();
      expect(form).not.toContain("evil.example");
      expect(form).not.toContain("javascript:");

      const { cookie } = await signInWithHandle();
      const res = await post("/auth/handle", { handle: `x${crypto.randomUUID().slice(0, 8)}`, next }, { cookie });
      expect(res.headers.get("location")).toBe("/auth/account");
    });
  }

  it("keeps a sudo.food path", async () => {
    const next = "/auth/consent?authorization_id=abc";
    const { location } = await signIn(newEmail(), next);
    expect(location).toBe(`/auth/handle?next=${encodeURIComponent(next)}`);
  });
});

describe("picking a handle", () => {
  it("says a taken handle is taken and keeps the form", async () => {
    const { handle } = await signInWithHandle();
    const { cookie } = await signIn();

    const res = await post("/auth/handle", { handle: handle.toUpperCase(), next: "" }, { cookie });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain(words.taken);
    expect(html).toContain(`value="${handle.toUpperCase()}"`);
  });

  it("stops handle changes past the day's limit in the account's words", async () => {
    const { cookie } = await signInWithHandle();
    const limit = fixture.limits.limit_handle_per_day!;
    for (let i = 0; i < limit; i++) {
      expect((await post("/auth/handle", { handle: `cook_${crypto.randomUUID().slice(0, 8)}`, next: "" }, { cookie })).status).toBe(303);
    }
    const res = await post("/auth/handle", { handle: `cook_${crypto.randomUUID().slice(0, 8)}`, next: "" }, { cookie });
    expect(res.status).toBe(429);
    expect(await res.text()).toContain("You&#39;ve reached today&#39;s limit for your account. Try again tomorrow.");
  });

  it("asks for sign-in first", async () => {
    const res = await page("/auth/handle");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/auth/sign-in?next=%2Fauth%2Fhandle");
  });
});

describe("passwords", () => {
  const auth = fixture.issuer;
  const publicHeaders = { "content-type": "application/json" };

  it("never sign anyone in: a password sign-up gets no session and the password grant fails", async () => {
    const email = `pw-${run}-1@example.test`;
    const password = "correct horse battery staple";
    // Each call carries a captcha token Supabase takes, so only the password rule can refuse it.
    const captcha = { gotrue_meta_security: { captcha_token: dummyToken } };
    const signup = (await (await fetch(`${auth}/signup`, { method: "POST", headers: publicHeaders, body: JSON.stringify({ email, password, ...captcha }) })).json()) as any;
    expect(signup.access_token).toBeUndefined();

    await fetch(`${auth}/admin/users`, {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ email: `pw-${run}-2@example.test`, password, email_confirm: true }),
    });
    for (const who of [email, `pw-${run}-2@example.test`]) {
      const grant = await fetch(`${auth}/token?grant_type=password`, { method: "POST", headers: publicHeaders, body: JSON.stringify({ email: who, password, ...captcha }) });
      expect(grant.status, who).toBe(400);
    }
  });

  it("cannot be set by a signed-in cook", async () => {
    const { cookie } = await signIn();
    const token = /__Host-sf_access=([^;]+)/.exec(cookie)![1]!;
    const res = await fetch(`${auth}/user`, {
      method: "PUT",
      headers: { ...publicHeaders, authorization: `Bearer ${token}` },
      body: JSON.stringify({ password: "correct horse battery staple" }),
    });
    expect(res.ok).toBe(false);
  });
});

// An assistant: registers itself, sends the cook to authorize with PKCE, and trades the code for a token.
async function assistant(name = "Test Assistant", redirectUri = "http://127.0.0.1:9/callback") {
  const registered = await fetch(`${fixture.issuer}/oauth/clients/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [redirectUri], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  });
  expect(registered.status).toBe(201);
  const { client_id: clientId } = (await registered.json()) as { client_id: string };

  const verifier = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/[+/=]/g, "x");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  async function authorize(): Promise<string> {
    const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", state: "st", resource });
    const res = await fetch(`${fixture.issuer}/oauth/authorize?${query}`, { redirect: "manual" });
    const location = new URL(res.headers.get("location")!);
    expect(`${location.origin}${location.pathname}`).toBe(`${origin}/auth/consent`);
    return location.searchParams.get("authorization_id")!;
  }

  async function token(code: string): Promise<{ access_token: string }> {
    const res = await fetch(`${fixture.issuer}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { access_token: string };
  }

  return { clientId, name, redirectUri, authorize, token };
}

const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";

describe("the consent page", () => {
  it("sends a cook who is not signed in to sign in first, and back", async () => {
    const client = await assistant();
    const id = await client.authorize();
    const res = await page(`/auth/consent?authorization_id=${id}`);

    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/auth/sign-in?next=${encodeURIComponent(`/auth/consent?authorization_id=${id}`)}`);
  });

  it("names the assistant, and its approval gives a token for the MCP resource that /me takes", async () => {
    const { cookie, handle, email } = await signInWithHandle();
    const client = await assistant("Kitchen Helper");
    const id = await client.authorize();

    const shown = await page(`/auth/consent?authorization_id=${id}`, cookie);
    expect(shown.status).toBe(200);
    const csp = shown.headers.get("content-security-policy");
    expect(csp).toContain("frame-ancestors 'none'");
    // The approval redirects to the assistant, so the form may post there and no further.
    expect(csp).toContain("form-action 'self' http://127.0.0.1:9;");
    const html = await shown.text();
    expect(html).toContain("Kitchen Helper wants to cook with your sudo.food account.");
    expect(html).toContain("It can read your handle, your email address and your cooks, and log cooks as you.");
    expect(html).toContain("It will send you back to 127.0.0.1:9.");
    expect(html).toContain("This assistant registered itself. sudo.food has not checked it.");
    expect(html).not.toContain(email);

    const approved = await post("/auth/consent", { authorization_id: id, csrf: csrfOf(html), decision: "approve" }, { cookie });
    expect(approved.status).toBe(303);
    const back = new URL(approved.headers.get("location")!);
    expect(`${back.origin}${back.pathname}`).toBe(client.redirectUri);
    expect(back.searchParams.get("state")).toBe("st");

    const { access_token } = await client.token(back.searchParams.get("code")!);
    const claims = JSON.parse(atob(access_token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
    expect(claims.aud).toBe(resource);
    expect(claims.client_id).toBe(client.clientId);
    // The assistant's token carries no email or phone; the cook's own session still does.
    expect(JSON.stringify(claims)).not.toContain(email);
    expect(claims.email ?? "").toBe("");
    expect(claims.phone ?? "").toBe("");
    expect(claims.user_metadata?.email).toBeUndefined();
    const own = /__Host-sf_access=([^;]+)/.exec(cookie)![1]!;
    expect(JSON.parse(atob(own.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).email).toBe(email);

    const me = await call("http://api.localhost:8787/me", { headers: { authorization: `Bearer ${access_token}` } });
    expect(me.status).toBe(200);
    const answer = await me.json();
    expect(answer).toEqual({ id: claims.sub, handle, level: 0, score: 0, next_score: 3, next: "3 more 👍 to level 1", limitless: false });
    expect(JSON.stringify(answer)).not.toContain(email);
  });

  it("names a known assistant's host without the unchecked line", async () => {
    const { cookie } = await signInWithHandle();
    const client = await assistant("Claude", "https://claude.ai/api/mcp/auth_callback");
    const html = await (await page(`/auth/consent?authorization_id=${await client.authorize()}`, cookie)).text();

    expect(html).toContain("It will send you back to claude.ai.");
    expect(html).not.toContain("registered itself");
  });

  it("returns access_denied to the assistant when the cook denies", async () => {
    const { cookie } = await signInWithHandle();
    const client = await assistant();
    const id = await client.authorize();
    const html = await (await page(`/auth/consent?authorization_id=${id}`, cookie)).text();

    const denied = await post("/auth/consent", { authorization_id: id, csrf: csrfOf(html), decision: "deny" }, { cookie });
    expect(denied.status).toBe(303);
    const back = new URL(denied.headers.get("location")!);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("code")).toBeNull();
  });

  it("does not approve without the form's token, or with a token for another request", async () => {
    const { cookie } = await signInWithHandle();
    const client = await assistant();
    const first = await client.authorize();
    const second = await client.authorize();
    const firstCsrf = csrfOf(await (await page(`/auth/consent?authorization_id=${first}`, cookie)).text());
    const secondHtml = await (await page(`/auth/consent?authorization_id=${second}`, cookie)).text();

    for (const csrf of ["", "forged", firstCsrf]) {
      const res = await post("/auth/consent", { authorization_id: second, csrf, decision: "approve" }, { cookie });
      expect(res.status, csrf).toBe(403);
    }
    // A GET never approves.
    expect((await page(`/auth/consent?authorization_id=${second}&decision=approve`, cookie)).status).toBe(200);
    // The request is still open: the right token approves it now.
    const res = await post("/auth/consent", { authorization_id: second, csrf: csrfOf(secondHtml), decision: "approve" }, { cookie });
    expect(new URL(res.headers.get("location")!).searchParams.get("code")).toBeTruthy();
  });

  it("refuses another cook's authorization request", async () => {
    const owner = await signInWithHandle();
    const other = await signInWithHandle();
    const client = await assistant();
    const id = await client.authorize();
    const ownerHtml = await (await page(`/auth/consent?authorization_id=${id}`, owner.cookie)).text();

    const shown = await page(`/auth/consent?authorization_id=${id}`, other.cookie);
    expect(shown.status).toBe(404);
    expect(await shown.text()).not.toContain("wants to cook");

    // Even with the owner's form token, the other cook's session cannot answer it.
    const res = await post("/auth/consent", { authorization_id: id, csrf: csrfOf(ownerHtml), decision: "approve" }, { cookie: other.cookie });
    expect(res.status).toBe(403);
  });

  it("refuses a POST from another site", async () => {
    const { cookie } = await signInWithHandle();
    const client = await assistant();
    const id = await client.authorize();
    const html = await (await page(`/auth/consent?authorization_id=${id}`, cookie)).text();
    const res = await post("/auth/consent", { authorization_id: id, csrf: csrfOf(html), decision: "approve" }, { cookie, from: "https://evil.example" });
    expect(res.status).toBe(403);
  });
});

describe("the account page", () => {
  it("lists connected assistants, and revoking one makes its next write fail", async () => {
    const { cookie, email, handle } = await signInWithHandle();
    const client = await assistant("Revocable Helper");
    const id = await client.authorize();
    const consent = await (await page(`/auth/consent?authorization_id=${id}`, cookie)).text();
    const approved = await post("/auth/consent", { authorization_id: id, csrf: csrfOf(consent), decision: "approve" }, { cookie });
    const { access_token } = await client.token(new URL(approved.headers.get("location")!).searchParams.get("code")!);
    const write = () => authenticate(`Bearer ${access_token}`, env, true);
    expect(await write()).toHaveProperty("cook");
    const direct = { apikey: fixture.publishableKey, authorization: `Bearer ${access_token}`, "content-type": "application/json" };
    expect(await (await fetch(`${restUrl}/profiles?select=handle`, { headers: direct })).json()).toEqual([{ handle }]);

    const account = await page("/auth/account", cookie);
    expect(account.status).toBe(200);
    const html = await account.text();
    expect(html).toContain("Revocable Helper");
    expect(html).not.toContain(email);

    const revoked = await post("/auth/account/revoke", { client_id: client.clientId, csrf: csrfOf(html) }, { cookie });
    expect(revoked.status).toBe(303);
    expect(await write()).toEqual({ refused: "invalid" });

    // Reads stop too, through the Worker and straight at the database.
    const me = await call("http://api.localhost:8787/me", { headers: { authorization: `Bearer ${access_token}` } });
    expect(me.status).toBe(401);
    expect(await (await fetch(`${restUrl}/profiles?select=handle`, { headers: direct })).json()).toEqual([]);
    await fetch(`${restUrl}/profiles`, { method: "PATCH", headers: direct, body: JSON.stringify({ handle: `x${crypto.randomUUID().slice(0, 8)}` }) });
    expect(await (await fetch(`${restUrl}/profiles?select=handle&handle=eq.${handle}`, { headers: admin })).json()).toHaveLength(1);
    expect(await (await page("/auth/account", cookie)).text()).not.toContain("Revocable Helper");
  });

  it("refuses a revoke without the form's token", async () => {
    const { cookie } = await signInWithHandle();
    const res = await post("/auth/account/revoke", { client_id: crypto.randomUUID(), csrf: "forged" }, { cookie });
    expect(res.status).toBe(403);
  });

  const ticked = (html: string, name: string) => [...html.matchAll(new RegExp(`name="${name}" value="([^"]+)" checked`, "g"))].map((m) => m[1]).sort();
  const updatedAt = (html: string) => /name="updated_at" value="([^"]*)"/.exec(html)?.[1] ?? "missing";
  const kitchenForm = (html: string, equipment: string[], avoided: string[], since = updatedAt(html)): [string, string][] => [
    ["csrf", csrfOf(html)],
    ["updated_at", since],
    ...equipment.map((id): [string, string] => ["equipment_ids", id]),
    ...avoided.map((id): [string, string] => ["avoided_technique_ids", id]),
  ];

  it("shows the cook's kitchen and saves an edit, with no Turnstile", async () => {
    const { cookie } = await signInWithHandle();
    const empty = await (await page("/auth/account", cookie)).text();
    expect(empty).toContain("No kitchen saved yet.");
    expect(empty).toContain('value="meat-thermometer"');
    const form = /<form method="post" action="\/auth\/account\/kitchen">[\s\S]*?<\/form>/.exec(empty)?.[0] ?? "";
    expect(form).toContain("Save kitchen");
    expect(form).not.toContain("cf-turnstile");
    expect(empty).not.toContain("data-sitekey");

    const saved = await post("/auth/account/kitchen", kitchenForm(empty, ["oven", "cast-iron-pan"], ["deep-fry"]), { cookie });
    expect(saved.status).toBe(303);
    expect(saved.headers.get("location")).toBe("/auth/account");
    const first = await (await page("/auth/account", cookie)).text();
    expect(ticked(first, "equipment_ids")).toEqual(["cast-iron-pan", "oven"]);
    expect(ticked(first, "avoided_technique_ids")).toEqual(["deep-fry"]);

    // "I bought a probe thermometer."
    const edited = await post("/auth/account/kitchen", kitchenForm(first, ["oven", "cast-iron-pan", "meat-thermometer"], []), { cookie });
    expect(edited.status).toBe(303);
    const second = await (await page("/auth/account", cookie)).text();
    expect(ticked(second, "equipment_ids")).toEqual(["cast-iron-pan", "meat-thermometer", "oven"]);
    expect(ticked(second, "avoided_technique_ids")).toEqual([]);
  });

  it("refuses a kitchen form from a page opened before the kitchen changed, and keeps the change", async () => {
    const { cookie } = await signInWithHandle();
    const opened = await (await page("/auth/account", cookie)).text();
    expect((await post("/auth/account/kitchen", kitchenForm(opened, ["oven"], []), { cookie })).status).toBe(303);
    const read = await (await page("/auth/account", cookie)).text();
    expect((await post("/auth/account/kitchen", kitchenForm(read, ["oven", "grill"], []), { cookie })).status).toBe(303);

    for (const stale of [read, opened]) {
      const res = await post("/auth/account/kitchen", kitchenForm(stale, ["frying-pan"], []), { cookie });
      expect(res.status).toBe(409);
      expect(await res.text()).toContain("Your kitchen changed since you opened this page.");
    }
    expect(ticked(await (await page("/auth/account", cookie)).text(), "equipment_ids")).toEqual(["grill", "oven"]);
  });

  it("refuses a kitchen form without the form's token, without sign-in, or with an id the catalog lacks", async () => {
    const { cookie } = await signInWithHandle();
    const html = await (await page("/auth/account", cookie)).text();
    expect((await post("/auth/account/kitchen", [["csrf", "forged"], ["updated_at", ""], ["equipment_ids", "oven"]], { cookie })).status).toBe(403);
    expect((await post("/auth/account/kitchen", kitchenForm(html, ["oven"], []))).status).toBe(403);

    const unknown = await post("/auth/account/kitchen", kitchenForm(html, ["<b>laser</b>"], []), { cookie });
    expect(unknown.status).toBe(400);
    expect(await unknown.text()).not.toContain("<b>laser</b>");
    expect(await (await page("/auth/account", cookie)).text()).toContain("No kitchen saved yet.");
  });

  it("refuses a kitchen form from another origin, with another cook's token, or with another form's token", async () => {
    const { cookie } = await signInWithHandle();
    const html = await (await page("/auth/account", cookie)).text();
    const fromElsewhere = await post("/auth/account/kitchen", kitchenForm(html, ["oven"], []), { cookie, from: "https://evil.example" });
    expect(fromElsewhere.status).toBe(403);

    const other = await signInWithHandle();
    const othersPage = await (await page("/auth/account", other.cookie)).text();
    expect(csrfOf(othersPage)).not.toBe(csrfOf(html));
    const othersToken = await post("/auth/account/kitchen", kitchenForm(othersPage, ["oven"], [], updatedAt(html)), { cookie });
    expect(othersToken.status).toBe(403);

    const client = await assistant("Kitchen Bystander");
    const consent = await (await page(`/auth/consent?authorization_id=${await client.authorize()}`, cookie)).text();
    expect(csrfOf(consent)).not.toBe("");
    const consentToken = await post("/auth/account/kitchen", [["csrf", csrfOf(consent)], ["updated_at", updatedAt(html)], ["equipment_ids", "oven"]], { cookie });
    expect(consentToken.status).toBe(403);

    expect(await (await page("/auth/account", cookie)).text()).toContain("No kitchen saved yet.");
  });

  it("asks for sign-in first", async () => {
    const res = await page("/auth/account");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/auth/sign-in?next=%2Fauth%2Faccount");
  });
});
