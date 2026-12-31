import { type Context, Hono } from "hono";
import { columns, contentUrl, type Row } from "../api/attachment.ts";
import { ApiError, photosMessage, unavailable } from "../api/errors.ts";
import { confirmUpload } from "../api/routes/attachments.ts";
import { cookFull } from "../api/routes/cooks.ts";
import { checkPlaces, noPhoto, photoTarget, placePhotos, type Target } from "../api/routes/photos.ts";
import { checkSigned, currentSession, sign } from "../auth/session.ts";
import type { ApiEnv } from "../auth/verify.ts";
import type { PhotoType } from "./strip.ts";
import { photosReady, readConfig } from "../config.ts";
import { writeRefusal } from "../limits.ts";
import { storageFetch, uploadKey } from "../storage.ts";
import { privileged } from "../store/privileged.ts";
import { passesTurnstile } from "../turnstile.ts";
import { html, type Markup, panel, renderPage } from "../web/layout.ts";
import { readCapped } from "./fetch-link.ts";
import { maxPhotos, maxSend, photoTooBig, photoTypes, tooManySent, tooMuchSent } from "./send.ts";

export const photoLinkMs = 24 * 60 * 60 * 1000;
const purpose = "photo-link";

// The cook's private "add a photo" link to one cook, good for 24 hours or one photo, whichever comes
// first: the cook id, the expiry and their HMAC. The page at /photos/add/<signed> uploads as that
// cook's user and links the photo to it.
export async function photoLink(env: Env, cookId: string, now = Date.now()): Promise<{ url: string; expires_at: string }> {
  const expires = Math.floor((now + photoLinkMs) / 1000);
  const signature = await sign(env, [purpose, cookId, String(expires)]);
  return { url: `${readConfig(env).publicOrigin}/photos/add/${cookId}.${expires}.${signature}`, expires_at: new Date(expires * 1000).toISOString() };
}

const signed = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([1-9][0-9]{9})\.([A-Za-z0-9_-]{43})$/;

// The cook id and expiry of a link that is well formed, signed for photos and not yet expired.
async function checkPhotoLink(env: Env, value: string, now = Date.now()): Promise<{ cookId: string; expires: string } | undefined> {
  const [, cookId, expires, signature] = signed.exec(value) ?? [];
  if (!cookId || !expires || Number(expires) * 1000 <= now) return undefined;
  return (await checkSigned(env, [purpose, cookId, expires], signature)) ? { cookId, expires: new Date(Number(expires) * 1000).toISOString() } : undefined;
}

// The cook's "add photos" link to one recipe (r) or cook (c) of theirs, good for 24 hours: the kind,
// the id, the expiry and their HMAC. The kind is signed, so a recipe's link never opens a cook. The
// page at /photos/add/<signed> writes as the cook signed in on it, and only when the target is theirs.
// A link for one step names it in signed parts of its own, s3 and a mark of the step's label, and its page
// puts every photo there, as long as step 3 is still that step.
export async function photosLink(env: Env, kind: "r" | "c", id: string, step?: { n: number; label: string }, now = Date.now()): Promise<{ url: string; expires_at: string }> {
  const expires = Math.floor((now + photoLinkMs) / 1000);
  const parts = [kind, id, ...(step === undefined ? [] : [`s${step.n}`, await labelMark(env, step.label)]), String(expires)];
  const signature = await sign(env, [manyPurpose, ...parts]);
  return { url: `${readConfig(env).publicOrigin}/photos/add/${parts.join(".")}.${signature}`, expires_at: new Date(expires * 1000).toISOString() };
}

const manyPurpose = "photo-link-many";
const labelMark = async (env: Env, label: string) => (await sign(env, ["photo-link-step", label])).slice(0, 12);
const many = /^(?:r\.([a-z0-9]+(?:-[a-z0-9]+)*)|c\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))(?:\.s([1-9][0-9]{0,3})(?:\.([A-Za-z0-9_-]{12}))?)?\.([1-9][0-9]{9})\.([A-Za-z0-9_-]{43})$/;
const isMany = (value: string) => /^[rc]\./.test(value);

