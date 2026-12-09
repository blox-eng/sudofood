import { z } from "@hono/zod-openapi";
import { fileKey, signedUrl } from "../storage.ts";
import { ApiError } from "./errors.ts";
import { type Read, readRows } from "./routes/catalog.ts";

// What every entity with attachment_ids shares: the file as a reader sees it, and expand=attachments.

export const columns = "id,status,content_type,bytes,created_at";
export type Row = { id: string; status: "pending" | "confirming" | "uploaded"; content_type: string | null; bytes: number | null; created_at: string };

export const attachmentSchema = z
  .object({
    id: z.uuid(),
    status: z
      .enum(["pending", "confirming", "uploaded"])
      .openapi({ description: "pending until the upload is confirmed, confirming while it is checked, uploaded once checked." }),
    content_type: z.string().nullable(),
    bytes: z.int().nullable().openapi({ description: "The stored file's size, after its metadata was removed." }),
    created_at: z.string(),
    download_url: z.string().nullable().openapi({ description: "A short-lived address of the file; null until it is uploaded." }),
    expires_at: z.string().nullable().openapi({ description: "When download_url stops working." }),
  })
  .openapi("Attachment");

export type Attachment = z.infer<typeof attachmentSchema>;

export const expandQuery = {
  expand: z
    .literal("attachments", { error: "expand takes attachments." })
    .optional()
    .openapi({ description: "attachments: add the files, each with a short-lived download_url." }),
};

// The database refuses to link a file its caller did not upload (PT403), or one not yet confirmed
// (PT409), whichever entity names it (migration 0013, check_attachment_ids).
export async function attachmentRefusal(res: Response): Promise<ApiError | undefined> {
  if (res.status !== 403 && res.status !== 409) return undefined;
  const { code, message } = (await res
    .clone()
    .json()
    .catch(() => ({}))) as { code?: string; message?: string };
  if (code === "PT403" && message?.startsWith("Attach only")) return new ApiError(422, "attachment-not-yours", message);
  if (code === "PT409" && message?.startsWith("A file is attached")) {
    return new ApiError(422, "attachment-not-ready", `${message} Confirm it with confirm_attachment_upload first.`);
  }
  return undefined;
}

// An uploaded file gets a download address for ATTACHMENT_DOWNLOAD_SECONDS; a pending one none.
export async function addressed(env: Env, row: Row): Promise<Attachment> {
  if (row.status !== "uploaded") return { ...row, download_url: null, expires_at: null };
  const { url, expires_at } = await signedUrl(env, "GET", fileKey(row.id), Number(env.ATTACHMENT_DOWNLOAD_SECONDS));
  return { ...row, download_url: url, expires_at };
}

// The uploaded files among ids that the caller may read, in the order of ids.
export async function expandAttachments(env: Env, read: Read, ids: string[]): Promise<Attachment[]> {
  if (ids.length === 0) return [];
  const rows = await readRows<Row>(read, `/attachments?select=${columns}&id=in.(${ids.join(",")})&status=eq.uploaded`);
  const byId = new Map(rows.map((row) => [row.id, row]));
  return Promise.all(ids.flatMap((id) => (byId.has(id) ? [addressed(env, byId.get(id)!)] : [])));
}
