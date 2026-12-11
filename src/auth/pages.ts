// Sign-in, handle, consent and account pages. Supabase Auth issues the codes, passkeys and OAuth
// grants; these pages hold the cook's first-party session in cookies and never show their email,
// except in the sign-in form field the cook typed it into.
import { Hono } from "hono";
import knownAssistants from "../../data/assistant-hosts.json";
import { ApiError } from "../api/errors.ts";
import { readRows } from "../api/routes/catalog.ts";
import { checkIds, kitchenColumns, type KitchenRow, once } from "../api/routes/kitchens.ts";
import { readConfig } from "../config.ts";
import { writeRefusal } from "../limits.ts";
import { db } from "../store/db.ts";
import { privileged } from "../store/privileged.ts";
import { passesTurnstile } from "../turnstile.ts";
import { html, type Markup, panel, renderPage } from "../web/layout.ts";
import {
  auth,
  checkFormToken,
  currentSession,
  emailHmac,
  endSession,
  forgetSignIn,
  formToken,
  handleOf,
  type PageContext,
  type PageEnv,
  rememberSignIn,
  safeNext,
  type Session,
  startSession,
} from "./session.ts";

export const words = {
  person: "Confirm you're a person, then send again.",
  email: "Type the email address your code should go to.",
  tooManySent: "Too many links sent to this email. Try again in a few minutes.",
  wrongCode: "That code is wrong or expired. Send a new one.",
  tooMany: "Too many wrong codes. Try again in an hour.",
  taken: "That handle is taken.",
  handle: "A handle is 3 to 30 characters: a to z, 0 to 9, _ and -.",
  unavailable: "Sign-in is unavailable right now. Reading recipes still works on sudo.food.",
  notOpen: "This sign-in request is not open any more. Go back to your assistant and try again.",
  expired: "This form has expired. Go back, reload the page and try again.",
};

// Wrong codes allowed per email in the hour a code works (the window lives in count_signin_attempt).
const maxWrongCodes = 5;
const authorizationId = /^[A-Za-z0-9_-]{1,128}$/;
const clientId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Form = Record<string, unknown>;
type Tokens = { access_token: string; refresh_token: string; user?: { id?: string } };
const field = (form: Form, name: string): string => {
  const value = form[name];
  return typeof value === "string" ? value.slice(0, 512) : "";
};

const enc = encodeURIComponent;
const pathOf = (c: PageContext) => {
  const url = new URL(c.req.url);
  return `${url.pathname}${url.search}`;
};

function signInFirst(c: PageContext): Response {
  const next = safeNext(c.env, c.req.method === "GET" ? pathOf(c) : "");
  return c.redirect(`/auth/sign-in?next=${enc(next)}`, 303);
}

function notice(c: PageContext, status: number, label: string, message: string): Response {
  return renderPage(c, { title: label, status, body: panel(`[!] ${label}`, html`<p class="message" role="alert">${message}</p><p><a href="/auth/account">Your account</a></p>`) });
}

const message = (text?: string) => (text ? html`<p class="message" role="alert">${text}</p>` : "");

// Disables a form's button and shows its busy words while the request runs.
export const busyScript = html`for (const form of document.querySelectorAll("form[data-busy]")) {
  form.addEventListener("submit", () => {
    const button = form.querySelector("button[type=submit]");
    button.disabled = true;
    button.textContent = form.dataset.busy;
  });
}`;

// Passkeys through the browser's own JSON helpers; the button stays hidden where they are missing.
const passkeyScript = html`
const post = async (path, body) => {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || "");
  return data;
};
const passkey = document.getElementById("passkey");
const say = (text) => { document.getElementById("passkey-message").textContent = text; };
if (passkey && window.PublicKeyCredential && PublicKeyCredential.parseCreationOptionsFromJSON) {
  passkey.hidden = false;
  passkey.addEventListener("click", async () => {
    say("");
    try {
      if (passkey.dataset.mode === "add") {
        const { challenge_id, options } = await post("/auth/passkey/register/options", {});
        const credential = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) });
        await post("/auth/passkey/register/verify", { challenge_id, credential: credential.toJSON() });
        location.reload();
      } else {
        // The email form's Turnstile token, which Supabase's captcha takes once; a new one follows.
        const captcha = document.querySelector('[name="cf-turnstile-response"]')?.value ?? "";
        window.turnstile?.reset();
        const { challenge_id, options } = await post("/auth/passkey/sign-in/options", { captcha });
        const credential = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options) });
        const { redirect } = await post("/auth/passkey/sign-in/verify", { challenge_id, credential: credential.toJSON(), next: passkey.dataset.next });
        location.assign(redirect);
      }
    } catch (err) {
      say(err.message || passkey.dataset.failed);
    }
  });
}`;