type LinkedTo = { sent: { recipe_id: string } | { cook_id: string }; step?: number; mark?: string };

// The target, and the step if any, a well-formed link signed for it names, or why not: one sudo.food did not sign, or expired.
async function checkPhotosLink(env: Env, value: string, now = Date.now()): Promise<LinkedTo | "invalid" | "expired"> {
  const [, recipe, cook, step, mark, expires, signature] = many.exec(value) ?? [];
  if (!expires || !signature) return "invalid";
  const [kind, id] = recipe ? ["r", recipe] : ["c", cook!];
  if (!(await checkSigned(env, [manyPurpose, kind, id, ...(step ? [`s${step}`] : []), ...(mark ? [mark] : []), expires], signature))) return "invalid";
  if (Number(expires) * 1000 <= now) return "expired";
  return { sent: recipe ? { recipe_id: recipe } : { cook_id: cook! }, ...(step && { step: Number(step) }), ...(mark && { mark }) };
}

// --- the page: it prepares, uploads and confirms through the service key, as the cook's user ---

type Linked = { cookId: string; userId: string; expires: string };
type CookState = { user_id: string; hidden: boolean; photo_link_spent_until: string | null; attachment_ids: string[] };

const words = {
  invalid: "This photo link is not one sudo.food made. Ask your assistant for a new one.",
  signIn: "Sign in to sudo.food as the cook who asked for this link, then open it again.",
  stranger: "This photo link is for another sudo.food account. Sign out, sign in as the cook who asked for it, then open the link again.",
  expired: "This photo link expired. Ask your assistant for a new one.",
  noStep: (step: number) => `There is no step ${step} any more. Ask your assistant for a new link.`,
  otherStep: (step: number) => `Step ${step} is another step now, so no photo was added. Ask your assistant for a new link.`,
  used: "This photo link was already used. Ask your assistant for a new one.",
  badFile: "Photos must be JPEG, PNG or WebP under 5 MB.",
  changed: "The recipe changed while the photos were sent, so none was added. Send them again.",
  changedBefore: "The recipe changed since you opened this page, so no photo was added. Reload the page, then send it again.",
  signInAsAuthor: "Sign in to sudo.food as the recipe's author, then send the photo again.",
  notAuthor: "This recipe is not yours. Only its author adds photos to it.",
  notFromPage: "Send photos from the recipe's own page.",
  person: "Confirm you're a person, then send again.",
  full: cookFull,
  added: "Photo added. Your assistant can show it with the cook now.",
};

async function readCook(env: Env, query: string): Promise<CookState | undefined> {
  const res = await privileged(env, `/cooks?${query}&select=user_id,hidden,photo_link_spent_until,attachment_ids`);
  if (!res.ok) {
    console.error("photos: the database answered a cook read", res.status, await res.text());
    throw unavailable();
  }
  return ((await res.json()) as CookState[])[0];
}

// A link spends itself on the photo it adds, and spends every older link to its cook with it.
const spent = (cook: CookState, expires: string) =>
  cook.photo_link_spent_until !== null && Date.parse(cook.photo_link_spent_until) >= Date.parse(expires);

// The cook a link names while it exists, is not hidden, and the link has added no photo yet.
async function linkedCook(env: Env, link: string): Promise<Linked | "expired" | "used"> {
  const checked = await checkPhotoLink(env, link);
  if (checked === undefined) return "expired";
  const cook = await readCook(env, `id=eq.${checked.cookId}`);
  if (cook === undefined || cook.hidden) return "expired";
  if (spent(cook, checked.expires)) return "used";
  return { ...checked, userId: cook.user_id };
}

const notice = (c: Context, status: number, text: string) =>
  renderPage(c, { title: "photo", status, body: panel("photo", html`<p class="message">${text}</p>`) });

const refused = (c: Context, why: "expired" | "used") => notice(c, 410, words[why]);

