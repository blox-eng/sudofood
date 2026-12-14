import { z } from "@hono/zod-openapi";
import { photosReady, readHosts } from "../config.ts";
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
    download_url: z
      .string()
      .nullable()
      .openapi({
        description: "The file's address on the API (get_attachment_content); null until it is uploaded, and while photos are not switched on. A private file needs your sign-in.",
      }),
  })
  .openapi("Attachment");

export type Attachment = z.infer<typeof attachmentSchema>;

export const expandQuery = {
  expand: z
    .literal("attachments", { error: "expand takes attachments." })
    .optional()
    .openapi({ description: "attachments: add the files, each with its download_url." }),
};

// The database refuses to link a file its caller did not upload (PT403), or one not yet confirmed
// (PT409), whichever entity names it (migration 0013, check_attachment_ids; a step's photos, 0037),
// or a version's step photos would take its recipe past 50 photos (PT422, 0037).
export async function attachmentRefusal(res: Response): Promise<ApiError | undefined> {
  if (res.status !== 403 && res.status !== 409 && res.status !== 422) return undefined;
  const { code, message } = (await res
    .clone()
    .json()
    .catch(() => ({}))) as { code?: string; message?: string };
  if (code === "PT403" && message !== undefined && (message.startsWith("Attach only") || /^Step \d+ names a photo/.test(message))) {
    return new ApiError(422, "attachment-not-yours", message);
  }
  if (code === "PT422" && message?.startsWith("This recipe holds 50 photos")) {
    return new ApiError(422, "attachment-limit", message);
  }
  if (code === "PT409" && message?.startsWith("A file is attached")) {
    return new ApiError(422, "attachment-not-ready", `${message} Confirm it with confirm_attachment_upload first.`);
  }
  return undefined;
}

// An uploaded file is downloaded from the API, which checks who may read it; Storage's own addresses
// never leave the Worker.
export const contentUrl = (env: Env, id: string) => `${readHosts(env).api}/attachments/${id}/content`;

export function addressed(env: Env, row: Row): Attachment {
  return { ...row, download_url: row.status === "uploaded" && photosReady(env) ? contentUrl(env, row.id) : null };
}

// The uploaded files among ids that the caller may read, in the order of ids.
export async function expandAttachments(env: Env, read: Read, ids: string[]): Promise<Attachment[]> {
  if (ids.length === 0) return [];
  const rows = await readRows<Row>(read, `/attachments?select=${columns}&id=in.(${ids.join(",")})&status=eq.uploaded`);
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.flatMap((id) => (byId.has(id) ? [addressed(env, byId.get(id)!)] : []));
}