export function signInPage(c: PageContext, { email = "", next, message: text, status = 200 }: { email?: string; next: string; message?: string; status?: number }) {
  return renderPage(c, {
    title: "Sign in",
    status,
    turnstile: true,
    scripts: html`${busyScript}${passkeyScript}`,
    body: html`${panel(
      "[1] sign in",
      html`<h1>Sign in to sudo.food</h1>
<p class="dim">We email you a link and a 6-digit code. There are no passwords.</p>
${message(text)}
<form method="post" action="/auth/sign-in" data-busy="Sending…">
<label for="email">email</label>
<input id="email" name="email" type="email" autocomplete="email" required value="${email}">
<input type="hidden" name="next" value="${next}">
<div class="cf-turnstile" data-sitekey="${c.env.TURNSTILE_SIGNIN_SITE_KEY}" data-action="sign-in"></div>
<button type="submit">Send link and code</button>
</form>`,
    )}
${panel(
  "[2] passkey",
  html`<p class="dim">Added a passkey on your account page? Use it instead of a code.</p>
<button id="passkey" type="button" hidden data-next="${next}" data-failed="That passkey did not sign you in. Use an email code instead.">Sign in with a passkey</button>
<p id="passkey-message" class="message" role="status"></p>`,
)}`,
  });
}

function codePage(c: PageContext, { email, next, message: text, status = 200 }: { email: string; next: string; message?: string; status?: number }) {
  return renderPage(c, {
    title: "Your code",
    status,
    turnstile: true,
    scripts: busyScript,
    body: panel(
      "[1] sign in",
      html`<h1>Check your email</h1>
<p class="dim">Open the link, or type the 6-digit code here. Both work once, for 1 hour.</p>
${message(text)}
<form method="post" action="/auth/code" data-busy="Checking…">
<label for="email">email</label>
<input id="email" name="email" type="email" readonly value="${email}">
<label for="code">code</label>
<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required autofocus>
<input type="hidden" name="next" value="${next}">
<div class="cf-turnstile" data-sitekey="${c.env.TURNSTILE_SITE_KEY}" data-action="sign-in"></div>
<button type="submit">Sign in</button>
</form>
<p class="dim"><a href="/auth/sign-in?next=${enc(next)}">Send a new code</a></p>`,
    ),
  });
}

function handlePage(c: PageContext, { handle, next, message: text, status = 200 }: { handle: string; next: string; message?: string; status?: number }) {
  return renderPage(c, {
    title: "Your handle",
    status,
    body: panel(
      "[1] handle",
      html`<h1>Pick a handle</h1>
<p class="dim">Your cooks show it. Your email never shows anywhere.</p>
${message(text)}
<form method="post" action="/auth/handle">
<label for="handle">handle</label>
<input id="handle" name="handle" autocomplete="username" required minlength="3" maxlength="30" value="${handle}">
<input type="hidden" name="next" value="${next}">
<button type="submit">Save</button>
</form>`,
    ),
  });
}

// Counts this attempt and answers how many the email had in the last hour. The database
// counts one attempt at a time, so parallel attempts cannot all pass under the limit.
async function countAttempt(env: Env, key: string): Promise<number> {
  const res = await privileged(env, "/rpc/count_signin_attempt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key }),
  });
  if (!res.ok) throw new Error(`count_signin_attempt answered ${res.status}`);
  return (await res.json()) as number;
}

