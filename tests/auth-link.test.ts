import { env } from "cloudflare:workers";
import { afterAll, afterEach, describe, expect, inject, it, vi } from "vitest";
import { emailHmac } from "../src/auth/session.ts";
import worker from "../src/index.ts";

const fixture = inject("auth");
const admin = { apikey: fixture.secretKey, "content-type": "application/json" };
const origin = "http://localhost:8787";
const run = crypto.randomUUID().slice(0, 8);
let emails = 0;
const usedEmails: string[] = [];
const newEmail = () => {
  const email = `link-${run}-${++emails}@example.test`;
  usedEmails.push(email);
  return email;
};

const words = {
  linkUsed: "This link was used or is older than 1 hour. Send a new one.",
  elsewhere: "Signing in for Claude or ChatGPT, or on another device? Type the code from the same email in the window where you started.",
  notYours: "This link belongs to a sign-in started elsewhere. Type the code from your own email where you started.",
  network: "Too many requests from your network. Try again in a minute.",
};
// The dummy token Cloudflare's always-pass test keys take.
const dummyToken = "XXXX.DUMMY.TOKEN.XXXX";
const consent = "/auth/consent?authorization_id=abc";
const linkForm = '<form method="post" action="/auth/link"';

type Options = { cookie?: string; from?: string; address?: string };

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return worker.fetch(new Request(new URL(path, origin), init), env);
}

const page = (path: string, cookie?: string) => call(path, cookie ? { headers: { cookie } } : {});

function post(path: string, fields: Record<string, string>, { cookie, from = origin, address }: Options = {}) {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", origin: from };
  if (cookie) headers.cookie = cookie;
  if (address) headers["cf-connecting-ip"] = address;
  return call(path, { method: "POST", headers, body: new URLSearchParams(fields) });
}

const cookieNames = (res: Response) => res.headers.getSetCookie().map((line) => line.slice(0, line.indexOf("=")));
const sessionCookies = (res: Response) => cookieNames(res).filter((name) => name.includes("sf_access") || name.includes("sf_refresh"));

// The latest mail to the address: the link's token hash and the 6-digit code beside it.
async function mailFor(email: string): Promise<{ tokenHash: string; code: string; html: string }> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const found = (await (await fetch(`${fixture.mailUrl}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`)).json()) as any;
    const latest = found.messages?.[0];
    if (latest) {
      const message = (await (await fetch(`${fixture.mailUrl}/api/v1/message/${latest.ID}`)).json()) as any;
      const tokenHash = /\/auth\/link\?token_hash=([A-Za-z0-9_-]+)/.exec(message.HTML)?.[1];
      const code = /\b(\d{6})\b/.exec(message.Text)?.[1];
      if (!tokenHash || !code) throw new Error("The mail holds no link or no code.");
      return { tokenHash, code, html: message.HTML };
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("No mail arrived in the mail catcher.");
}

// Sends a sign-in mail through the sign-in page; answers the cookies it set (pending and binding), as
// a Cookie header.
async function sendLink(email: string, next = ""): Promise<string> {
  const res = await post("/auth/sign-in", { email, next, "cf-turnstile-response": dummyToken });
  expect(res.status).toBe(200);
  await res.body?.cancel();
  return res.headers
    .getSetCookie()
    .map((line) => line.split(";")[0]!)
    .join("; ");
}

// The jar with the pending cookie's raw value replaced.
const withPending = (jar: string, raw: string) =>
  jar
    .split("; ")
    .map((pair) => (pair.startsWith("sudofood_pending=") ? `sudofood_pending=${raw}` : pair))
    .join("; ");

const withoutBinding = (jar: string) =>
  jar
    .split("; ")
    .filter((pair) => !pair.startsWith("sudofood_signin="))
    .join("; ");

