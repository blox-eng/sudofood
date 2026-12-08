import { sign } from "../auth/session.ts";
import { readConfig } from "../config.ts";

export const photoLinkMs = 24 * 60 * 60 * 1000;

// The cook's private "add a photo" link to one log, good for 24 hours: the log id, the expiry and
// their HMAC. Task 13's upload page at /photos/add/<signed> checks it.
export async function photoLink(env: Env, logId: string, now = Date.now()): Promise<{ url: string; expires_at: string }> {
  const expires = Math.floor((now + photoLinkMs) / 1000);
  const signature = await sign(env, ["photo-link", logId, String(expires)]);
  return { url: `${readConfig(env).publicOrigin}/photos/add/${logId}.${expires}.${signature}`, expires_at: new Date(expires * 1000).toISOString() };
}
