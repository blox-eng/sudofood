// Server-rendered pages in the TUI look: one cook log, the photo upload page, the photos themselves,
// the report and suggest forms, the owner's /admin, the 404 page and the page
// every unexpected error answers with.
import { type Context, Hono } from "hono";
import { ApiError, downMessage, unavailable } from "../api/errors.ts";
import { deleteLog, isOwner, moderationQueue, setHidden } from "../api/routes/admin.ts";
import { photoIsPublic, publicLog } from "../api/routes/logs.ts";
import { suggest, tooLong } from "../api/routes/suggestions.ts";
import { currentSession } from "../auth/session.ts";
import { readConfig } from "../config.ts";
import { catalog } from "../domain/catalog.ts";
import { readLimitMessage, uploadRefusal, writeRefusal } from "../limits.ts";
import { cachedPhoto, keepPhoto, storedLife } from "../photos/cache.ts";
import { checkPhotoLink } from "../photos/link.ts";
import { extensions, type PhotoType, stripMetadata } from "../photos/strip.ts";
import { privileged, privilegedStorage } from "../store/privileged.ts";
import { passesTurnstile } from "../turnstile.ts";
import { html, Markup, panel, renderPage } from "./layout.ts";

type PageContext = Context<{ Bindings: Env }>;

const words = {
  badFile: "Photos must be JPEG, PNG or WebP under 5 MB.",
  formExpired: "This form has expired. Go back, reload the page and try again.",
  expired: "This photo link expired. Ask your assistant for a new one.",
  notJson: "The recipe is not valid JSON.",
  noReason: "Say what's wrong with this cook log, then send again.",
  longReason: "Keep the reason under 1,000 characters, then send again.",
  reported: "Thanks. The owner will look at this cook log.",
  ownerOnly: "Only sudo.food's owner can open this page.",
  photoKept: "The photo could not be removed, so the cook log is kept. Try again in a few minutes.",
  gone: "That cook log is gone already.",
  signedOut: "Your sign-in ended. Sign in again, then send the recipe.",
  person: "Confirm you're a person, then send again.",
  storageFailed: "Your photo didn't upload. Your cook log is fine. Try the same link again in a few minutes.",
  tooSlow: "That upload took too long. Try again on a better connection.",
};

export function notFoundPage(c: Context) {
  return renderPage(c, {
    title: "404",
    status: 404,
    body: panel(
      "[q] order pizza",
      html`<h1>404: dinner not found. sudo make me dinner?</h1>
<p>Nothing is cooking at this address.</p>
<p class="actions"><a href="/">back home</a><a href="/recipes/">open the cookbook</a></p>`,
    ),
  });
}

const notice = (c: Context, status: number, label: string, text: string, extra: Markup | string = "") =>
  renderPage(c, { title: label, status, body: panel(label, html`<p class="message">${text}</p>${extra}`) });

// The one error handler for pages: a database that does not answer reads as the down words with 503.
export function pageError(err: Error, c: Context) {
  if (err instanceof ApiError && err.status === 503) return notice(c, 503, "down", downMessage);
  console.error(err);
  return notice(c, 500, "error", "Something went wrong on sudo.food. Try again in a few minutes.");
}

// Past a per-minute limit: the cook's own words when the count was theirs, else the network's.
export const limitPage = (c: Context, cookId?: string) => notice(c, 429, "slow down", readLimitMessage(cookId));

export const webPages = new Hono<{ Bindings: Env }>();

// Notes, changes and the handle are a stranger's words: `html` escapes every one of them.
webPages.get("/cooks/:id", async (c) => {
  const log = await publicLog(c.env, c.req.param("id"));
  if (!log) return notFoundPage(c);
  const { handle, notes, changes } = log.untrusted_text;
  const stars = "★".repeat(log.rating) + "☆".repeat(5 - log.rating);
  return renderPage(c, {
    title: `${log.recipe_title} by ${handle}`,
    body: panel(
      "cook log",
      html`<h1>${log.recipe_title}</h1>
${log.photo_key ? html`<img src="/photos/${log.photo_key}" alt="The cook's photo of ${log.recipe_title}">` : ""}
<p class="row"><span>by ${handle}</span><span title="${log.rating}/5">${stars} ${log.rating}/5</span></p>
<p class="dim">${log.created_at.slice(0, 10)}</p>
${notes ? html`<p>${notes}</p>` : ""}
${changes ? html`<p><span class="dim">changes:</span> ${changes}</p>` : ""}
<p class="actions"><a href="/recipes/">The cookbook</a><a href="/forms/report/${log.id}">Report</a></p>`,
    ),
  });
});

