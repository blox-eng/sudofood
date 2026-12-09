import { readConfig } from "../config.ts";

// Cook photos in Cloudflare's cache, keyed by the photo's address on the site. The stored copy keeps a
// year: photo keys are random and never reused, and every view checks that the log is public before it
// looks here. Moderation removes the copy, but only in the Cloudflare location that runs it; elsewhere
// the public check still answers 404 until that copy ages out.
const address = (env: Env, key: string) => new Request(`${readConfig(env).publicOrigin}/photos/${key}`);

export const storedLife = "public, max-age=31536000, immutable";

export const cachedPhoto = (env: Env, key: string) => caches.default.match(address(env, key));

export const keepPhoto = (env: Env, key: string, photo: Response) => caches.default.put(address(env, key), photo);

export const forgetPhoto = (env: Env, key: string) => caches.default.delete(address(env, key));
