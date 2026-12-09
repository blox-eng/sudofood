import { type Context, Hono } from "hono";
import { columns, type Row } from "../api/attachment.ts";
import { ApiError, unavailable } from "../api/errors.ts";
import { confirmUpload } from "../api/routes/attachments.ts";
import { checkSigned, sign } from "../auth/session.ts";
import { readConfig } from "../config.ts";
import { writeRefusal } from "../limits.ts";
import { storageFetch, uploadKey } from "../storage.ts";
import { privileged } from "../store/privileged.ts";
import { passesTurnstile } from "../turnstile.ts";
import { html, panel, renderPage } from "../web/layout.ts";

export const photoLinkMs = 24 * 60 * 60 * 1000;
const purpose = "photo-link";

// The cook's private "add a photo" link to one cook, good for 24 hours: the cook id, the expiry and
// their HMAC. The page at /photos/add/<signed> uploads as that cook's user and links the photo to it.
export async function photoLink(env: Env, cookId: string, now = Date.now()): Promise<{ url: string; expires_at: string }> {
  const expires = Math.floor((now + photoLinkMs) / 1000);
  const signature = await sign(env, [purpose, cookId, String(expires)]);
  return { url: `${readConfig(env).publicOrigin}/photos/add/${cookId}.${expires}.${signature}`, expires_at: new Date(expires * 1000).toISOString() };
}

const signed = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([1-9][0-9]{9})\.([A-Za-z0-9_-]{43})$/;

// The cook id of a link that is well formed, signed for photos and not yet expired; undefined otherwise.
async function checkPhotoLink(env: Env, value: string, now = Date.now()): Promise<string | undefined> {
  const [, cookId, expires, signature] = signed.exec(value) ?? [];
  if (!cookId || !expires || Number(expires) * 1000 <= now) return undefined;
  return (await checkSigned(env, [purpose, cookId, expires], signature)) ? cookId : undefined;
}

// --- the page: it prepares, uploads and confirms through the service key, as the cook's user ---

type Linked = { cookId: string; userId: string };

const words = {
  expired: "This photo link expired. Ask your assistant for a new one.",
  badFile: "Photos must be JPEG, PNG or WebP under 5 MB.",
  person: "Confirm you're a person, then send again.",
  full: "This cook holds 50 photos already.",
  added: "Photo added. Your assistant can show it with the cook now.",
};

// The cook a link names, while it exists.
async function linkedCook(env: Env, link: string): Promise<Linked | undefined> {
  const cookId = await checkPhotoLink(env, link);
  if (cookId === undefined) return undefined;
  const res = await privileged(env, `/cooks?id=eq.${cookId}&select=user_id`);
  if (!res.ok) {
    console.error("photos: the database answered a cook read", res.status, await res.text());
    throw unavailable();
  }
  const [row] = (await res.json()) as { user_id: string }[];
  return row && { cookId, userId: row.user_id };
}

const notice = (c: Context, status: number, text: string) =>
  renderPage(c, { title: "photo", status, body: panel("photo", html`<p class="message">${text}</p>`) });

const expired = (c: Context, status = 410) => notice(c, status, words.expired);

function uploadPage(c: Context<{ Bindings: Env }>, text?: string, status = 200) {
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

// The request body up to limit bytes; undefined past it, so a large upload is never held whole.
async function readCapped(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | undefined> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of body ?? []) {
    size += part.length;
    if (size > limit) return undefined;
    parts.push(part);
  }
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

async function prepare(env: Env, userId: string): Promise<Row> {
  const res = await privileged(env, `/attachments?select=${columns}`, {
    method: "POST",
    headers: { prefer: "return=representation", "content-type": "application/json" },
    body: JSON.stringify({ user_id: userId }),
  });
  if (!res.ok) {
    const refused = await writeRefusal(res);
    if (refused) throw refused;
    console.error("photos: the database answered a prepare", res.status, await res.text());
    throw unavailable();
  }
  return ((await res.json()) as Row[])[0]!;
}

// Adds the file to the cook's attachment_ids, only while the list is the one just read, so a
// concurrent change is never lost: it is read again.
async function link(env: Env, { cookId, userId }: Linked, fileId: string): Promise<"linked" | "full" | "gone"> {
  const cook = `/cooks?id=eq.${cookId}&user_id=eq.${userId}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const read = await privileged(env, `${cook}&select=attachment_ids`);
    if (!read.ok) throw unavailable();
    const [row] = (await read.json()) as { attachment_ids: string[] }[];
    if (row === undefined) return "gone";
    const res = await privileged(env, `${cook}&attachment_ids=eq.{${row.attachment_ids.join(",")}}&select=id`, {
      method: "PATCH",
      headers: { prefer: "return=representation", "content-type": "application/json" },
      body: JSON.stringify({ attachment_ids: [...row.attachment_ids, fileId] }),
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

export const photoPages = new Hono<{ Bindings: Env }>();

photoPages.get("/photos/add/:link", async (c) => ((await linkedCook(c.env, c.req.param("link"))) ? uploadPage(c) : expired(c)));

photoPages.post("/photos/add/:link", async (c) => {
  if (c.req.header("origin") !== readConfig(c.env).publicOrigin) return expired(c, 403);
  const linked = await linkedCook(c.env, c.req.param("link"));
  if (linked === undefined) return expired(c);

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

  let linkedAs: Awaited<ReturnType<typeof link>>;
  try {
    const pending = await prepare(c.env, linked.userId);
    const sent = await storageFetch(c.env, "PUT", uploadKey(pending.id), { body: await file.arrayBuffer() });
    if (!sent.ok) {
      console.error("photos: Storage answered an upload", sent.status, await sent.text());
      throw unavailable();
    }
    linkedAs = await link(c.env, linked, (await confirmUpload(c.env, pending, linked.userId)).id);
  } catch (err) {
    // A photo the confirm refuses, or the hourly limit: the form again, with the reason.
    if (err instanceof ApiError && err.status < 500) return uploadPage(c, err.message, err.status);
    throw err;
  }
  if (linkedAs === "gone") return expired(c);
  if (linkedAs === "full") return notice(c, 409, words.full);
  return notice(c, 200, words.added);
});
