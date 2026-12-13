import type { Context } from "hono";
import { db } from "../store/db.ts";

const maxAge = 60;

function unavailable(): Response {
  return Response.json({ error: "unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });
}

async function fromDatabase(env: Env): Promise<Response> {
  try {
    const res = await db(env)("/rpc/site_stats", { method: "POST", body: "{}" });
    if (!res.ok) return unavailable();
    return Response.json(await res.json(), { headers: { "cache-control": `public, max-age=${maxAge}` } });
  } catch {
    return unavailable();
  }
}

// The landing page's totals (public.site_stats), kept at the edge for a minute. Only an answer is kept:
// a failure is asked again on the next request. Tests may run without the edge cache or a context.
export async function siteStats(c: Context<{ Bindings: Env }>): Promise<Response> {
  const cache = typeof caches === "undefined" ? undefined : caches.default;
  const key = new URL("/stats.json", c.req.url).href;
  let res = await cache?.match(key);
  if (!res) {
    res = await fromDatabase(c.env);
    if (cache && res.ok) {
      const stored = cache.put(key, res.clone());
      try {
        c.executionCtx.waitUntil(stored);
      } catch {
        await stored;
      }
    }
  }
  // A copy: the cache's own answer has headers that later middleware cannot set.
  return new Response(c.req.method === "HEAD" ? null : res.body, res);
}