// --- the report form: anyone flags a public log for the owner ---

const maxReason = 1000;

function reportPage(c: PageContext, id: string, options: { reason?: string; text?: string; status?: number } = {}) {
  return renderPage(c, {
    title: "Report a cook log",
    status: options.status ?? 200,
    turnstile: true,
    body: panel(
      "report",
      html`<h1>Report a cook log</h1>
<p class="dim">Tell the owner what's wrong with <a href="/cooks/${id}">this cook log</a>: spam, something rude, or something unsafe.</p>
${options.text ? html`<p class="message">${options.text}</p>` : ""}
<form method="post">
<label for="reason">reason</label>
<textarea id="reason" name="reason" rows="5" maxlength="${maxReason}" required>${options.reason ?? ""}</textarea>
<div class="cf-turnstile" data-sitekey="${c.env.TURNSTILE_SITE_KEY}" data-action="report"></div>
<button type="submit">Send report</button>
</form>`,
    ),
  });
}

webPages.get("/forms/report/:id", async (c) => {
  const log = await publicLog(c.env, c.req.param("id"));
  return log ? reportPage(c, log.id) : notFoundPage(c);
});

webPages.post("/forms/report/:id", async (c) => {
  if (c.req.header("origin") !== readConfig(c.env).publicOrigin) return notice(c, 403, "refused", words.formExpired);
  const log = await publicLog(c.env, c.req.param("id"));
  if (!log) return notFoundPage(c);
  const form = await c.req.parseBody();
  const reason = typeof form.reason === "string" ? form.reason.trim() : "";
  if (!(await passesTurnstile(c.env, form["cf-turnstile-response"], "report", c.req.header("cf-connecting-ip")))) {
    return reportPage(c, log.id, { reason, text: words.person, status: 400 });
  }
  if (reason === "") return reportPage(c, log.id, { text: words.noReason, status: 400 });
  if (reason.length > maxReason) return reportPage(c, log.id, { reason, text: words.longReason, status: 400 });

  // Reports are anonymous, so only the service role writes them; the database's own daily pool for
  // reports still applies, and the form has the per-address limit of every form.
  let res: Response;
  try {
    res = await privileged(c.env, "/reports", {
      method: "POST",
      headers: { "content-type": "application/json", prefer: "return=minimal" },
      body: JSON.stringify({ log_id: log.id, reason }),
    });
  } catch (err) {
    console.error("reports: the database did not answer", err);
    throw unavailable();
  }
  const refused = await writeRefusal(res);
  if (refused) return notice(c, refused.status, "limit", refused.message);
  if (!res.ok) {
    console.error("reports: the database answered", res.status, await res.text());
    throw unavailable();
  }
  return notice(c, 200, "report", words.reported, html`<p><a href="/">Back to sudo.food</a></p>`);
});

// --- /admin: the owner, vouched for by Cloudflare Access, hides, shows again or deletes logs ---

const ownerOnly = (c: Context) => notice(c, 403, "admin", words.ownerOnly);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

webPages.use("/admin/*", async (c, next) => ((await isOwner(c.env, c.req.raw)) ? next() : ownerOnly(c)));

// Asks before a delete, which cannot be undone.
const confirmDelete = new Markup(
  `for (const form of document.querySelectorAll("form[data-confirm]")) form.addEventListener("submit", (event) => { if (!confirm(form.dataset.confirm)) event.preventDefault(); });`,
);

webPages.get("/admin", async (c) => {
  const logs = await moderationQueue(c.env);
  const rows = logs.map((log) => {
    const title = catalog.get(log.recipe_id)?.title ?? log.recipe_id;
    const reports = log.report_count === 1 ? "1 report" : `${log.report_count} reports`;
    return panel(
      log.hidden ? "hidden" : reports,
      html`<p class="row"><span>${log.hidden ? title : html`<a href="/cooks/${log.id}">${title}</a>`} by ${log.handle}</span><span>${log.rating}/5</span></p>
<p class="dim">${log.created_at.slice(0, 10)} · ${reports}${log.hidden ? " · hidden" : ""}</p>
${log.reasons.map((reason) => html`<p class="message">${reason}</p>`)}
${log.notes ? html`<p>${log.notes}</p>` : ""}
${log.changes ? html`<p><span class="dim">changes:</span> ${log.changes}</p>` : ""}
<div class="actions">
${
  log.hidden
    ? html`<form method="post" action="/admin/logs/${log.id}/show"><button type="submit">Show again</button></form>`
    : html`<form method="post" action="/admin/logs/${log.id}/hide"><button type="submit">Hide</button></form>`
}
<form method="post" action="/admin/logs/${log.id}/delete" data-confirm="Delete this cook log and its photo for good?"><button type="submit" class="quiet">Delete</button></form>
</div>`,
    );
  });
  return renderPage(c, {
    title: "admin",
    scripts: confirmDelete,
    body: html`${panel("admin", html`<h1>Cook logs</h1><p class="dim">Most reports first, then newest. Hidden logs show only here, until you show them again.</p>`)}${
      rows.length > 0 ? rows : panel("empty", html`<p>No cook logs yet.</p>`)
    }`,
  });
});

