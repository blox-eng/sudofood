// Sign-in by the email link. The link and the 6-digit code beside it are one Supabase token: the first
// one used signs in, and the other stops working. Opening the link changes nothing, because mail
// scanners open links; only the page's button signs in.
import { Hono } from "hono";
import { html, type Markup, panel, renderPage } from "../web/layout.ts";
import { afterSignIn, busyScript, signInPage, words as signInWords } from "./pages.ts";
import { auth, type PageContext, type PageEnv, pendingNext, safeNext, startSession } from "./session.ts";

export const words = {
  used: "This link was used or is older than 1 hour. Send a new one.",
  otherBrowser: "Signing in for Claude or ChatGPT? Do not press the button. Type the code from the same email in the sign-in window.",
};

// Supabase's token hash is 56 hex characters. Anything that is not like it never reaches Supabase.
const tokenHash = /^[A-Za-z0-9_-]{1,200}$/;

// No pending cookie: the link opened in another browser than the one that asked for it. An
// assistant's sign-in window cannot get this browser's session, so the cook types the code there.
function linkPage(c: PageContext, hash: string, { message, status = 200 }: { message?: string; status?: number } = {}): Response {
  const alert = (text: string): Markup => html`<p class="message" role="alert">${text}</p>`;
  return renderPage(c, {
    title: "Sign in",
    status,
    scripts: busyScript,
    body: panel(
      "[1] sign in",
      html`${pendingNext(c) === undefined ? alert(words.otherBrowser) : ""}
<h1>Sign in to sudo.food</h1>
${message ? alert(message) : ""}
<form method="post" action="/auth/link" data-busy="Signing in…">
<input type="hidden" name="token_hash" value="${hash}">
<button type="submit">Sign in to sudo.food</button>
</form>`,
    ),
  });
}

const usedPage = (c: PageContext) => signInPage(c, { next: safeNext(c.env, pendingNext(c)), message: words.used, status: 400 });

export const linkPages = new Hono<PageEnv>();

linkPages.get("/auth/link", (c) => {
  const hash = c.req.query("token_hash") ?? "";
  return tokenHash.test(hash) ? linkPage(c, hash) : usedPage(c);
});

linkPages.post("/auth/link", async (c) => {
  const hash = (await c.req.parseBody()).token_hash;
  if (typeof hash !== "string" || !tokenHash.test(hash)) return usedPage(c);

  const res = await auth(c.env, "/verify", { body: { type: "email", token_hash: hash } });
  if (!res.ok) {
    await res.body?.cancel();
    return res.status >= 500 ? linkPage(c, hash, { message: signInWords.unavailable, status: 503 }) : usedPage(c);
  }
  const tokens = (await res.json()) as { access_token: string; refresh_token: string; user: { id: string } };
  startSession(c, tokens);
  return afterSignIn(c, { userId: tokens.user.id, token: tokens.access_token }, safeNext(c.env, pendingNext(c)));
});