function uploadPage(c: Context<ApiEnv>, text?: string, status = 200) {
  return renderPage(c, {
    title: "Add a photo",
    status,
    turnstile: true,
    body: panel(
      "photo",
      html`<h1>Add a photo of your cook</h1>
<p class="dim">One photo: JPEG, PNG or WebP under 5 MB. Location and camera data are removed before anyone sees it.
This link works for 24 hours or one photo, whichever comes first, even after you sign out.</p>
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

async function prepare(env: Env, userId: string, bytes: number): Promise<Row> {
  const res = await privileged(env, `/attachments?select=${columns}`, {
    method: "POST",
    headers: { prefer: "return=representation", "content-type": "application/json" },
    body: JSON.stringify({ user_id: userId, bytes }),
  });
  if (!res.ok) {
    const refused = await writeRefusal(res);
    if (refused) throw refused;
    console.error("photos: the database answered a prepare", res.status, await res.text());
    throw unavailable();
  }
  return ((await res.json()) as Row[])[0]!;
}

// A file the link could not add: its row goes, and the hourly cron removes what Storage holds.
async function discard(env: Env, fileId: string, userId: string) {
  const res = await privileged(env, `/attachments?id=eq.${fileId}&user_id=eq.${userId}`, { method: "DELETE" });
  if (!res.ok) console.error("photos: the database answered a discard", fileId, res.status, await res.text());
}

// Adds the file to the cook's attachment_ids and spends the link, in one write that holds only while
// the cook is visible, the link unspent and the list the one just read, so a concurrent change is
// never lost: it is read again.
async function link(env: Env, { cookId, userId, expires }: Linked, fileId: string): Promise<"linked" | "full" | "expired" | "used"> {
  const cook = `id=eq.${cookId}&user_id=eq.${userId}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await readCook(env, cook);
    if (row === undefined || row.hidden) return "expired";
    if (spent(row, expires)) return "used";
    const unspent = `or=(photo_link_spent_until.is.null,photo_link_spent_until.lt.${encodeURIComponent(expires)})`;
    const res = await privileged(env, `/cooks?${cook}&hidden=is.false&${unspent}&attachment_ids=eq.{${row.attachment_ids.join(",")}}&select=id`, {
      method: "PATCH",
      headers: { prefer: "return=representation", "content-type": "application/json" },
      body: JSON.stringify({ attachment_ids: [...row.attachment_ids, fileId], photo_link_spent_until: expires }),
    });
    if (!res.ok) {
      const { code } = (await res.json().catch(() => ({}))) as { code?: string };
      if (code === "23514") return "full";
      console.error("photos: the database answered a link", res.status, code);
      throw unavailable();
    }
    if (((await res.json()) as unknown[]).length > 0) return "linked";
  }
  throw unavailable();
}

// A refusal the cook can act on, as opposed to sudo.food failing: any 4xx, the day's pool (503) and
// the storage ceiling (507).
const isRefusal = (err: unknown): err is ApiError =>
  err instanceof ApiError && (err.status < 500 || err.slug === "daily-limit" || err.slug === "storage-full");

// --- the page for several photos: it writes as the cook signed in on it, through add_photo's own code ---

// only: the one place of a step's link, which its page never asks about.
type Opened = { target: Target; only?: Target["choices"][number] } | { status: 401 | 403 | 404 | 410 | 412; text: string; signIn?: boolean };

// The link's target, read as the signed-in cook, or what the page says instead.
async function opened(c: Context<ApiEnv>, link: string): Promise<Opened> {
  const linked = await checkPhotosLink(c.env, link);
  if (linked === "invalid") return { status: 404, text: words.invalid };
  if (linked === "expired") return { status: 410, text: words.expired };
  const session = await currentSession(c);
  if (session === null) return { status: 401, text: words.signIn, signIn: true };
  c.set("cook", session);
  try {
    const target = await photoTarget(c, linked.sent);
    if (linked.step === undefined) return { target };
    const only = target.choices.find((choice) => choice.place === `step:${linked.step}`);
    if (only === undefined) return { status: 410, text: words.noStep(linked.step) };
    // A link signed before links held a mark goes by the number alone.
    if (linked.mark && linked.mark !== (await labelMark(c.env, target.steps[linked.step - 1]!.label))) return { status: 412, text: words.otherStep(linked.step) };
    return { target, only };
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return { status: 403, text: words.stranger };
    throw err;
  }
}

type Placing = Extract<Opened, { target: Target }>;

function closed(c: Context<ApiEnv>, { status, text, signIn }: Exclude<Opened, Placing>) {
  const path = new URL(c.req.url).pathname;
  const link = signIn ? html`<p><a href="/auth/sign-in?next=${encodeURIComponent(path)}">Sign in</a></p>` : "";
  return renderPage(c, { title: "photos", status, body: panel("photos", html`<p class="message">${text}</p>${link}`) });
}

const rows = Array.from({ length: maxPhotos }, (_, i) => i + 1);
const shownRows = 3;

// The request's body, refused past limit bytes as it streams in, so it is never held whole beside its parse.
function capped(body: ReadableStream<Uint8Array> | null, limit: number): { body: ReadableStream<Uint8Array> | null; over: () => boolean } {
  let size = 0;
  const cap = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, out) {
      size += chunk.byteLength;
      if (size > limit) out.error(new Error("over the limit"));
      else out.enqueue(chunk);
    },
  });
  return { body: body?.pipeThrough(cap) ?? null, over: () => size > limit };
}