webPages.post("/admin/logs/:id/:action", async (c) => {
  if (c.req.header("origin") !== readConfig(c.env).publicOrigin) return notice(c, 403, "refused", words.formExpired);
  const id = c.req.param("id");
  const action = c.req.param("action");
  if (!uuid.test(id) || (action !== "hide" && action !== "show" && action !== "delete")) return notFoundPage(c);
  if (action !== "delete") {
    return (await setHidden(c.env, id, action === "hide")) ? c.redirect("/admin", 303) : notice(c, 404, "admin", words.gone);
  }
  const deleted = await deleteLog(c.env, id);
  if (deleted === "photo kept") return notice(c, 503, "admin", words.photoKept);
  return deleted === "gone" ? notice(c, 404, "admin", words.gone) : c.redirect("/admin", 303);
});

// --- the private "add a photo" link ---

// The log a link may add a photo to: signed, not expired, shown to the public, and without a photo yet.
async function openLog(env: Env, link: string): Promise<string | undefined> {
  const id = await checkPhotoLink(env, link);
  if (!id) return undefined;
  const log = await publicLog(env, id);
  return log && log.photo_key === null ? id : undefined;
}

function uploadPage(c: PageContext, text?: string, status = 200) {
  return renderPage(c, {
    title: "Add a photo",
    status,
    turnstile: true,
    body: panel(
      "photo",
      html`<h1>Add a photo of your cook</h1>
<p class="dim">One photo: JPEG, PNG or WebP under 5 MB. Location and camera data are removed before anyone sees it.</p>
${text ? html`<p class="message">${text}</p>` : ""}
<form method="post" enctype="multipart/form-data">
<label for="photo">photo</label>
<input id="photo" name="photo" type="file" accept="image/jpeg,image/png,image/webp" required>
<div class="cf-turnstile" data-sitekey="${c.env.TURNSTILE_SITE_KEY}" data-action="photo"></div>
<button type="submit">Add photo</button>
</form>`,
    ),
  });
}

const expired = (c: Context, status = 410) => notice(c, status, "photo", words.expired);
const badFile = (c: PageContext, status: number) => uploadPage(c, words.badFile, status);
const storageFailed = (c: Context) => notice(c, 503, "photo", words.storageFailed);

function positive(env: Env, name: "PHOTO_MAX_BYTES" | "UPLOAD_TIMEOUT_SECONDS"): number {
  const value = Number(env[name]);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a whole number above 0.`);
  return value;
}

// The request body, read with a size cap and a deadline: a large or stalled upload is never held whole.
async function readCapped(body: ReadableStream<Uint8Array> | null, limit: number, ms: number): Promise<Uint8Array | "too large" | "too slow"> {
  const parts: Uint8Array[] = [];
  let size = 0;
  if (body) {
    const reader = body.getReader();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"too slow">((resolve) => {
      timer = setTimeout(() => resolve("too slow"), ms);
    });
    try {
      for (;;) {
        const next = await Promise.race([reader.read(), late]);
        if (next === "too slow") return next;
        if (next.done) break;
        size += next.value.length;
        if (size > limit) return "too large";
        parts.push(next.value);
      }
    } finally {
      clearTimeout(timer);
      await reader.cancel().catch(() => undefined);
    }
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

// A random name, so the key the public log shows tells nothing and leads to nothing else.
function randomKey(type: PhotoType): string {
  const hex = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex}.${extensions[type]}`;
}

async function removeStored(env: Env, key: string): Promise<void> {
  try {
    const res = await privilegedStorage(env, `/object/photos/${key}`, { method: "DELETE" });
    await res.body?.cancel();
  } catch (err) {
    console.error("photos: could not remove an unattached photo", key, err);
  }
}

webPages.get("/photos/add/:link", async (c) => ((await openLog(c.env, c.req.param("link"))) ? uploadPage(c) : expired(c)));

