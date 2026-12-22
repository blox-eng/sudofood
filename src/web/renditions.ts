import { readHosts } from "../config.ts";

// Cloudflare resizes at the zone, before the Worker, so only the sudo.food zone has /cdn-cgi/image:
// local dev, tests and previews keep the original.
export function rendition(url: string, width: 320 | 640, env: Env): string {
  if (width !== 320 && width !== 640) throw new Error(`No ${width}px rendition: only 320 and 640 exist.`);
  if (env.IMAGE_TRANSFORMS !== "on") return url;
  return `${readHosts(env).site}/cdn-cgi/image/width=${width},format=auto/${url}`;
}
