import { checkedPhoto, newAttachment, noAttachment, photoProblem, storeChecked } from "../api/routes/attachments.ts";
import type { Cook } from "../auth/verify.ts";
import { photoTypes } from "./send.ts";

// One photo from bytes in hand, with confirm_attachment_upload's checks, counted against the upload
// limits as prepare_attachment_upload counts one. A refused photo leaves no attachment; one whose
// store fails stays pending, and the hourly cron removes it.
export async function storePhoto(env: Env, caller: Cook, bytes: Uint8Array, contentType: string): Promise<{ id: string }> {
  if (!(photoTypes as readonly string[]).includes(contentType)) throw photoProblem("not-an-image");
  const photo = checkedPhoto(env, bytes);
  const id = await newAttachment(env, caller.token, photo.type, photo.bytes.length);
  if ((await storeChecked(env, id, caller.userId, "pending", photo)) === undefined) throw noAttachment(id);
  return { id };
}
