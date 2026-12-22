import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type ApiEnv, type Cook, readerCook } from "../../auth/verify.ts";
import { assetAllowed, networkMessage, restReadRefusal, writeRefusal } from "../../limits.ts";
import { longWay } from "../../photos/places.ts";
import { type Photo, stripMetadata } from "../../photos/strip.ts";
import { fileKey, signedUrl, storageFetch, uploadKey, uploadSeconds } from "../../storage.ts";
import { db } from "../../store/db.ts";
import { privileged } from "../../store/privileged.ts";
import { deriveKey } from "../../mcp/keys.ts";
import { etagOf, ifMatches } from "../etag.ts";
import { ApiError, errorResponse, serverErrorResponse, strictQuery, unavailable } from "../errors.ts";
import type { FieldList } from "../filter.ts";
import { listQuery, listSchema } from "../list.ts";
import { listResponses, type Read, reader, readList, readRows } from "./catalog.ts";
import { addressed, type Attachment, attachmentSchema, columns, type Row } from "../attachment.ts";

const attachments: FieldList = {
  noun: "attachments",
  fields: {
    id: { column: "id", type: "uuid" },
    status: { column: "status", type: "enum" },
    content_type: { column: "content_type", type: "enum" },
    bytes: { column: "bytes", type: "integer", sort: true },
    created_at: { column: "created_at", type: "date", sort: true },
  },
};

export const photoTypes = ["image/jpeg", "image/png", "image/webp"] as const;
export const photoMessage = "Photos must be JPEG, PNG or WebP under 5 MB.";

const prepareBody = z.strictObject({
  content_type: z.enum(photoTypes, { error: photoMessage }).openapi({ description: "The file's type.", example: "image/jpeg" }),
  bytes: z
    .int({ error: "bytes is the file's size, a whole number." })
    .min(1, { error: "bytes is the file's size, from 1." })
    .openapi({ description: "The file's exact size: upload_url takes a body of this many bytes alone.", example: 245000 }),
});

const confirmBody = z.strictObject({
  status: z.literal("uploaded", { error: 'Send {"status": "uploaded"} once the file is at its upload_url.' }),
});

const attachmentId = z
  .uuid({ error: "An attachment id is a UUID." })
  .openapi({ param: { name: "id", in: "path" }, description: "The attachment's id, a UUID." });

const preparedSchema = z
  .object({
    id: z.uuid(),
    upload_url: z.string().openapi({ description: "Send the file's bytes here with PUT, before expires_at." }),
    expires_at: z.string(),
  })
  .openapi("PreparedUpload");

const cookWrite = { "x-access": "cook", "x-effect": "write" } as const;
const publicRead = { method: "get", "x-access": "public", "x-effect": "read" } as const;

const signedInResponses = {
  401: errorResponse("No sign-in, or one that is not valid for sudo.food. The WWW-Authenticate header says where to sign in."),
  500: serverErrorResponse,
  503: errorResponse("Sign-in is unavailable, or sudo.food is not answering. Try again in a few minutes."),
};
const oneResponses = {
  400: listResponses[400],
  401: listResponses[401],
  404: errorResponse("No file you can read has that id."),
  429: listResponses[429],
  500: listResponses[500],
  503: listResponses[503],
};

export const prepareAttachmentUpload = createRoute({
  ...cookWrite,
  method: "post",
  path: "/attachments",
  operationId: "prepare_attachment_upload",
  summary: "Prepare a file upload",
  description:
    "The first of three steps to add a photo: it returns the attachment's id and an upload_url that lasts 10 minutes. " +
    "Send the file's bytes to upload_url with PUT, then confirm with confirm_attachment_upload. " +
    `${longWay} Needs a sudo.food sign-in.`,
  request: { body: { required: true, content: { "application/json": { schema: prepareBody } } } },
  responses: {
    201: { description: "The attachment, pending, and where to send its bytes.", content: { "application/json": { schema: preparedSchema } } },
    400: errorResponse("The body is not a file to prepare."),
    415: errorResponse("The body is not JSON."),
    422: errorResponse("The file is not a photo, or it is over 5 MB."),
    429: errorResponse("You uploaded too many files in the last hour or today. The detail says when to try again."),
    ...signedInResponses,
    507: errorResponse("sudo.food has no room for more photos right now. Try again in a few days."),
  },
});