async function clearAttempts(env: Env, key: string): Promise<void> {
  const res = await privileged(env, `/signin_failures?email_hmac=eq.${key}`, { method: "DELETE" });
  await res.body?.cancel();
  if (!res.ok) throw new Error(`signin_failures answered ${res.status}`);
}

// The pending cookie has done its work once the cook is signed in by the link or the code.
export async function afterSignIn(c: PageContext, session: Session, next: string): Promise<Response> {
  forgetSignIn(c);
  const handle = await handleOf(c.env, session);
  return c.redirect(handle ? next : `/auth/handle?next=${enc(next)}`, 303);
}

export const authPages = new Hono<PageEnv>();

// Every form and JSON call is answered only when it comes from sudo.food's own pages.
authPages.use("/auth/*", async (c, next) => {
  if (c.req.method === "POST" && c.req.header("origin") !== readConfig(c.env).publicOrigin) {
    return notice(c, 403, "refused", words.expired);
  }
  await next();
});

authPages.get("/auth/sign-in", (c) => signInPage(c, { next: safeNext(c.env, c.req.query("next")) }));

authPages.post("/auth/sign-in", async (c) => {
  const form = await c.req.parseBody();
  const email = field(form, "email").trim();
  const next = safeNext(c.env, field(form, "next"));
  // Supabase checks the Turnstile token itself (its captcha), so a script calling /otp straight needs
  // one too. A token passes only once, so the Worker does not check it first.
  const captcha = form["cf-turnstile-response"];
  if (typeof captcha !== "string" || captcha.length === 0 || captcha.length > 2048) {
    return signInPage(c, { email, next, message: words.person, status: 400 });
  }
  if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 254) return signInPage(c, { email, next, message: words.email, status: 400 });

  const res = await auth(c.env, "/otp", { body: { email, create_user: true, gotrue_meta_security: { captcha_token: captcha } } });
  const { error_code } = (await res.json().catch(() => ({}))) as { error_code?: string };
  if (error_code === "captcha_failed") return signInPage(c, { email, next, message: words.person, status: 400 });
  if (res.status === 429) return signInPage(c, { email, next, message: words.tooManySent, status: 429 });
  if (res.status === 400 || res.status === 422) return signInPage(c, { email, next, message: words.email, status: 400 });
  if (!res.ok) return signInPage(c, { email, next, message: words.unavailable, status: 503 });
  // The email link signs in only in this browser, and returns to where the sign-in started.
  await rememberSignIn(c, email, next);
  return codePage(c, { email, next });
});

authPages.post("/auth/code", async (c) => {
  const form = await c.req.parseBody();
  const email = field(form, "email").trim();
  const code = field(form, "code").replace(/\s/g, "");
  const next = safeNext(c.env, field(form, "next"));
  // Supabase's captcha does not cover /verify, so the Worker checks this token itself; it never goes
  // to Supabase. A script calling /verify straight meets Supabase's verify rate limit instead.
  if (!(await passesTurnstile(c.env, form["cf-turnstile-response"], "sign-in", c.req.header("cf-connecting-ip")))) {
    return codePage(c, { email, next, message: words.person, status: 400 });
  }

  const key = await emailHmac(c.env, email.toLowerCase());
  if ((await countAttempt(c.env, key)) > maxWrongCodes) return codePage(c, { email, next, message: words.tooMany, status: 429 });
  const res = /^\d{6}$/.test(code) ? await auth(c.env, "/verify", { body: { type: "email", email, token: code } }) : undefined;
  if (res && res.status >= 500) return codePage(c, { email, next, message: words.unavailable, status: 503 });
  if (!res?.ok) {
    await res?.body?.cancel();
    return codePage(c, { email, next, message: words.wrongCode, status: 400 });
  }

  const tokens = (await res.json()) as { access_token: string; refresh_token: string; user: { id: string } };
  await clearAttempts(c.env, key);
  startSession(c, tokens);
  return afterSignIn(c, { userId: tokens.user.id, token: tokens.access_token }, next);
});

authPages.get("/auth/handle", async (c) => {
  const session = await currentSession(c);
  if (!session) return signInFirst(c);
  return handlePage(c, { handle: (await handleOf(c.env, session)) ?? "", next: safeNext(c.env, c.req.query("next")) });
});

