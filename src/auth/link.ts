// Sign-in by the email link. The link and the 6-digit code beside it are one Supabase token: the first
// one used signs in, and the other stops working. Opening the link changes nothing, because mail
// scanners open links; only the page's button signs in, and only in the browser that asked for the
// mail, so a link someone else sends cannot sign a cook into their account.
import { Hono } from "hono";
import { html, type Markup, panel, renderPage } from "../web/layout.ts";
import { afterSignIn, busyScript, signInPage, words as signInWords } from "./pages.ts";
import { auth, boundTo, type PageContext, type PageEnv, pendingNext, safeNext, signInBinding, startSession } from "./session.ts";

export const words = {
  used: "This link was used or is older than 1 hour. Send a new one.",
  elsewhere: "Signing in for Claude or ChatGPT, or on another device? Type the code from the same email in the window where you started.",
  notYours: "This link belongs to a sign-in started elsewhere. Type the code from your own email where you started.",
};

// Supabase's token hash is 56 hex characters. Anything that is not like it never reaches Supabase.
const tokenHash = /^[A-Za-z0-9_-]{1,200}$/;

const alert = (text: string): Markup => html`<p class="message" role="alert">${text}</p>`;

function linkPage(c: PageContext, hash: string, { message, status = 200 }: { message?: string; status?: number } = {}): Response {
  return renderPage(c, {
    title: "Sign in",
    status,
    scripts: busyScript,
    body: panel(
      "[1] sign in",
      html`<h1>Sign in to sudo.food</h1>
${message ? alert(message) : ""}
<form method="post" action="/auth/link" data-busy="Signing in…">
<input type="hidden" name="token_hash" value="${hash}">
<button type="submit">Sign in to sudo.food</button>
</form>`,
    ),
  });
}

// A browser that did not start this sign-in gets no button: the code goes in the window that did.
function elsewherePage(c: PageContext, message: string, status: number): Response {
  return renderPage(c, { title: "Sign in", status, body: panel("[1] sign in", html`<h1>Sign in to sudo.food</h1>${alert(message)}`) });
}

const usedPage = (c: PageContext) => signInPage(c, { next: safeNext(c.env, pendingNext(c)), message: words.used, status: 400 });

export const linkPages = new Hono<PageEnv>();

// The page's address holds the token hash, so a Referer carries only the origin. Not no-referrer:
// browsers then send "Origin: null" with the page's forms, and the /auth/* Origin check refuses them.
linkPages.use("/auth/link", async (c, next) => {
  await next();
  c.res.headers.set("referrer-policy", "origin");
});

linkPages.get("/auth/link", (c) => {
  const hash = c.req.query("token_hash") ?? "";
  if (!tokenHash.test(hash)) return usedPage(c);
  return signInBinding(c) ? linkPage(c, hash) : elsewherePage(c, words.elsewhere, 200);
});

linkPages.post("/auth/link", async (c) => {
  const hash = (await c.req.parseBody()).token_hash;
  if (typeof hash !== "string" || !tokenHash.test(hash)) return usedPage(c);
  const binding = signInBinding(c);
  if (!binding) return elsewherePage(c, words.elsewhere, 400);

  const res = await auth(c.env, "/verify", { body: { type: "email", token_hash: hash } });
  if (!res.ok) {
    await res.body?.cancel();
    return res.status >= 500 ? linkPage(c, hash, { message: signInWords.unavailable, status: 503 }) : usedPage(c);
  }
  const tokens = (await res.json()) as { access_token: string; refresh_token: string; user: { id: string; email?: string } };
  if (!(await boundTo(c.env, binding, tokens.user.email ?? ""))) {
    // The token is spent; the session Supabase made for the link's account is ended, not kept.
    const ended = await auth(c.env, "/logout?scope=local", { method: "POST", token: tokens.access_token }).catch(() => undefined);
    await ended?.body?.cancel();
    if (!ended?.ok) console.error(`link: ending the mismatched link's session failed: ${ended?.status ?? "no answer"}`);
    return elsewherePage(c, words.notYours, 403);
  }
  startSession(c, tokens);
  return afterSignIn(c, { userId: tokens.user.id, token: tokens.access_token }, safeNext(c.env, pendingNext(c)));
});