webPages.post("/photos/add/:link", async (c) => {
  if (c.req.header("origin") !== readConfig(c.env).publicOrigin) return expired(c, 403);
  const id = await openLog(c.env, c.req.param("link"));
  if (!id) return expired(c);
  const refused = await uploadRefusal(c.env, id);
  if (refused) return notice(c, refused.status, "limit", refused.message);

  // The form around the photo adds a few hundred bytes; 64 KiB leaves room for any browser's.
  const max = positive(c.env, "PHOTO_MAX_BYTES");
  const limit = max + 65_536;
  const body =
    Number(c.req.header("content-length") ?? 0) > limit
      ? "too large"
      : await readCapped(c.req.raw.body, limit, positive(c.env, "UPLOAD_TIMEOUT_SECONDS") * 1000);
  if (body === "too large") return badFile(c, 413);
  if (body === "too slow") return uploadPage(c, words.tooSlow, 408);
  let form: FormData;
  try {
    form = await new Response(body, { headers: { "content-type": c.req.header("content-type") ?? "" } }).formData();
  } catch {
    return badFile(c, 400);
  }

  if (!(await passesTurnstile(c.env, form.get("cf-turnstile-response"), "photo", c.req.header("cf-connecting-ip")))) {
    return uploadPage(c, words.person, 400);
  }
  const file = form.get("photo");
  if (!(file instanceof File)) return badFile(c, 400);
  if (file.size > max) return badFile(c, 413);
  const photo = stripMetadata(new Uint8Array(await file.arrayBuffer()));
  if (!photo) return badFile(c, 400);

  // Store first, then attach while the log is still shown and has no photo, in one filtered update.
  // A failure anywhere leaves the log as it was, and the same link works again.
  const key = randomKey(photo.type);
  try {
    const stored = await privilegedStorage(c.env, `/object/photos/${key}`, {
      method: "POST",
      headers: { "content-type": photo.type, "x-upsert": "false" },
      body: photo.bytes,
    });
    if (!stored.ok) {
      console.error("photos: storage answered", stored.status, await stored.text());
      return storageFailed(c);
    }
  } catch (err) {
    console.error("photos: storage did not answer", err);
    return storageFailed(c);
  }

  const attached = await attach(c.env, id, key);
  if (attached instanceof ApiError) {
    await removeStored(c.env, key);
    return notice(c, attached.status, "limit", attached.message);
  }
  if (attached === "attached") return notice(c, 200, "photo", "Photo added.", html`<p><a href="/cooks/${id}">See your cook log</a></p>`);
  if (attached === "unknown") {
    console.error("photos: kept a photo whose attach is unknown", key);
  } else {
    await removeStored(c.env, key);
  }
  return attached === "taken" ? expired(c) : storageFailed(c);
});

// Attaches the stored photo while the log is shown and has none, in one filtered update. When the
// answer is lost, the log is read again: the update may have happened all the same.
// A limit the database holds at the attach (a parallel upload passed the check first) is its refusal.
async function attach(env: Env, id: string, key: string): Promise<"attached" | "taken" | "failed" | "unknown" | ApiError> {
  let res: Response;
  let rows: unknown[] = [];
  try {
    res = await privileged(env, `/cook_logs?id=eq.${id}&photo_key=is.null&hidden=is.false&deleted_at=is.null&select=id`, {
      method: "PATCH",
      headers: { "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify({ photo_key: key }),
    });
    if (res.ok) rows = (await res.json()) as unknown[];
  } catch (err) {
    console.error("photos: the attach got no answer", err);
    const current = await storedKey(env, id);
    return current === undefined ? "unknown" : current === key ? "attached" : "failed";
  }
  if (!res.ok) {
    const refused = await writeRefusal(res);
    if (refused) return refused;
    console.error("photos: the database answered", res.status, await res.text());
    return "failed";
  }
  return rows.length > 0 ? "attached" : "taken";
}

// The log's photo key as the database holds it now, or undefined when it cannot be read.
async function storedKey(env: Env, id: string): Promise<string | null | undefined> {
  try {
    const res = await privileged(env, `/cook_logs?id=eq.${id}&select=photo_key`);
    if (!res.ok) throw new Error(`the database answered ${res.status}`);
    const [row] = (await res.json()) as { photo_key: string | null }[];
    return row?.photo_key ?? null;
  } catch (err) {
    console.error("photos: could not read the log again", err);
    return undefined;
  }
}

// --- photos: served only through the Worker, and only while their log is public ---

const photoKey = /^[0-9a-f]{32}\.(jpg|png|webp)$/;
const typeOf: Record<string, PhotoType> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };

// Each photo is fetched from Storage once per Cloudflare location, then served from its cache with no
// Supabase egress (src/photos/cache.ts). The public check comes first on every view, so a hidden photo
// answers 404 even while a copy is cached. Browsers and shared caches get a short life of their own, so
// a photo the owner hides leaves them soon after.
const photoHeaders = (type: PhotoType, cacheControl: string) => ({
  "content-type": type,
  "content-disposition": "inline",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
  "cache-control": cacheControl,
});
const servedLife = "public, max-age=300";

webPages.get("/photos/:key", async (c) => {
  const key = c.req.param("key");
  const extension = photoKey.exec(key)?.[1];
  if (!extension || !(await photoIsPublic(c.env, key))) return notFoundPage(c);
  const type = typeOf[extension]!;

  const cached = await cachedPhoto(c.env, key);
  if (cached) return new Response(cached.body, { headers: photoHeaders(type, servedLife) });

  let res: Response;
  try {
    res = await privilegedStorage(c.env, `/object/photos/${key}`);
  } catch (err) {
    console.error("photos: storage did not answer", err);
    throw unavailable();
  }
  if (!res.ok) {
    await res.body?.cancel();
    if (res.status < 500) return notFoundPage(c);
    console.error("photos: storage answered", res.status);
    throw unavailable();
  }
  // Read whole (at most PHOTO_MAX_BYTES), so the cache holds the photo before the next view asks.
  const bytes = await res.arrayBuffer();
  await keepPhoto(c.env, key, new Response(bytes, { headers: photoHeaders(type, storedLife) }));
  return new Response(bytes, { headers: photoHeaders(type, servedLife) });
});

// --- the suggest form: a signed-in cook sends a recipe, which becomes a GitHub issue for the owner ---

const suggestPath = "/forms/suggest";
// The recipe and Turnstile's answer, with room to spare: GitHub takes an issue body of 65,536 characters.
const maxSuggestBytes = 200_000;

function suggestPage(c: PageContext, options: { recipe?: string; text?: string; status?: number } = {}) {
  return renderPage(c, {
    title: "Suggest a recipe",
    status: options.status ?? 200,
    turnstile: true,
    body: panel(
      "suggest",
      html`<h1>Suggest a recipe</h1>
<p class="dim">Paste the recipe as JSON, weights in grams. The owner reviews it on GitHub; it shows in the cookbook once approved.</p>
${options.text ? html`<p class="message">${options.text}</p>` : ""}
<form method="post">
<label for="recipe">recipe</label>
<textarea id="recipe" name="recipe" rows="16" required>${options.recipe ?? ""}</textarea>
<div class="cf-turnstile" data-sitekey="${c.env.TURNSTILE_SITE_KEY}" data-action="suggest"></div>
<button type="submit">Send suggestion</button>
</form>`,
    ),
  });
}

webPages.get(suggestPath, async (c) => {
  if (!(await currentSession(c))) return c.redirect(`/auth/sign-in?next=${encodeURIComponent(suggestPath)}`, 303);
  return suggestPage(c);
});

webPages.post(suggestPath, async (c) => {
  if (c.req.header("origin") !== readConfig(c.env).publicOrigin) return notice(c, 403, "refused", words.formExpired);
  if (Number(c.req.header("content-length") ?? 0) > maxSuggestBytes) return suggestPage(c, { text: tooLong, status: 413 });
  const session = await currentSession(c);
  if (!session) return notice(c, 403, "refused", words.signedOut);
  const form = await c.req.parseBody();
  const recipe = typeof form.recipe === "string" ? form.recipe : "";
  if (!(await passesTurnstile(c.env, form["cf-turnstile-response"], "suggest", c.req.header("cf-connecting-ip")))) {
    return suggestPage(c, { recipe, text: words.person, status: 400 });
  }
  let input: unknown;
  try {
    input = JSON.parse(recipe);
  } catch {
    return suggestPage(c, { recipe, text: words.notJson, status: 400 });
  }
  try {
    const sent = await suggest(c.env, session, input);
    return notice(
      c,
      201,
      "suggest",
      `Sent as issue #${sent.issue_number}. The owner reviews it; once approved, it shows in the cookbook.`,
      html`<p><a href="${sent.issue_url}">Follow it on GitHub</a></p>`,
    );
  } catch (err) {
    if (err instanceof ApiError && err.status !== 401) return suggestPage(c, { recipe, text: err.message, status: err.status });
    if (err instanceof ApiError) return notice(c, 403, "refused", words.signedOut);
    throw err;
  }
});