authPages.post("/auth/handle", async (c) => {
  const session = await currentSession(c);
  if (!session) return signInFirst(c);
  const form = await c.req.parseBody();
  const typed = field(form, "handle").trim();
  const next = safeNext(c.env, field(form, "next"));
  const handle = typed.toLowerCase();
  if (!/^[a-z0-9_-]{3,30}$/.test(handle)) return handlePage(c, { handle: typed, next, message: words.handle, status: 400 });

  // Insert, or rename the cook's own profile; row-level security keeps it theirs.
  const res = await db(c.env, session.token)("/profiles?on_conflict=user_id", {
    method: "POST",
    headers: { prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ handle }),
  });
  const refused = await writeRefusal(res);
  await res.body?.cancel();
  if (refused) return handlePage(c, { handle: typed, next, message: refused.message, status: refused.status });
  if (res.status === 409) return handlePage(c, { handle: typed, next, message: words.taken, status: 400 });
  if (!res.ok) throw new Error(`profiles answered ${res.status}`);
  return c.redirect(next, 303);
});

authPages.get("/auth/consent", async (c) => {
  const session = await currentSession(c);
  if (!session) return signInFirst(c);
  const id = c.req.query("authorization_id") ?? "";
  if (!authorizationId.test(id)) return notice(c, 404, "not open", words.notOpen);
  if (!(await handleOf(c.env, session))) return c.redirect(`/auth/handle?next=${enc(safeNext(c.env, pathOf(c)))}`, 303);

  // Supabase binds the request to the first cook who opens it, and answers 404 to anyone else.
  const res = await auth(c.env, `/oauth/authorizations/${id}`, { token: session.token });
  if (res.status >= 500) throw new Error(`Supabase Auth answered ${res.status} to an authorization.`);
  if (!res.ok) {
    await res.body?.cancel();
    return notice(c, 404, "not open", words.notOpen);
  }
  const details = (await res.json()) as { redirect_url?: string; redirect_uri?: string; client?: { name?: string } };
  // Already approved once: Supabase skips the question and answers where to send the cook.
  if (details.redirect_url) return c.redirect(details.redirect_url, 303);

  const name = details.client?.name?.trim().slice(0, 100) || "An assistant";
  const target = destination(details.redirect_uri);
  return renderPage(c, {
    title: "Connect an assistant",
    formAction: target?.source,
    body: panel(
      "[1] connect an assistant",
      html`<h1>${name} wants to cook with your sudo.food account.</h1>
<p>It can read your handle, your email address and your cooks, and log cooks as you.</p>
<p>It will send you back to ${target?.shown ?? "an address sudo.food cannot read"}.</p>
${target?.known ? "" : html`<p class="message">This assistant registered itself. sudo.food has not checked it.</p>`}
<p class="dim">You can revoke it any time on your account page.</p>
<form method="post" action="/auth/consent" class="actions">
<input type="hidden" name="authorization_id" value="${id}">
<input type="hidden" name="csrf" value="${await formToken(c.env, "consent", session, id)}">
<button type="submit" name="decision" value="approve">Approve</button>
<button type="submit" name="decision" value="deny" class="quiet">Deny</button>
</form>`,
    ),
  });
});

authPages.post("/auth/consent", async (c) => {
  const session = await currentSession(c);
  if (!session) return notice(c, 403, "refused", words.expired);
  const form = await c.req.parseBody();
  const id = field(form, "authorization_id");
  const decision = field(form, "decision");
  if (!authorizationId.test(id) || !(await checkFormToken(c.env, "consent", session, id, form.csrf))) {
    return notice(c, 403, "refused", words.expired);
  }
  if (decision !== "approve" && decision !== "deny") return notice(c, 400, "refused", words.expired);

  const res = await auth(c.env, `/oauth/authorizations/${id}/consent`, { token: session.token, body: { action: decision } });
  if (res.status >= 500) throw new Error(`Supabase Auth answered ${res.status} to a consent.`);
  if (!res.ok) {
    await res.body?.cancel();
    return notice(c, 404, "not open", words.notOpen);
  }
  const { redirect_url: redirect } = (await res.json()) as { redirect_url: string };
  return c.redirect(redirect, 303);
});