function photosPage(c: Context<ApiEnv>, { target, only }: Placing, text?: string, status = 200) {
  const limits = `Up to ${maxPhotos} photos and 20 MB in one send: JPEG, PNG or WebP under 5 MB each. Location and camera data are removed before anyone sees them.`;
  const page = (heading: string, how: string, fields: Markup) =>
    renderPage(c, {
      title: "Add photos",
      status,
      turnstile: true,
      body: panel(
        "photos",
        html`<h1>${heading}</h1>
<p class="dim">${limits}
${how} This link works for 24 hours, while you are signed in as yourself.</p>
${text ? html`<p class="message">${text}</p>` : ""}
<form method="post" enctype="multipart/form-data">
${fields}
<div class="cf-turnstile" data-sitekey="${c.env.TURNSTILE_SITE_KEY}" data-action="photo"></div>
<button type="submit">Add photos</button>
</form>`,
      ),
    });
  if (only) {
    const field = html`<label for="photos">photos</label>
<input id="photos" name="photos" type="file" accept="${photoTypes.join(",")}" multiple required>`;
    return page(`Add photos to ${only.label.replace("Step", "step")}`, `They go on ${target.title}.`, field);
  }
  const row = (n: number) => html`<fieldset>
<label for="photo_${n}">photo ${n}</label>
<input id="photo_${n}" name="photo_${n}" type="file" accept="${photoTypes.join(",")}">
<label for="place_${n}">Where does it go?</label>
<select id="place_${n}" name="place_${n}">${target.choices.map(
    (choice) => html`<option value="${choice.place}"${choice.place === target.unplaced ? " selected" : ""}>${choice.label}</option>`,
  )}</select>
</fieldset>`;
  const fields = html`<ul>${[...new Set(target.choices.map((choice) => choice.shows))].map((shows) => html`<li>${shows}</li>`)}</ul>
${rows.slice(0, shownRows).map(row)}
<details><summary>More photos</summary>${rows.slice(shownRows).map(row)}</details>`;
  return page(`Add photos to ${target.title}`, "Pick where each one goes, then send.", fields);
}

const isSent = (file: unknown): file is File => file instanceof File && file.size > 0;

type Sent = { file: File; place: string };
type Taken = Awaited<ReturnType<typeof placePhotos>> | { refused: string; status: number };