// Every call the Worker makes to Supabase Auth's /verify, while the rest still reach the stack.
function spyVerify(): unknown[] {
  const real = globalThis.fetch;
  const bodies: unknown[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith("/auth/v1/verify")) bodies.push(JSON.parse(String(init?.body ?? "null")));
    return real(input, init);
  });
  return bodies;
}

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  for (const email of usedEmails) {
    const key = await emailHmac(env, email);
    await fetch(`${fixture.issuer.replace("/auth/v1", "/rest/v1")}/signin_failures?email_hmac=eq.${key}`, { method: "DELETE", headers: admin });
  }
  const { users } = (await (await fetch(`${fixture.issuer}/admin/users?per_page=1000`, { headers: admin })).json()) as any;
  for (const user of users.filter((u: any) => u.email?.startsWith(`link-${run}-`))) {
    await fetch(`${fixture.issuer}/admin/users/${user.id}`, { method: "DELETE", headers: admin });
  }
});

describe("the sign-in link, against hostile input", () => {
  it("opening the link signs nobody in", async () => {
    const jar = await sendLink(newEmail());
    const verify = spyVerify();
    const res = await page("/auth/link?token_hash=x", jar);

    expect(res.status).toBe(200);
    expect(await res.text()).toContain(linkForm);
    expect(verify).toEqual([]);
    expect(sessionCookies(res)).toEqual([]);
    expect(res.headers.get("referrer-policy")).toBe("origin");
  });

  it("a link for another email, pressed where a sign-in for this email started, signs nobody in", async () => {
    const jar = await sendLink(newEmail(), consent);
    const attacker = newEmail();
    await sendLink(attacker);
    const { tokenHash } = await mailFor(attacker);

    const res = await post("/auth/link", { token_hash: tokenHash }, { cookie: jar });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(words.notYours);
    expect(sessionCookies(res)).toEqual([]);
    expect(res.headers.get("location")).toBeNull();
  });

  it("a sign-out that fails after a mismatched link is logged, and still signs nobody in", async () => {
    const jar = await sendLink(newEmail(), consent);
    const attacker = newEmail();
    await sendLink(attacker);
    const { tokenHash } = await mailFor(attacker);
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
      (input instanceof Request ? input.url : String(input)).includes("/logout") ? new Response("the auth server broke", { status: 500 }) : real(input, init),
    );
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await post("/auth/link", { token_hash: tokenHash }, { cookie: jar });
    expect(res.status).toBe(403);
    expect(sessionCookies(res)).toEqual([]);
    expect(logged.mock.calls.map(([message]) => String(message))).toContain("link: ending the mismatched link's session failed: 500");
    expect(JSON.stringify(logged.mock.calls)).not.toContain(attacker);
  });

  it("a forged binding cookie signs nobody in", async () => {
    const attacker = newEmail();
    await sendLink(attacker);
    const { tokenHash } = await mailFor(attacker);
    const forged = `sudofood_signin=${"n".repeat(22)}.${"A".repeat(43)}`;

    const res = await post("/auth/link", { token_hash: tokenHash }, { cookie: forged });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(words.notYours);
    expect(sessionCookies(res)).toEqual([]);
  });

  it("without the binding cookie the page has no button, and its POST signs nobody in", async () => {
    const email = newEmail();
    const jar = await sendLink(email);
    const { tokenHash } = await mailFor(email);

    for (const cookie of [undefined, withoutBinding(jar), "sudofood_signin=garbage"]) {
      const opened = await page(`/auth/link?token_hash=${tokenHash}`, cookie);
      expect(opened.status, cookie).toBe(200);
      const html = await opened.text();
      expect(html, cookie).toContain(words.elsewhere);
      expect(html, cookie).not.toContain(linkForm);
      expect(html, cookie).not.toContain(tokenHash);

      const verify = spyVerify();
      const pressed = await post("/auth/link", { token_hash: tokenHash }, { cookie });
      expect(pressed.status, cookie).toBe(400);
      expect(await pressed.text(), cookie).toContain(words.elsewhere);
      expect(sessionCookies(pressed), cookie).toEqual([]);
      expect(verify, cookie).toEqual([]);
      vi.restoreAllMocks();
    }

    // The token was never spent: the code from the same email still signs in where it started.
    const typed = await post("/auth/code", { email, code: (await mailFor(email)).code, next: "", "cf-turnstile-response": dummyToken });
    expect(typed.status).toBe(303);
  });

  it("a pending cookie cannot send the cook off the site", async () => {
    const hostile = [encodeURIComponent("https://evil.example/"), "//evil.example", "/\\evil.example", "/%5Cevil.example", "%2F%2Fevil.example"];
    for (const raw of hostile) {
      const email = newEmail();
      const jar = await sendLink(email);
      const { tokenHash } = await mailFor(email);
      const res = await post("/auth/link", { token_hash: tokenHash }, { cookie: withPending(jar, raw) });

      expect(res.status, raw).toBe(303);
      // A new account picks a handle first, then goes on to the account page.
      expect(res.headers.get("location"), raw).toBe(`/auth/handle?next=${encodeURIComponent("/auth/account")}`);
    }
  });

  it("a malformed token_hash is refused before Supabase", async () => {
    const jar = await sendLink(newEmail());
    const verify = spyVerify();
    for (const hash of ["", "a b", "x".repeat(201), "abc%3Cscript%3E", "abc.def"]) {
      const opened = await page(`/auth/link?token_hash=${hash}`, jar);
      expect(opened.status, hash).toBe(400);
      expect(await opened.text(), hash).toContain(words.linkUsed);

      const pressed = await post("/auth/link", { token_hash: decodeURIComponent(hash) }, { cookie: jar });
      expect(pressed.status, hash).toBe(400);
      expect(await pressed.text(), hash).toContain(words.linkUsed);
    }
    expect(verify).toEqual([]);
  });

  it("the POST needs the site's Origin", async () => {
    const jar = await sendLink(newEmail());
    const verify = spyVerify();
    const res = await post("/auth/link", { token_hash: "a".repeat(56) }, { cookie: jar, from: "https://evil.example" });

    expect(res.status).toBe(403);
    expect(verify).toEqual([]);
    expect(sessionCookies(res)).toEqual([]);
  });

  it("link POSTs are rate limited", async () => {
    const address = "192.0.2.61";
    for (let i = 0; i < 20; i++) {
      const res = await post("/auth/link", { token_hash: "" }, { address });
      expect(res.status).toBe(400); // refused, but counted
      await res.body?.cancel();
    }
    const res = await post("/auth/link", { token_hash: "" }, { address });
    expect(res.status).toBe(429);
    expect(await res.text()).toContain(words.network);
  });
});

