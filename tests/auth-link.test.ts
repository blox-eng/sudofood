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
  otherBrowser: "Signing in for Claude or ChatGPT? Do not press the button. Type the code from the same email in the sign-in window.",
  network: "Too many requests from your network. Try again in a minute.",
};
// The dummy token Cloudflare's always-pass test keys take.
const dummyToken = "XXXX.DUMMY.TOKEN.XXXX";
const consent = "/auth/consent?authorization_id=abc";

type Options = { cookie?: string; from?: string; address?: string };

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return worker.fetch(new Request(`${origin}${path}`, init), env);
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

// Sends a sign-in mail through the sign-in page; answers the pending cookie the page set.
async function sendLink(email: string, next = ""): Promise<string> {
  const res = await post("/auth/sign-in", { email, next, "cf-turnstile-response": dummyToken });
  expect(res.status).toBe(200);
  const line = res.headers.getSetCookie().find((cookie) => cookie.startsWith("sudofood_pending="));
  return line ? line.split(";")[0]! : "";
}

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
    const verify = spyVerify();
    const res = await page("/auth/link?token_hash=x");

    expect(res.status).toBe(200);
    expect(verify).toEqual([]);
    expect(sessionCookies(res)).toEqual([]);
  });

  it("a pending cookie cannot send the cook off the site", async () => {
    for (const pending of ["https://evil.example/", "//evil.example"]) {
      const email = newEmail();
      await sendLink(email);
      const { tokenHash } = await mailFor(email);
      const res = await post("/auth/link", { token_hash: tokenHash }, { cookie: `sudofood_pending=${encodeURIComponent(pending)}` });

      expect(res.status, pending).toBe(303);
      // A new account picks a handle first, then goes on to the account page.
      expect(res.headers.get("location"), pending).toBe(`/auth/handle?next=${encodeURIComponent("/auth/account")}`);
    }
  });

  it("a malformed token_hash is refused before Supabase", async () => {
    const verify = spyVerify();
    for (const hash of ["", "a b", "x".repeat(201), "abc%3Cscript%3E", "abc.def"]) {
      const opened = await page(`/auth/link?token_hash=${hash}`);
      expect(opened.status, hash).toBe(400);
      expect(await opened.text(), hash).toContain(words.linkUsed);

      const pressed = await post("/auth/link", { token_hash: decodeURIComponent(hash) });
      expect(pressed.status, hash).toBe(400);
      expect(await pressed.text(), hash).toContain(words.linkUsed);
    }
    expect(verify).toEqual([]);
  });

  it("the POST needs the site's Origin", async () => {
    const verify = spyVerify();
    const res = await post("/auth/link", { token_hash: "a".repeat(56) }, { from: "https://evil.example" });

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
  it("the sign-in page remembers where to return in a short same-site cookie, and only a path on the site", async () => {
    const email = newEmail();
    const res = await post("/auth/sign-in", { email, next: consent, "cf-turnstile-response": dummyToken });
    expect(res.status).toBe(200);
    const line = res.headers.getSetCookie().find((cookie) => cookie.startsWith("sudofood_pending="))!;
    expect(line).toContain(`sudofood_pending=${encodeURIComponent(consent)}`);
    expect(line).toContain("Max-Age=3600");
    expect(line).toContain("Path=/auth");
    expect(line).toContain("HttpOnly");
    expect(line).toContain("Secure");
    expect(line).toContain("SameSite=Lax");
    expect(await res.text()).toContain("Open the link, or type the 6-digit code here. Both work once, for 1 hour.");

    const elsewhere = await sendLink(newEmail(), "https://evil.example/");
    expect(elsewhere).toBe(`sudofood_pending=${encodeURIComponent("/auth/account")}`);
  });

  it("the email holds the link and the code beside it", async () => {
    const email = newEmail();
    await sendLink(email);
    const { html, tokenHash, code } = await mailFor(email);
    expect(html).toContain(`${origin}/auth/link?token_hash=${tokenHash}`);
    expect(html).toContain(code);
  });

  it("the link signs in and returns to the approval page", async () => {
    const email = newEmail();
    const pending = await sendLink(email, consent);
    const { tokenHash } = await mailFor(email);

    const opened = await page(`/auth/link?token_hash=${tokenHash}`, pending);
    const html = await opened.text();
    expect(html).toContain("Sign in to sudo.food");
    expect(html).not.toContain(words.otherBrowser);

    const verify = spyVerify();
    const res = await post("/auth/link", { token_hash: tokenHash }, { cookie: pending });
    expect(verify).toEqual([{ type: "email", token_hash: tokenHash }]);
    expect(res.status).toBe(303);
    // A new account picks its handle first.
    expect(res.headers.get("location")).toBe(`/auth/handle?next=${encodeURIComponent(consent)}`);
    expect(sessionCookies(res)).toHaveLength(2);
    expect(res.headers.getSetCookie().find((line) => line.startsWith("sudofood_pending="))).toMatch(/Max-Age=0/);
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

  it("without a pending cookie the page says to use the code", async () => {
    const res = await page(`/auth/link?token_hash=${"a".repeat(56)}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const warning = html.indexOf(words.otherBrowser);
    expect(warning).toBeGreaterThan(-1);
    // It comes first, and the button stays for a cook who only wants the website.
    expect(warning).toBeLessThan(html.indexOf("<form"));
    expect(html).toContain('<form method="post" action="/auth/link"');
    expect(html).toContain(`value="${"a".repeat(56)}"`);
  });

  it("a used link shows the send-again form, and the code from the same email stops working", async () => {
    const email = newEmail();
    const pending = await sendLink(email);
    const { tokenHash, code } = await mailFor(email);
    expect((await post("/auth/link", { token_hash: tokenHash }, { cookie: pending })).status).toBe(303);

    const used = await post("/auth/link", { token_hash: tokenHash }, { cookie: pending });
    expect(used.status).toBe(400);
    const html = await used.text();
    expect(html).toContain(words.linkUsed);
    expect(html).toContain('<form method="post" action="/auth/sign-in"');
    expect(html).toContain('name="email"');

    const typed = await post("/auth/code", { email, code, next: "", "cf-turnstile-response": dummyToken });
    expect(typed.status).toBe(400);
  });
});