const knownHosts = new Set(knownAssistants.hosts.map((assistant) => assistant.host));

// Where an approval sends the cook: the host to show, the CSP source that lets the consent form go
// there, and whether it is a known assistant's (data/assistant-hosts.json).
function destination(uri: string | undefined): { shown: string; source: string; known: boolean } | null {
  const url = URL.parse(uri ?? "");
  if (!url) return null;
  const web = url.protocol === "https:" || url.protocol === "http:";
  return {
    shown: web ? url.host : `${url.protocol}//${url.host}`,
    source: web ? url.origin : url.protocol,
    known: url.protocol === "https:" && knownHosts.has(url.hostname),
  };
}

type Grant = { client: { id: string; name?: string }; granted_at: string };
type Passkey = { id: string; friendly_name?: string; created_at?: string };

type Named = { id: string; name: string };

// The cook's kitchen as boxes to tick: the equipment they have and the techniques they avoid. The pantry
// is shown and kept; their assistant changes it.
async function kitchenPanel(env: Env, session: Session, csrf: string): Promise<Markup> {
  const read = db(env, session.token);
  const [[kitchen], equipment, techniques] = await Promise.all([
    readRows<KitchenRow>(read, `/kitchens?select=${kitchenColumns}&user_id=eq.${session.userId}`),
    readRows<Named>(read, "/equipment?select=id,name&status=eq.published&order=name"),
    readRows<Named>(read, "/techniques?select=id,name&status=eq.published&order=name"),
  ]);
  const boxes = (name: string, options: Named[], ticked: string[] = []) =>
    options.map(
      (option) => html`<label><input type="checkbox" name="${name}" value="${option.id}"${ticked.includes(option.id) ? html` checked` : ""}> ${option.name}</label>`,
    );
  const pantry = kitchen?.pantry.length
    ? html`<p>pantry: ${kitchen.pantry.map((item) => (item.grade ? `${item.ingredient_id} (${item.grade})` : item.ingredient_id)).join(", ")} <span class="dim">Your assistant keeps it.</span></p>`
    : "";
  return panel(
    "[2] kitchen",
    html`${kitchen ? "" : html`<p class="dim">No kitchen saved yet. Tick what you cook with, or tell your assistant.</p>`}
<form method="post" action="/auth/account/kitchen"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="updated_at" value="${kitchen?.updated_at ?? ""}">
<fieldset><legend>equipment you have</legend>${boxes("equipment_ids", equipment, kitchen?.equipment_ids)}</fieldset>
<fieldset><legend>techniques you avoid</legend>${boxes("avoided_technique_ids", techniques, kitchen?.avoided_technique_ids)}</fieldset>
${pantry}<button type="submit">Save kitchen</button></form>`,
  );
}

async function listOf<T>(env: Env, path: string, session: Session): Promise<T[]> {
  const res = await auth(env, path, { token: session.token });
  if (!res.ok) throw new Error(`Supabase Auth answered ${res.status} to ${path}.`);
  return (await res.json()) as T[];
}