export const confirmAttachmentUpload = createRoute({
  ...cookWrite,
  method: "patch",
  path: "/attachments/{id}",
  operationId: "confirm_attachment_upload",
  summary: "Confirm a file upload",
  description:
    'The last of three steps: once the file is at its upload_url, send {"status": "uploaded"}. sudo.food checks that it is a JPEG, ' +
    "PNG or WebP under 5 MB and at most 8,000 pixels on a side and 40 megapixels, removes its GPS and other metadata, and stores it. Then link it with attachment_ids on a cook or an observation. " +
    "With If-Match, it confirms only the attachment of that ETag. " +
    `${longWay} Needs a sudo.food sign-in.`,
  request: {
    params: z.object({ id: attachmentId }),
    headers: z.object({ "if-match": z.string().optional().openapi({ description: "The ETag of the attachment as you read it." }) }),
    body: { required: true, content: { "application/merge-patch+json": { schema: confirmBody }, "application/json": { schema: confirmBody } } },
  },
  responses: {
    200: { description: "The attachment, uploaded.", content: { "application/json": { schema: attachmentSchema } } },
    400: errorResponse("The body is not a confirm."),
    404: errorResponse("No file of yours has that id."),
    409: errorResponse("Another confirm of this file is running. Read the file again in a moment."),
    412: errorResponse("The attachment changed since the ETag in If-Match."),
    415: errorResponse("The body is not JSON."),
    422: errorResponse(
      "Nothing was sent to upload_url, or the file is not the size declared, is not a photo, is over 5 MB, or is over 8,000 pixels on a side or 40 megapixels. The attachment stays pending.",
    ),
    ...signedInResponses,
  },
});

export const getAttachment = createRoute({
  ...publicRead,
  path: "/attachments/{id}",
  operationId: "get_attachment",
  summary: "Get a file",
  description:
    "Returns a file you can read (yours, or one linked to something you can read) with its download_url.",
  request: { params: z.object({ id: attachmentId }) },
  responses: { 200: { description: "The file.", content: { "application/json": { schema: attachmentSchema } } }, ...oneResponses },
});

export const listAttachments = createRoute({
  ...publicRead,
  path: "/attachments",
  operationId: "list_attachments",
  summary: "List files",
  description: "Lists the files you can read, each with its download_url. Filter with Lucene, for example status:uploaded.",
  request: { query: strictQuery(listQuery(attachments).shape) },
  responses: { 200: { description: "A page of files.", content: { "application/json": { schema: listSchema(attachmentSchema) } } }, ...listResponses },
});

export const deleteAttachment = createRoute({
  ...cookWrite,
  method: "delete",
  "x-effect": "destroy",
  path: "/attachments/{id}",
  operationId: "delete_attachment",
  summary: "Delete a file",
  description: "Deletes one of your files. Its download addresses stop working at once. Needs a sudo.food sign-in.",
  request: { params: z.object({ id: attachmentId }) },
  responses: {
    204: { description: "Deleted." },
    400: errorResponse("The id is not a UUID."),
    404: errorResponse("No file of yours has that id."),
    ...signedInResponses,
  },
});

const cardWidths = ["320", "640"] as const;
type CardWidth = (typeof cardWidths)[number];

export const getAttachmentContent = createRoute({
  ...publicRead,
  path: "/attachments/{id}/content",
  operationId: "get_attachment_content",
  summary: "Download a file",
  description:
    "Answers with the bytes of a file you can read. A file anyone may read is kept at the edge; a private one needs your sign-in. " +
    "Through MCP, it returns the file's address as download_url, to fetch with the same sign-in.",
  request: {
    params: z.object({ id: attachmentId }),
    query: z.object({
      w: z.enum(cardWidths, { error: "w is 320 or 640." }).optional().openapi({ description: "A width in pixels, for a card: 320 or 640." }),
    }),
  },
  responses: {
    200: {
      description: "The file, stripped of its metadata; with w, scaled down to that width.",
      content: Object.fromEntries(photoTypes.map((type) => [type, { schema: z.string().openapi({ format: "binary" }) }])),
    },
    ...oneResponses,
  },
});

