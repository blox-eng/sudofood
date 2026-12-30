// Server-rendered pages in the TUI look: the owner's /admin, the report form, the 404 page and the
// page every unexpected error answers with.
import { type Context, Hono } from "hono";
import { ApiError, downMessage } from "../api/errors.ts";
import { deleteCook, type Draft, drafts, fileReport, hideCook, isOwner, noSuchCook, publish, reject, type Report, reports, suggestedSlug } from "../api/routes/admin.ts";
import { forgetAtEdge } from "../api/routes/cooks.ts";
import { readConfig, readHosts } from "../config.ts";
import { readLimitMessage } from "../limits.ts";
import { db } from "../store/db.ts";
import { passesTurnstile } from "../turnstile.ts";
import { html, type Markup, panel, renderPage } from "./layout.ts";

const ownerOnly = "Only sudo.food's owner can open this page.";

export function notFoundPage(c: Context) {
  return renderPage(c, {
    title: "404",
    status: 404,
    body: panel(
      "[?] not found",
      html`<h1>404: dinner not found. sudo make me dinner?</h1>
<p>Nothing is cooking at this address.</p>
<p class="actions"><a href="/">back home</a><a href="/docs/">read the API docs</a></p>`,
    ),
  });
}

const notice = (c: Context, status: number, label: string, text: string) =>
  renderPage(c, { title: label, status, body: panel(label, html`<p class="message">${text}</p>`) });

// The one error handler for pages: a database that does not answer reads as the down words with 503,
// and a spent day's pool of anonymous reads as its own words, until it opens at the next UTC midnight.
export function pageError(err: Error, c: Context) {
  if (err instanceof ApiError && err.slug === "daily-limit") {
    const res = notice(c, 503, "resting", err.message);
    const now = new Date();
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    res.headers.set("retry-after", String(Math.ceil((midnight - now.getTime()) / 1000)));
    return res;
  }
  if (err instanceof ApiError && err.status === 503) return notice(c, 503, "down", downMessage);
  console.error(err);
  return notice(c, 500, "error", "Something went wrong on sudo.food. Try again in a few minutes.");
}

// Past a per-minute limit: the cook's own words when the count was theirs, else the network's. The
// binding cannot tell when its window resets, so Retry-After is its whole period (wrangler.jsonc).
export function limitPage(c: Context, cookId?: string) {
  const res = notice(c, 429, "slow down", readLimitMessage(cookId));
  res.headers.set("retry-after", "60");
  return res;
}

export const webPages = new Hono<{ Bindings: Env }>();

// --- /admin: the owner, vouched for by Cloudflare Access ---

webPages.use("/admin/*", async (c, next) => ((await isOwner(c.env, c.req.raw)) ? next() : notice(c, 403, "admin", ownerOnly)));

// A form the browser posts from sudo.food itself; any other origin, or none, is refused.
const fromSite = (c: Context<{ Bindings: Env }>) => c.req.header("origin") === readConfig(c.env).publicOrigin;

webPages.post("/admin/*", async (c, next) => (fromSite(c) ? next() : notice(c, 403, "admin", "Send this from sudo.food's own /admin page.")));

const kinds = ["recipe", "technique", "equipment"] as const;
const slugForm = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const uuidForm = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function draftEntry(draft: Draft): Markup {
  const version = draft.version === null ? "" : String(draft.version);
  const which = html`<input type="hidden" name="kind" value="${draft.kind}"><input type="hidden" name="id" value="${draft.id}"><input type="hidden" name="version" value="${version}">`;
  return html`<article>
<h3>${draft.kind} ${draft.id}${version ? ` version ${version}` : ""}</h3>
<pre>${JSON.stringify(draft.content, null, 2)}</pre>
<form method="post" action="/admin/publish">${which}<input type="hidden" name="sha256" value="${draft.sha256}">
<label>slug <input name="slug" value="${suggestedSlug(draft)}" required></label>
<button type="submit">Publish</button>
</form>
<form method="post" action="/admin/reject">${which}<button type="submit">Reject</button></form>
</article>`;
}

function reportEntry(cookId: string | null, filed: Report[]): Markup {
  const cook = filed[0]!.cooks;
  const reasons = html`<ul>${filed.map((report) => html`<li>${report.created_at}: ${report.reason}</li>`)}</ul>`;
  if (cookId === null || cook === null) return html`<article><h3>The cook was deleted.</h3>${reasons}</article>`;
  const which = html`<input type="hidden" name="cook_id" value="${cookId}">`;
  return html`<article>
<h3>${cook.title} by ${cook.handle} (${cookId}${cook.hidden ? ", hidden" : ""})</h3>
${reasons}
${cook.hidden ? "" : html`<form method="post" action="/admin/hide">${which}<button type="submit">Hide</button></form>`}
<form method="post" action="/admin/delete">${which}<button type="submit">Delete</button></form>
</article>`;
}