authPages.get("/auth/account", async (c) => {
  const session = await currentSession(c);
  if (!session) return signInFirst(c);
  const handle = await handleOf(c.env, session);
  if (!handle) return c.redirect(`/auth/handle?next=${enc("/auth/account")}`, 303);
  const csrf = await formToken(c.env, "account", session);
  const [grants, passkeys, kitchen] = await Promise.all([
    listOf<Grant>(c.env, "/user/oauth/grants", session),
    listOf<Passkey>(c.env, "/passkeys", session),
    kitchenPanel(c.env, session, csrf),
  ]);
  const day = (iso?: string) => iso?.slice(0, 10) ?? "";

  const assistants: Markup = grants.length
    ? html`${grants.map(
        (grant) => html`<div class="row"><span>${grant.client.name || "An assistant"} <span class="dim">since ${day(grant.granted_at)}</span></span>
<form method="post" action="/auth/account/revoke"><input type="hidden" name="client_id" value="${grant.client.id}"><input type="hidden" name="csrf" value="${csrf}"><button type="submit" class="quiet">Revoke</button></form></div>`,
      )}`
    : html`<p class="dim">No assistant is connected. Add sudo.food to your assistant and it asks you to sign in here.</p>`;

  return renderPage(c, {
    title: "Your account",
    scripts: passkeyScript,
    body: html`${panel(
      "[1] account",
      html`<div class="row"><span>handle <b>${handle}</b></span><a href="/auth/handle?next=${enc("/auth/account")}">Change</a></div>
<form method="post" action="/auth/sign-out"><input type="hidden" name="csrf" value="${csrf}"><button type="submit" class="quiet">Sign out</button></form>`,
    )}
${kitchen}
${panel("[3] connected assistants", assistants)}
${panel(
  "[4] passkeys",
  html`${passkeys.map((key) => html`<p>${key.friendly_name || "passkey"} <span class="dim">added ${day(key.created_at)}</span></p>`)}
${passkeys.length ? "" : html`<p class="dim">No passkey yet. Add one to sign in without a code.</p>`}
<button id="passkey" type="button" hidden data-mode="add" data-failed="That passkey was not added. Try again.">Add a passkey</button>
<p id="passkey-message" class="message" role="status"></p>`,
)}`,
  });
});

const kitchenChanged = "Your kitchen changed since you opened this page. Open your account again and make the change again.";
// What PostgREST gives back as updated_at, so a form's value goes into the filter as it was read.
const timestamp = /^[0-9T:.+ -]{10,40}$/;

// The lists ticked replace the kitchen's; the pantry stays. As with If-Match on the API, a form read
// before the kitchen last changed is refused, so a second tab or the assistant's change is never lost.
authPages.post("/auth/account/kitchen", async (c) => {
  const session = await currentSession(c);
  if (!session) return notice(c, 403, "refused", words.expired);
  const form = await c.req.parseBody({ all: true });
  if (!(await checkFormToken(c.env, "account", session, "", form.csrf))) return notice(c, 403, "refused", words.expired);
  const ticked = (name: string) => [form[name] ?? []].flat().filter((value): value is string => typeof value === "string");
  const lists = once({ equipment_ids: ticked("equipment_ids"), avoided_technique_ids: ticked("avoided_technique_ids") });
  const read = db(c.env, session.token);
  try {
    await checkIds(read, lists);
  } catch (err) {
    if (err instanceof ApiError && err.status === 400) return notice(c, 400, "kitchen", err.message);
    throw err;
  }

  const since = field(form, "updated_at");
  if (since !== "" && !timestamp.test(since)) return notice(c, 409, "kitchen", kitchenChanged);
  const write = { method: since === "" ? "POST" : "PATCH", headers: { prefer: "return=representation" }, body: JSON.stringify(lists) };
  const res = await read(
    since === ""
      ? `/kitchens?select=${kitchenColumns}`
      : `/kitchens?user_id=eq.${session.userId}&updated_at=eq.${encodeURIComponent(since)}&select=${kitchenColumns}`,
    write,
  );
  if (res.status === 409) return notice(c, 409, "kitchen", kitchenChanged);
  if (!res.ok) throw new Error(`kitchens answered ${res.status} to the account page: ${await res.text()}`);
  if (((await res.json()) as KitchenRow[]).length === 0) return notice(c, 409, "kitchen", kitchenChanged);
  return c.redirect("/auth/account", 303);
});

authPages.post("/auth/account/revoke", async (c) => {
  const session = await currentSession(c);
  if (!session) return notice(c, 403, "refused", words.expired);
  const form = await c.req.parseBody();
  const client = field(form, "client_id");
  if (!clientId.test(client) || !(await checkFormToken(c.env, "account", session, "", form.csrf))) {
    return notice(c, 403, "refused", words.expired);
  }
  const res = await auth(c.env, `/user/oauth/grants?client_id=${client}`, { method: "DELETE", token: session.token });
  await res.body?.cancel();
  if (!res.ok && res.status !== 404) throw new Error(`Supabase Auth answered ${res.status} to a revoke.`);
  return c.redirect("/auth/account", 303);
});