// One send, checked and stored on the target, or why nothing was. sentIn finds the photos in the form;
// moved says whether the form is for a step that is another one now.
async function takePhotos(c: Context<ApiEnv>, target: Target, sentIn: (form: FormData) => Sent[], tooBig: string, moved: (form: FormData) => boolean = () => false): Promise<Taken> {
  const max = Number(c.env.PHOTO_MAX_BYTES);
  if (Number(c.req.header("content-length") ?? 0) > maxSend) return { refused: tooMuchSent, status: 413 };
  const sending = capped(c.req.raw.body, maxSend);
  let form: FormData;
  try {
    form = await new Response(sending.body, { headers: { "content-type": c.req.header("content-type") ?? "" } }).formData();
  } catch {
    return sending.over() ? { refused: tooMuchSent, status: 413 } : { refused: words.badFile, status: 400 };
  }
  if (!(await passesTurnstile(c.env, form.get("cf-turnstile-response"), "photo", c.req.header("cf-connecting-ip")))) {
    return { refused: words.person, status: 400 };
  }
  const sent = sentIn(form);
  if (sent.length === 0) return { refused: noPhoto, status: 400 };
  if (sent.length > maxPhotos) return { refused: tooManySent, status: 400 };
  if (sent.some(({ file }) => file.size > max)) return { refused: tooBig, status: 413 };
  if (moved(form)) return { refused: words.changedBefore, status: 412 };
  const place = sent.map((each) => each.place);
  try {
    checkPlaces(target, place, sent.length);
    return await placePhotos(
      c,
      target,
      place,
      sent.map(({ file }) => async () => ({ bytes: new Uint8Array(await file.arrayBuffer()), type: file.type as PhotoType })),
    );
  } catch (err) {
    // The API's words for this are for an assistant that read the recipe.
    if (err instanceof ApiError && err.status === 412) return { refused: words.changed, status: 412 };
    if (isRefusal(err)) return { refused: err.message, status: err.status };
    throw err;
  }
}

const inOneField = (form: FormData, place: string): Sent[] => form.getAll("photos").filter(isSent).map((file) => ({ file, place }));

async function sendPhotos(c: Context<ApiEnv>, open: Placing): Promise<Response> {
  const { target, only } = open;
  const inRows = (form: FormData) =>
    rows.flatMap((n) => {
      const file = form.get(`photo_${n}`);
      return isSent(file) ? [{ file, place: String(form.get(`place_${n}`) ?? target.unplaced) }] : [];
    });
  const taken = await takePhotos(c, target, only ? (form) => inOneField(form, only.place) : inRows, words.badFile);
  return "refused" in taken ? photosPage(c, open, taken.refused, taken.status) : notice(c, 200, `Photos added. ${taken.message}`);
}

// --- "+ photo" on the recipe page: its script asks whose recipe it is, then sends a step's photos ---

// The recipe as the signed-in cook's own to add photos to, or why it is not. Signed out, it asks nobody.
async function ownRecipeTarget(c: Context<ApiEnv>, recipe_id: string): Promise<{ target: Target } | { status: 401 | 403 | 409; text: string }> {
  const session = await currentSession(c);
  if (session === null) return { status: 401, text: words.signInAsAuthor };
  c.set("cook", session);
  try {
    return { target: await photoTarget(c, { recipe_id }) };
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return { status: 403, text: words.notAuthor };
    if (err instanceof ApiError && err.status === 409) return { status: 409, text: err.message };
    throw err;
  }
}

function answerJson(c: Context<ApiEnv>, body: object, status = 200) {
  c.header("cache-control", "no-store");
  return c.json(body, status as 200);
}

export const photoPages = new Hono<ApiEnv>();

photoPages.use("/photos/add/:link", async (c, next) => {
  if (!photosReady(c.env)) return notice(c, 503, photosMessage);
  await next();
});

photoPages.get("/photos/add/:link", async (c) => {
  if (isMany(c.req.param("link"))) {
    const open = await opened(c, c.req.param("link"));
    return "target" in open ? photosPage(c, open) : closed(c, open);
  }
  const linked = await linkedCook(c.env, c.req.param("link"));
  return typeof linked === "string" ? refused(c, linked) : uploadPage(c);
});