async function adminPage(c: Context<{ Bindings: Env }>, message?: string, status = 200) {
  const [waiting, filed] = await Promise.all([drafts(c.env), reports(c.env)]);
  const byCook = new Map<string | null, Report[]>();
  for (const report of filed) byCook.set(report.cook_id, [...(byCook.get(report.cook_id) ?? []), report]);
  const reported = [...byCook].sort(([, a], [, b]) => b.length - a.length);
  return renderPage(c, {
    title: "admin",
    status,
    body: panel(
      "admin",
      html`<h1>admin</h1>
${message ? html`<p class="message">${message}</p>` : ""}
<h2>drafts</h2>
<p class="dim">Drafts wait here until you publish or reject them. Publishing checks that the draft is still what you read here.</p>
${waiting.length === 0 ? html`<p>No draft waits for you.</p>` : waiting.map(draftEntry)}
<h2>reported cooks</h2>
${reported.length === 0 ? html`<p>No cook is reported.</p>` : reported.map(([cookId, list]) => reportEntry(cookId, list))}`,
    ),
  });
}

async function fields(c: Context<{ Bindings: Env }>): Promise<Record<string, string>> {
  const form = await c.req.parseBody();
  return Object.fromEntries(Object.entries(form).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

// The draft a form names, or undefined when a field is not of its form.
function namedDraft(form: Record<string, string>) {
  const kind = kinds.find((candidate) => candidate === form.kind);
  const version = kind === "recipe" ? Number(form.version) : 0;
  if (kind === undefined || !slugForm.test(form.id ?? "") || !Number.isSafeInteger(version) || version < 0) return undefined;
  return { kind, id: form.id!, version };
}

const badForm = (c: Context<{ Bindings: Env }>) => adminPage(c, "That form is not one of this page's. Use the page's buttons.", 400);

webPages.get("/admin", (c) => adminPage(c));

webPages.post("/admin/publish", async (c) => {
  const form = await fields(c);
  const draft = namedDraft(form);
  if (draft === undefined || !/^[0-9a-f]{64}$/.test(form.sha256 ?? "") || form.slug === undefined) return badForm(c);
  const answer = await publish(c.env, { ...draft, sha256: form.sha256!, slug: form.slug });
  return "message" in answer ? adminPage(c, answer.message, answer.status) : c.redirect("/admin", 303);
});

webPages.post("/admin/reject", async (c) => {
  const draft = namedDraft(await fields(c));
  if (draft === undefined) return badForm(c);
  await reject(c.env, draft);
  return c.redirect("/admin", 303);
});

for (const [path, act] of [["/admin/hide", hideCook], ["/admin/delete", deleteCook]] as const) {
  webPages.post(path, async (c) => {
    const { cook_id: id = "" } = await fields(c);
    if (!uuidForm.test(id)) return badForm(c);
    if (!(await act(c.env, id))) return adminPage(c, noSuchCook, 404);
    await forgetAtEdge(readHosts(c.env).api, id);
    return c.redirect("/admin", 303);
  });
}

// --- the report form: anyone, no sign-in, behind Turnstile ---

const reportWords = {
  none: "No public cook here to report.",
  person: "Confirm you're a person, then send again.",
  reason: "Say what is wrong with the cook, in 1 to 1,000 characters.",
  sent: "Thanks. The owner reads every report.",
  elsewhere: "Send this report from its page on sudo.food.",
};

// A done cook that is not hidden, as anyone may read it.
async function publicCook(env: Env, id: string): Promise<{ handle: string; title: string } | undefined> {
  if (!uuidForm.test(id)) return undefined;
  const res = await db(env)(`/cooks?select=handle,title:body->>title&id=eq.${id}&status=eq.done`);
  if (!res.ok) {
    console.error("report: the database answered a cook read", res.status, await res.text());
    throw new ApiError(503, "unavailable", downMessage);
  }
  return ((await res.json()) as { handle: string; title: string }[])[0];
}

function reportPage(c: Context<{ Bindings: Env }>, cook: { handle: string; title: string }, text?: string, status = 200) {
  return renderPage(c, {
    title: "Report a cook",
    status,
    turnstile: true,
    body: panel(
      "report",
      html`<h1>Report ${cook.title} by ${cook.handle}</h1>
<p class="dim">Tell sudo.food's owner what is wrong with this cook: unsafe advice, someone else's words or photos, abuse.</p>
${text ? html`<p class="message">${text}</p>` : ""}
<form method="post">
<label for="reason">what is wrong</label>
<textarea id="reason" name="reason" maxlength="1000" required></textarea>
<div class="cf-turnstile" data-sitekey="${c.env.TURNSTILE_SITE_KEY}" data-action="report"></div>
<button type="submit">Send report</button>
</form>`,
    ),
  });
}

webPages.get("/report/:id", async (c) => {
  const cook = await publicCook(c.env, c.req.param("id"));
  return cook ? reportPage(c, cook) : notice(c, 404, "report", reportWords.none);
});

webPages.post("/report/:id", async (c) => {
  if (!fromSite(c)) return notice(c, 403, "report", reportWords.elsewhere);
  const id = c.req.param("id");
  const cook = await publicCook(c.env, id);
  if (cook === undefined) return notice(c, 404, "report", reportWords.none);
  const form = await fields(c);
  if (!(await passesTurnstile(c.env, form["cf-turnstile-response"], "report", c.req.header("cf-connecting-ip")))) {
    return reportPage(c, cook, reportWords.person, 400);
  }
  const reason = (form.reason ?? "").trim();
  if (reason.length === 0 || reason.length > 1000 || reason.includes("\u0000") || !reason.isWellFormed()) {
    return reportPage(c, cook, reportWords.reason, 400);
  }
  const refused = await fileReport(c.env, id, reason);
  if (refused) return notice(c, refused.status, "report", refused.message);
  return notice(c, 200, "report", reportWords.sent);
});