describe("signing in by the email link", () => {
  it("the sign-in page binds the link to this browser and remembers where to return, in short same-site cookies", async () => {
    const form = await (await page("/auth/sign-in")).text();
    expect(form).toContain("Send link and code");
    expect(form).toContain('data-busy="Sending…"');

    const email = newEmail();
    const res = await post("/auth/sign-in", { email, next: consent, "cf-turnstile-response": dummyToken });
    expect(res.status).toBe(200);
    const lines = res.headers.getSetCookie();
    const pending = lines.find((cookie) => cookie.startsWith("sudofood_pending="))!;
    const binding = lines.find((cookie) => cookie.startsWith("sudofood_signin="))!;
    expect(pending).toContain(`sudofood_pending=${encodeURIComponent(consent)}`);
    // A random nonce and an HMAC: the email is not in it.
    expect(binding).toMatch(/^sudofood_signin=[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43};/);
    for (const line of [pending, binding]) {
      expect(line).toContain("Max-Age=3600");
      expect(line).toContain("Path=/auth");
      expect(line).toContain("HttpOnly");
      expect(line).toContain("Secure");
      expect(line).toContain("SameSite=Lax");
    }
    expect(await res.text()).toContain("Open the link, or type the 6-digit code here. Both work once, for 1 hour.");

    // Each sign-in gets its own nonce (after Supabase's one-second gap between mails to one address).
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const again = await post("/auth/sign-in", { email, next: consent, "cf-turnstile-response": dummyToken });
    expect(again.status).toBe(200);
    const rebound = again.headers.getSetCookie().find((cookie) => cookie.startsWith("sudofood_signin="))!;
    expect(rebound.split(";")[0]).not.toBe(binding.split(";")[0]);

    const elsewhere = await sendLink(newEmail(), "https://evil.example/");
    expect(elsewhere).toContain(`sudofood_pending=${encodeURIComponent("/auth/account")}`);
  });

  it("the email holds the link and the code beside it", async () => {
    const email = newEmail();
    await sendLink(email);
    const { html, tokenHash, code } = await mailFor(email);
    expect(html).toContain(`${origin}/auth/link?token_hash=${tokenHash}`);
    expect(html).toContain(code);
  });

  it("the link signs in where the sign-in started and returns to the approval page", async () => {
    const email = newEmail();
    const jar = await sendLink(email.toUpperCase(), consent);
    const { tokenHash } = await mailFor(email);

    const opened = await page(`/auth/link?token_hash=${tokenHash}`, jar);
    const html = await opened.text();
    expect(html).toContain(linkForm);
    expect(html).toContain("Sign in to sudo.food");
    expect(html).not.toContain(words.elsewhere);

    const verify = spyVerify();
    const res = await post("/auth/link", { token_hash: tokenHash }, { cookie: jar });
    expect(verify).toEqual([{ type: "email", token_hash: tokenHash }]);
    expect(res.status).toBe(303);
    expect(res.headers.get("referrer-policy")).toBe("origin");
    // A new account picks its handle first.
    expect(res.headers.get("location")).toBe(`/auth/handle?next=${encodeURIComponent(consent)}`);
    expect(sessionCookies(res)).toHaveLength(2);
    for (const name of ["sudofood_pending=", "sudofood_signin="]) {
      expect(res.headers.getSetCookie().find((line) => line.startsWith(name)), name).toMatch(/Max-Age=0/);
    }
    vi.restoreAllMocks();

    // A cook with a handle goes straight back to the approval page.
    const session = res.headers
      .getSetCookie()
      .filter((line) => line.startsWith("__Host-"))
      .map((line) => line.split(";")[0])
      .join("; ");
    const named = await post("/auth/handle", { handle: `link_${crypto.randomUUID().slice(0, 8)}`, next: "" }, { cookie: session });
    expect(named.status).toBe(303);
    const again = await sendLink(email, consent);
    const second = await mailFor(email);
    expect(second.tokenHash).not.toBe(tokenHash);
    const back = await post("/auth/link", { token_hash: second.tokenHash }, { cookie: again });
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe(consent);
  });

  it("a used link shows the send-again form, and the code from the same email stops working", async () => {
    const email = newEmail();
    const jar = await sendLink(email);
    const { tokenHash, code } = await mailFor(email);
    expect((await post("/auth/link", { token_hash: tokenHash }, { cookie: jar })).status).toBe(303);
    const typed = await post("/auth/code", { email, code, next: "", "cf-turnstile-response": dummyToken });
    expect(typed.status).toBe(400);

    // The sign-in cleared the binding cookie; a fresh one for this email still meets a spent token.
    const fresh = await sendLink(email);
    const used = await post("/auth/link", { token_hash: tokenHash }, { cookie: fresh });
    expect(used.status).toBe(400);
    const html = await used.text();
    expect(html).toContain(words.linkUsed);
    expect(html).toContain('<form method="post" action="/auth/sign-in"');
    expect(html).toContain('name="email"');
  });
});