authPages.post("/auth/sign-out", async (c) => {
  const session = await currentSession(c);
  if (session) {
    const form = await c.req.parseBody();
    if (!(await checkFormToken(c.env, "account", session, "", form.csrf))) return notice(c, 403, "refused", words.expired);
    const res = await auth(c.env, "/logout?scope=local", { method: "POST", token: session.token });
    await res.body?.cancel();
  }
  endSession(c);
  return c.redirect("/auth/sign-in", 303);
});

const maxJsonBytes = 64 * 1024;

async function jsonBody(c: PageContext): Promise<Record<string, unknown> | null> {
  const text = await c.req.text();
  if (text.length > maxJsonBytes) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const jsonError = (c: PageContext, status: 400 | 401 | 503, text: string) => c.json({ message: text }, status);

authPages.post("/auth/passkey/register/options", async (c) => {
  const session = await currentSession(c);
  if (!session) return jsonError(c, 401, "Sign in first, then add a passkey.");
  const handle = await handleOf(c.env, session);
  const res = await auth(c.env, "/passkeys/registration/options", { token: session.token, body: {} });
  if (!res.ok) {
    await res.body?.cancel();
    return jsonError(c, 503, words.unavailable);
  }
  // The authenticator shows the account under the handle, not the email Supabase puts there.
  const data = (await res.json()) as { options?: { user?: { name?: string; displayName?: string } } };
  if (data.options?.user && handle) Object.assign(data.options.user, { name: handle, displayName: handle });
  return c.json(data);
});

authPages.post("/auth/passkey/register/verify", async (c) => {
  const session = await currentSession(c);
  if (!session) return jsonError(c, 401, "Sign in first, then add a passkey.");
  const body = await jsonBody(c);
  if (!body) return jsonError(c, 400, "That passkey was not added. Try again.");
  const res = await auth(c.env, "/passkeys/registration/verify", {
    token: session.token,
    body: { challenge_id: body.challenge_id, credential: body.credential },
  });
  await res.body?.cancel();
  if (!res.ok) return jsonError(c, 400, "That passkey was not added. Try again.");
  return c.json({ ok: true });
});

// Supabase's captcha covers this step too, so the page sends its Turnstile token along.
authPages.post("/auth/passkey/sign-in/options", async (c) => {
  const captcha = (await jsonBody(c))?.captcha;
  if (typeof captcha !== "string" || captcha.length === 0 || captcha.length > 2048) return jsonError(c, 400, words.person);
  const res = await auth(c.env, "/passkeys/authentication/options", { body: { gotrue_meta_security: { captcha_token: captcha } } });
  if (res.status === 400) {
    const { error_code } = (await res.json().catch(() => ({}))) as { error_code?: string };
    if (error_code === "captcha_failed") return jsonError(c, 400, words.person);
    return jsonError(c, 503, words.unavailable);
  }
  if (!res.ok) {
    await res.body?.cancel();
    return jsonError(c, 503, words.unavailable);
  }
  return c.json(await res.json());
});

authPages.post("/auth/passkey/sign-in/verify", async (c) => {
  const failed = "That passkey did not sign you in. Use an email code instead.";
  const body = await jsonBody(c);
  if (!body) return jsonError(c, 400, failed);
  const res = await auth(c.env, "/passkeys/authentication/verify", { body: { challenge_id: body.challenge_id, credential: body.credential } });
  if (!res.ok) {
    await res.body?.cancel();
    return jsonError(c, res.status >= 500 ? 503 : 400, res.status >= 500 ? words.unavailable : failed);
  }
  const data = (await res.json()) as { session?: Tokens } & Partial<Tokens>;
  const tokens = data.session ?? data;
  if (!tokens.access_token || !tokens.refresh_token || !tokens.user?.id) return jsonError(c, 400, failed);
  startSession(c, { access_token: tokens.access_token, refresh_token: tokens.refresh_token });
  const next = safeNext(c.env, body.next);
  const handle = await handleOf(c.env, { userId: tokens.user.id, token: tokens.access_token });
  return c.json({ redirect: handle ? next : `/auth/handle?next=${enc(next)}` });
});