export const attachmentRoutes = [
  prepareAttachmentUpload,
  confirmAttachmentUpload,
  getAttachment,
  listAttachments,
  deleteAttachment,
  getAttachmentContent,
];

export const noAttachment = (id: string) => new ApiError(404, "not-found", `No file '${id}'.`);

const readOne = async (read: Read, id: string) => (await readRows<Row>(read, `/attachments?select=${columns}&id=eq.${id}`))[0];

async function readable(c: Context<ApiEnv>, id: string): Promise<Row> {
  const row = await readOne(await reader(c), id);
  if (row === undefined) throw noAttachment(id);
  return row;
}

// files/<id> is written once, so a file anyone may read is kept at the edge for a year under its id
// alone: a new query string fetches nothing from Storage. A private file is read from Storage each time.
const contentKey = (url: string, id: string) => new Request(new URL(`/attachments/${id}/content`, url));

// A card-size copy is kept under its width and format, so the delete removes every one of them.
const formats = ["avif", "webp", "original"] as const;
type Format = (typeof formats)[number];
const sizedKey = (url: string, id: string, width: CardWidth, format: Format) =>
  new Request(new URL(`/attachments/${id}/content?w=${width}&f=${format}`, url));
const contentKeys = (url: string, id: string) => [
  contentKey(url, id),
  ...cardWidths.flatMap((width) => formats.map((format) => sizedKey(url, id, width, format))),
];

function formatFor(env: Env, accept: string | undefined): Format {
  if (env.IMAGE_TRANSFORMS !== "on") return "original";
  if (/image\/avif/.test(accept ?? "")) return "avif";
  return /image\/webp/.test(accept ?? "") ? "webp" : "original";
}

const keptForAYear = "public, max-age=31536000, immutable";

// The image service fetches the original back from this route as 127.0.0.1, so every visitor's resize in a
// data centre shares one address. scaled() marks its fetch with its photo's id, signed: the visitor's own
// request was counted already. Anyone can send loopback through /cdn-cgi/image; no one else makes the mark.
export async function resizeMark(env: Env, id: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", await deriveKey(env, "sudofood photo resize v1"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(id))).toBase64({ alphabet: "base64url", omitPadding: true });
}

// Compared whole, in constant time: a guess learns nothing from how long the refusal took.
async function marked(c: Context<ApiEnv>, id: string): Promise<boolean> {
  const sent = new TextEncoder().encode(c.req.query("r") ?? "");
  const want = new TextEncoder().encode(await resizeMark(c.env, id));
  return sent.byteLength === want.byteLength && crypto.subtle.timingSafeEqual(sent, want);
}

// Cloudflare's image service reads the original through this same route, so a deleted or hidden photo
// is refused here before any copy is served.
async function scaled(env: Env, original: string, id: string, width: CardWidth, format: Format): Promise<Response> {
  const image = { width: Number(width), fit: "scale-down", ...(format !== "original" && { format }) } as const;
  const res = await fetch(`${original}?r=${await resizeMark(env, id)}`, { cf: { image } });
  if (!res.ok) {
    console.error("attachments: the image service answered a resize", original, width, res.status, await res.text());
    throw unavailable();
  }
  return new Response(res.body, {
    headers: {
      "content-type": res.headers.get("content-type") ?? "application/octet-stream",
      "cache-control": keptForAYear,
      "x-content-type-options": "nosniff",
      vary: "accept",
    },
  });
}

const resting = "Photos are resting until tomorrow; everything else works.";

