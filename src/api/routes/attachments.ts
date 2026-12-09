import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { ApiEnv } from "../../auth/verify.ts";
import { writeRefusal } from "../../limits.ts";
import { stripMetadata } from "../../photos/strip.ts";
import { fileKey, signedUrl, storageFetch, uploadKey, uploadSeconds } from "../../storage.ts";
import { db } from "../../store/db.ts";
import { privileged } from "../../store/privileged.ts";
import { etagOf, ifMatches } from "../etag.ts";
import { ApiError, errorResponse, serverErrorResponse, strictQuery, unavailable } from "../errors.ts";
import type { FieldList } from "../filter.ts";
import { listQuery, listSchema } from "../list.ts";
import { listResponses, reader, readList, readRows } from "./catalog.ts";
import { addressed, attachmentSchema, columns, type Row } from "../attachment.ts";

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



const photoTypes = ["image/jpeg", "image/png", "image/webp"] as const;
const photoMessage = "Photos must be JPEG, PNG or WebP under 5 MB.";

const prepareBody = z.strictObject({
  content_type: z.enum(photoTypes, { error: photoMessage }).openapi({ description: "The file's type.", example: "image/jpeg" }),
  bytes: z.int({ error: "bytes is the file's size, a whole number." }).min(1, { error: "bytes is the file's size, from 1." }).openapi({ example: 245000 }),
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
  path: "/v1/attachments",
  operationId: "prepare_attachment_upload",
  summary: "Prepare a file upload",
  description:
    "The first of three steps to add a photo: it returns the attachment's id and an upload_url that lasts 10 minutes. " +
    "Send the file's bytes to upload_url with PUT, then confirm with confirm_attachment_upload. Needs a sudo.food sign-in.",
  request: { body: { required: true, content: { "application/json": { schema: prepareBody } } } },
  responses: {
    201: { description: "The attachment, pending, and where to send its bytes.", content: { "application/json": { schema: preparedSchema } } },
    400: errorResponse("The body is not a file to prepare."),
    415: errorResponse("The body is not JSON."),
    422: errorResponse("The file is not a photo, or it is over 5 MB."),
    429: errorResponse("You uploaded too many files in the last hour. The detail says when to try again."),
    ...signedInResponses,
  },
});

export const confirmAttachmentUpload = createRoute({
  ...cookWrite,
  method: "patch",
  path: "/v1/attachments/{id}",
  operationId: "confirm_attachment_upload",
  summary: "Confirm a file upload",
  description:
    'The last of three steps: once the file is at its upload_url, send {"status": "uploaded"}. sudo.food checks that it is a JPEG, ' +
    "PNG or WebP under 5 MB, removes its GPS and other metadata, and stores it. Then link it with attachment_ids on a cook or an observation. " +
    "With If-Match, it confirms only the attachment of that ETag. Needs a sudo.food sign-in.",
  request: {
    params: z.object({ id: attachmentId }),
    headers: z.object({ "if-match": z.string().optional().openapi({ description: "The ETag of the attachment as you read it." }) }),
    body: { required: true, content: { "application/merge-patch+json": { schema: confirmBody }, "application/json": { schema: confirmBody } } },
  },
  responses: {
    200: { description: "The attachment, uploaded.", content: { "application/json": { schema: attachmentSchema } } },
    400: errorResponse("The body is not a confirm."),
    404: errorResponse("No file of yours has that id."),
    412: errorResponse("The attachment changed since the ETag in If-Match."),
    415: errorResponse("The body is not JSON."),
    422: errorResponse("Nothing was sent to upload_url, or the file is not a photo or is over 5 MB. The attachment stays pending."),
    ...signedInResponses,
  },
});

export const getAttachment = createRoute({
  ...publicRead,
  path: "/v1/attachments/{id}",
  operationId: "get_attachment",
  summary: "Get a file",
  description:
    "Returns a file you can read (yours, or one linked to something you can read) with a download_url that lasts a few minutes.",
  request: { params: z.object({ id: attachmentId }) },
  responses: { 200: { description: "The file.", content: { "application/json": { schema: attachmentSchema } } }, ...oneResponses },
});

export const listAttachments = createRoute({
  ...publicRead,
  path: "/v1/attachments",
  operationId: "list_attachments",
  summary: "List files",
  description: "Lists the files you can read, each with a short-lived download_url. Filter with Lucene, for example status:uploaded.",
  request: { query: strictQuery(listQuery(attachments).shape) },
  responses: { 200: { description: "A page of files.", content: { "application/json": { schema: listSchema(attachmentSchema) } } }, ...listResponses },
});