photoPages.post("/photos/add/:link", async (c) => {
  if (isMany(c.req.param("link"))) {
    if (c.req.header("origin") !== readConfig(c.env).publicOrigin) return notice(c, 403, words.invalid);
    const open = await opened(c, c.req.param("link"));
    return "target" in open ? sendPhotos(c, open) : closed(c, open);
  }
  if (c.req.header("origin") !== readConfig(c.env).publicOrigin) return notice(c, 403, words.expired);
  const linked = await linkedCook(c.env, c.req.param("link"));
  if (typeof linked === "string") return refused(c, linked);

  // The form around the photo adds a few hundred bytes; 64 KiB leaves room for any browser's.
  const max = Number(c.env.PHOTO_MAX_BYTES);
  const limit = max + 65_536;
  const body = Number(c.req.header("content-length") ?? 0) > limit ? undefined : await readCapped(c.req.raw.body, limit);
  if (body === undefined) return uploadPage(c, words.badFile, 413);
  let form: FormData;
  try {
    form = await new Response(body, { headers: { "content-type": c.req.header("content-type") ?? "" } }).formData();
  } catch {
    return uploadPage(c, words.badFile, 400);
  }
  if (!(await passesTurnstile(c.env, form.get("cf-turnstile-response"), "photo", c.req.header("cf-connecting-ip")))) {
    return uploadPage(c, words.person, 400);
  }
  const file = form.get("photo");
  if (!(file instanceof File)) return uploadPage(c, words.badFile, 400);
  if (file.size > max) return uploadPage(c, words.badFile, 413);

  let pending: Row;
  try {
    pending = await prepare(c.env, linked.userId, file.size);
  } catch (err) {
    // A limit (the cook's own, the day's pool, the storage ceiling): the form again, with the reason.
    if (isRefusal(err)) return uploadPage(c, err.message, err.status);
    throw err;
  }
  let linkedAs: Awaited<ReturnType<typeof link>>;
  try {
    const sent = await storageFetch(c.env, "PUT", uploadKey(pending.id), { body: await file.arrayBuffer() });
    if (!sent.ok) {
      console.error("photos: Storage answered an upload", sent.status, await sent.text());
      throw unavailable();
    }
    linkedAs = await link(c.env, linked, (await confirmUpload(c.env, pending, linked.userId)).id);
  } catch (err) {
    await discard(c.env, pending.id, linked.userId);
    // A photo the confirm refuses: the form again, with the reason, and the link still unspent.
    if (isRefusal(err)) return uploadPage(c, err.message, err.status);
    throw err;
  }
  if (linkedAs === "linked") return notice(c, 200, words.added);
  await discard(c.env, pending.id, linked.userId);
  return linkedAs === "full" ? notice(c, 409, words.full) : refused(c, linkedAs);
});

// The page's words of a step went through HTML and a form, which may change their white space.
const inOneSpace = (text: string) => text.replaceAll(/\s+/g, " ").trim();
const stepMoved = (target: Target) => (form: FormData) => {
  const step = target.steps[Number(form.get("step")) - 1];
  return step !== undefined && inOneSpace(String(form.get("label") ?? "")) !== inOneSpace(step.label);
};

const recipePhotos = "/photos/recipe/:slug{[a-z0-9]+(?:-[a-z0-9]+)*}";

photoPages.get(recipePhotos, async (c) => {
  const own = photosReady(c.env) && "target" in (await ownRecipeTarget(c, c.req.param("slug")));
  return answerJson(c, { mine: own });
});

photoPages.post(recipePhotos, async (c) => {
  if (c.req.header("origin") !== readConfig(c.env).publicOrigin) return answerJson(c, { message: words.notFromPage }, 403);
  if (!photosReady(c.env)) return answerJson(c, { message: photosMessage }, 503);
  const own = await ownRecipeTarget(c, c.req.param("slug"));
  if (!("target" in own)) return answerJson(c, { message: own.text }, own.status);
  const taken = await takePhotos(c, own.target, (form) => inOneField(form, `step:${form.get("step")}`), photoTooBig, stepMoved(own.target));
  if ("refused" in taken) return answerJson(c, { message: taken.refused }, taken.status);
  return answerJson(c, { photos: taken.added.map(({ id }) => contentUrl(c.env, id)), message: taken.message }, 201);
});
