import { checkSigned, sign } from "../auth/session.ts";
import { readConfig } from "../config.ts";

export const photoLinkMs = 24 * 60 * 60 * 1000;
const purpose = "photo-link";

// The cook's private "add a photo" link to one log, good for 24 hours: the log id, the expiry and
// their HMAC. The upload page at /photos/add/<signed> checks it with checkPhotoLink.
export async function photoLink(env: Env, logId: string, now = Date.now()): Promise<{ url: string; expires_at: string }> {
  const expires = Math.floor((now + photoLinkMs) / 1000);
  const signature = await sign(env, [purpose, logId, String(expires)]);
  return { url: `${readConfig(env).publicOrigin}/photos/add/${logId}.${expires}.${signature}`, expires_at: new Date(expires * 1000).toISOString() };
}

const signed = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([1-9][0-9]{9})\.([A-Za-z0-9_-]{43})$/;

// The log id of a link that is well formed, signed for photos and not yet expired; undefined otherwise.
export async function checkPhotoLink(env: Env, value: string, now = Date.now()): Promise<string | undefined> {
  const [, logId, expires, signature] = signed.exec(value) ?? [];
  if (!logId || !expires || Number(expires) * 1000 <= now) return undefined;
  return (await checkSigned(env, [purpose, logId, expires], signature)) ? logId : undefined;
}