export const deleteAttachment = createRoute({
  ...cookWrite,
  method: "delete",
  "x-effect": "destroy",
  path: "/v1/attachments/{id}",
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

export const getAttachmentContent = createRoute({
  ...publicRead,
  path: "/v1/attachments/{id}/content",
  operationId: "get_attachment_content",
  summary: "Download a file",
  description: "Redirects (302) to a short-lived address of a file you can read. Through MCP, it returns that address as download_url.",
  request: { params: z.object({ id: attachmentId }) },
  responses: { 302: { description: "The file's short-lived address is in Location." }, ...oneResponses },
});

export const attachmentRoutes = [
  prepareAttachmentUpload,
  confirmAttachmentUpload,
  getAttachment,
  listAttachments,
  deleteAttachment,
  getAttachmentContent,
];

const noAttachment = (id: string) => new ApiError(404, "not-found", `No file '${id}'.`);





async function readable(c: Context<ApiEnv>, id: string): Promise<Row> {
  const [row] = await readRows<Row>(await reader(c), `/attachments?select=${columns}&id=eq.${id}`);
  if (row === undefined) throw noAttachment(id);
  return row;
}

// The caller's own attachment, through the service key filtered to the caller: user_id is never selected.
async function own(env: Env, id: string, userId: string): Promise<Row | undefined> {
  const res = await privileged(env, `/attachments?select=${columns}&id=eq.${id}&user_id=eq.${userId}`);
  if (!res.ok) {
    console.error("attachments: the database answered an owner read", res.status, await res.text());
    throw unavailable();
  }
  return ((await res.json()) as Row[])[0];
}

const photoProblem = (slug: "not-an-image" | "too-large") => new ApiError(422, slug, photoMessage);

export function addAttachmentRoutes(app: OpenAPIHono<ApiEnv>) {
  return app
    .openapi(prepareAttachmentUpload, async (c) => {
      const { content_type, bytes } = c.req.valid("json");
      if (bytes > Number(c.env.PHOTO_MAX_BYTES)) throw photoProblem("too-large");
      const res = await db(c.env, c.get("cook").token)(`/attachments?select=id`, {
        method: "POST",
        headers: { prefer: "return=representation" },
        body: JSON.stringify({ content_type }),
      });
      if (!res.ok) {
        const refused = await writeRefusal(res);
        if (refused) throw refused;
        console.error("attachments: the database answered a prepare", res.status, await res.text());
        throw unavailable();
      }
      const [row] = (await res.json()) as { id: string }[];
      if (row === undefined) throw unavailable();
      const { url, expires_at } = await signedUrl(c.env, "PUT", uploadKey(row.id), uploadSeconds);
      return c.json({ id: row.id, upload_url: url, expires_at }, 201);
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
      if (before.status === "uploaded") return c.json(await addressed(c.env, before), 200);

      const upload = await storageFetch(c.env, "GET", uploadKey(id));
      if (upload.status === 404) {
        await upload.body?.cancel();
        throw new ApiError(422, "not-uploaded", "Nothing was sent to this file's upload_url yet. Send the bytes with PUT, then confirm.");
      }
      if (!upload.ok) {
        console.error("attachments: Storage answered a read", upload.status, await upload.text());
        throw unavailable();
      }
      const max = Number(c.env.PHOTO_MAX_BYTES);
      if (Number(upload.headers.get("content-length")) > max) {
        await upload.body?.cancel();
        throw photoProblem("too-large");
      }
      const sent = new Uint8Array(await upload.arrayBuffer());
      if (sent.length > max) throw photoProblem("too-large");
      const photo = stripMetadata(sent);
      if (photo === undefined) throw photoProblem("not-an-image");

      const stored = await storageFetch(c.env, "PUT", fileKey(id), { headers: { "content-type": photo.type }, body: photo.bytes });
      if (!stored.ok) {
        console.error("attachments: Storage answered a write", stored.status, await stored.text());
        throw unavailable();
      }
      await (await storageFetch(c.env, "DELETE", uploadKey(id))).body?.cancel();

      const res = await privileged(c.env, `/attachments?id=eq.${id}&user_id=eq.${userId}&select=${columns}`, {
        method: "PATCH",
        headers: { prefer: "return=representation", "content-type": "application/json" },
        body: JSON.stringify({ status: "uploaded", content_type: photo.type, bytes: photo.bytes.length, storage_key: fileKey(id) }),
      });
      if (!res.ok) {
        console.error("attachments: the database answered a confirm", res.status, await res.text());
        throw unavailable();
      }
      const [row] = (await res.json()) as Row[];
      if (row === undefined) throw noAttachment(id);
      return c.json(await addressed(c.env, row), 200);
    })
    .openapi(getAttachment, async (c) => {
      const row = await readable(c, c.req.valid("param").id);
      c.header("etag", await etagOf(row));
      return c.json(await addressed(c.env, row), 200);
    })
    .openapi(listAttachments, async (c) => {
      const page = await readList<Row>(await reader(c), "attachments", c.req.valid("query"), attachments, { select: columns });
      return c.json({ ...page, items: await Promise.all(page.items.map((row) => addressed(c.env, row))) }, 200);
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
      await caches.default.delete(new Request(new URL(`/v1/attachments/${id}`, c.req.url)));
      return c.body(null, 204);
    })
    .openapi(getAttachmentContent, async (c) => {
      const { id } = c.req.valid("param");
      const file = await addressed(c.env, await readable(c, id));
      if (file.download_url === null) throw new ApiError(404, "not-found", `The file '${id}' has no content yet: its upload is not confirmed.`);
      return c.redirect(file.download_url, 302);
    });
}