// Counts a read from Storage against the reader's share and the day's byte budget (0022, 0023): false past either.
async function withinBudget(env: Env, bytes: number, reader: string | null): Promise<boolean> {
  const res = await privileged(env, "/rpc/record_download", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ file_bytes: bytes, reader }),
  });
  if (!res.ok) {
    console.error("attachments: the database answered a download count", res.status, await res.text());
    throw unavailable();
  }
  return (await res.json()) === true;
}

// A photo anyone may read is a page's file, as the front page's cards load several: ASSET_LIMIT per
// address, before the database is read. A shared photo the edge has not kept, and anything else (a
// private file, an id with no file), is also a REST read with the anonymous minute's limit and the day's
// pool: a burst of misses from one address reads at most that limit's count of files, but nothing caps
// one address's share of the day's bytes.
// The id in lower case, as Storage and the edge cache key it: a UUID in another case is the same file.
async function content(c: Context<ApiEnv>, sent: string, width?: CardWidth): Promise<Response> {
  const id = sent.toLowerCase();
  let caller: Promise<Cook | undefined> | undefined;
  const cook = () => (caller ??= readerCook(c));
  // scaled()'s own fetch of an original: counted where the visitor's request came in.
  const ours = width === undefined && c.req.query("r") !== undefined && (await marked(c, id));
  if (!ours && !(await assetAllowed(c.env, c.req.raw, undefined))) throw new ApiError(429, "rate-limited", networkMessage);
  const shared = await readOne(db(c.env), id);
  if (!shared) {
    const refusal = await restReadRefusal(c);
    if (refusal) throw refusal;
  }
  const row = shared ?? (c.req.header("authorization") === undefined ? undefined : await readOne(db(c.env, (await cook())?.token), id));
  if (row === undefined) throw noAttachment(id);
  if (row.status !== "uploaded") throw new ApiError(404, "not-found", `The file '${id}' has no content yet: its upload is not confirmed.`);
  const format = formatFor(c.env, c.req.header("accept"));
  const key = width ? sizedKey(c.req.url, id, width, format) : contentKey(c.req.url, id);
  if (shared) {
    const hit = await caches.default.match(key);
    if (hit) {
      const res = new Response(hit.body, hit);
      res.headers.set("x-cache", "hit");
      return res;
    }
    const refusal = ours ? undefined : await restReadRefusal(c);
    if (refusal) throw refusal;
    if (width && c.env.IMAGE_TRANSFORMS === "on") {
      const res = await scaled(c.env, contentKey(c.req.url, id).url, id, width, format);
      await caches.default.put(key, res.clone());
      return res;
    }
  }
  if (!(await withinBudget(c.env, row.bytes ?? Number(c.env.PHOTO_MAX_BYTES), (await cook())?.userId ?? null))) {
    console.error("download budget: a download was refused; today's Storage reads are at an account's or everyone's limit in private.settings");
    throw new ApiError(503, "daily-limit", resting);
  }
  const stored = await storageFetch(c.env, "GET", fileKey(id));
  if (!stored.ok) {
    console.error("attachments: Storage answered a download", id, stored.status, await stored.text());
    throw unavailable();
  }
  const res = new Response(stored.body, {
    headers: {
      "content-type": row.content_type ?? "application/octet-stream",
      "content-length": stored.headers.get("content-length") ?? String(row.bytes),
      "cache-control": shared ? keptForAYear : "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
  if (shared) await caches.default.put(key, res.clone());
  return res;
}

// An attachment's owner as a filter: a user, or null for the starter library's files, which belong to no user.
const ownedBy = (userId: string | null) => (userId === null ? "user_id=is.null" : `user_id=eq.${userId}`);

// The caller's own attachment, through the service key filtered to the caller: user_id is never selected.
async function own(env: Env, id: string, userId: string | null): Promise<Row | undefined> {
  const res = await privileged(env, `/attachments?select=${columns}&id=eq.${id}&${ownedBy(userId)}`);
  if (!res.ok) {
    console.error("attachments: the database answered an owner read", res.status, await res.text());
    throw unavailable();
  }
  return ((await res.json()) as Row[])[0];
}

export const photoProblem = (slug: "not-an-image" | "too-large") => new ApiError(422, slug, photoMessage);

const maxSide = 8000;
const maxPixels = 40_000_000;

// Moves the caller's attachment from one status to another, only while it still has the first.
export async function moveStatus(env: Env, id: string, userId: string | null, from: Row["status"], to: Record<string, unknown>): Promise<Row | undefined> {
  const res = await privileged(env, `/attachments?id=eq.${id}&${ownedBy(userId)}&status=eq.${from}&select=${columns}`, {
    method: "PATCH",
    headers: { prefer: "return=representation", "content-type": "application/json" },
    body: JSON.stringify(to),
  });
  if (!res.ok) {
    console.error("attachments: the database answered a status change", res.status, await res.text());
    throw unavailable();
  }
  return ((await res.json()) as Row[])[0];
}

// A new pending attachment of the caller's. The database counts it against the hourly, daily and
// storage limits (0013, 0019) and refuses one past them.
export async function newAttachment(env: Env, token: string, content_type: string, bytes: number): Promise<string> {
  const res = await db(env, token)(`/attachments?select=id`, {
    method: "POST",
    headers: { prefer: "return=representation" },
    body: JSON.stringify({ content_type, bytes }),
  });
  if (!res.ok) {
    const refused = await writeRefusal(res);
    if (refused) throw refused;
    console.error("attachments: the database answered a prepare", res.status, await res.text());
    throw unavailable();
  }
  const [row] = (await res.json()) as { id: string }[];
  if (row === undefined) throw unavailable();
  return row.id;
}

// The bytes as a photo, stripped: under the size and dimension limits, or a Problem.
export function checkedPhoto(env: Env, sent: Uint8Array): Photo {
  if (sent.length > Number(env.PHOTO_MAX_BYTES)) throw photoProblem("too-large");
  const photo = stripMetadata(sent);
  if (photo === undefined) throw photoProblem("not-an-image");
  if (photo.width > maxSide || photo.height > maxSide || photo.width * photo.height > maxPixels) {
    throw new ApiError(422, "image-too-large", "Photos must be at most 8,000 pixels on a side and 40 megapixels.");
  }
  return photo;
}

// Stores the photo at files/<id> and marks the attachment uploaded, only while it still has the status
// from; undefined when it was deleted meanwhile.
export async function storeChecked(env: Env, id: string, userId: string | null, from: Row["status"], photo: Photo): Promise<Row | undefined> {
  const stored = await storageFetch(env, "PUT", fileKey(id), { headers: { "content-type": photo.type }, body: photo.bytes });
  if (!stored.ok) {
    console.error("attachments: Storage answered a write", stored.status, await stored.text());
    throw unavailable();
  }
  return moveStatus(env, id, userId, from, { status: "uploaded", content_type: photo.type, bytes: photo.bytes.length, storage_key: fileKey(id) });
}

// The upload, checked and stripped: a photo of the size declared at prepare, under the size and
// dimension limits, or a Problem.
async function checkedUpload(env: Env, id: string, declared: number | null): Promise<Photo> {
  const upload = await storageFetch(env, "GET", uploadKey(id));
  if (upload.status === 404) {
    await upload.body?.cancel();
    throw new ApiError(422, "not-uploaded", "Nothing was sent to this file's upload_url yet. Send the bytes with PUT, then confirm.");
  }
  if (!upload.ok) {
    console.error("attachments: Storage answered a read", upload.status, await upload.text());
    throw unavailable();
  }
  const max = Number(env.PHOTO_MAX_BYTES);
  if (Number(upload.headers.get("content-length")) > max) {
    await upload.body?.cancel();
    throw photoProblem("too-large");
  }
  const sent = new Uint8Array(await upload.arrayBuffer());
  if (sent.length > max) throw photoProblem("too-large");
  if (sent.length !== declared) {
    throw new ApiError(422, "size-mismatch", "The file sent is not the size declared at prepare_attachment_upload. Prepare it again with its exact size.");
  }
  return checkedPhoto(env, sent);
}

// Checks the upload, stores it stripped at files/<id> and marks the attachment uploaded. The confirm
// that claims the pending attachment is the only one that writes files/<id>; another answers with
// the stored file once it is uploaded, or 409 while the claim runs. A refused or failed confirm
// leaves the attachment pending.
export async function confirmUpload(env: Env, before: Row, userId: string | null): Promise<Attachment> {
  const { id } = before;
  if (before.status === "uploaded") return addressed(env, before);
  if ((await moveStatus(env, id, userId, "pending", { status: "confirming" })) === undefined) {
    const now = await own(env, id, userId);
    if (now === undefined) throw noAttachment(id);
    if (now.status === "uploaded") return addressed(env, now);
    throw new ApiError(409, "confirm-in-progress", "This file is being confirmed now. Read it again in a moment.");
  }
  let row: Row | undefined;
  try {
    const photo = await checkedUpload(env, id, before.bytes);
    row = await storeChecked(env, id, userId, "confirming", photo);
    await (await storageFetch(env, "DELETE", uploadKey(id))).body?.cancel();
  } catch (err) {
    await moveStatus(env, id, userId, "confirming", { status: "pending" }).catch((release) =>
      console.error("attachments: could not release a confirm", id, release),
    );
    throw err;
  }
  // Deleted while it was confirmed: the hourly cron removes files/<id>.
  if (row === undefined) throw noAttachment(id);
  return addressed(env, row);
}

export function addAttachmentRoutes(app: OpenAPIHono<ApiEnv>) {
  return app
    .openapi(prepareAttachmentUpload, async (c) => {
      const { content_type, bytes } = c.req.valid("json");
      if (bytes > Number(c.env.PHOTO_MAX_BYTES)) throw photoProblem("too-large");
      const id = await newAttachment(c.env, c.get("cook").token, content_type, bytes);
      const { url, expires_at } = await signedUrl(c.env, "PUT", uploadKey(id), uploadSeconds, new Date(), bytes);
      return c.json({ id, upload_url: url, expires_at }, 201);
    })
    .openapi(confirmAttachmentUpload, async (c) => {
      const { id } = c.req.valid("param");
      const wanted = c.req.valid("header")["if-match"];
      const { userId } = c.get("cook");
      const before = await own(c.env, id, userId);
      if (before === undefined) throw noAttachment(id);
      if (wanted !== undefined && !ifMatches(wanted, await etagOf(before))) {
        throw new ApiError(412, "precondition-failed", "The file changed since you read it. Read it again.");
      }
      return c.json(await confirmUpload(c.env, before, userId), 200);
    })
    .openapi(getAttachment, async (c) => {
      const row = await readable(c, c.req.valid("param").id);
      c.header("etag", await etagOf(row));
      return c.json(addressed(c.env, row), 200);
    })
    .openapi(listAttachments, async (c) => {
      const page = await readList<Row>(await reader(c), "attachments", c.req.valid("query"), attachments, { select: columns });
      return c.json({ ...page, items: page.items.map((row) => addressed(c.env, row)) }, 200);
    })
    .openapi(deleteAttachment, async (c) => {
      const { id } = c.req.valid("param");
      const res = await db(c.env, c.get("cook").token)(`/attachments?id=eq.${id}&select=id`, {
        method: "DELETE",
        headers: { prefer: "return=representation" },
      });
      if (!res.ok) {
        console.error("attachments: the database answered a delete", res.status, await res.text());
        throw unavailable();
      }
      if (((await res.json()) as unknown[]).length === 0) throw noAttachment(id);
      // A file left behind here has no row, so the hourly cron removes it.
      await Promise.all([fileKey(id), uploadKey(id)].map(async (key) => (await storageFetch(c.env, "DELETE", key)).body?.cancel()));
      await Promise.all([new Request(new URL(`/attachments/${id}`, c.req.url)), ...contentKeys(c.req.url, id)].map((key) => caches.default.delete(key)));
      return c.body(null, 204);
    })
    .openapi(getAttachmentContent, (c) => content(c, c.req.valid("param").id, c.req.valid("query").w));
}
