// /sitemap.xml and /robots.txt on the site host. The built pages come from the build (sitemap-pages.xml),
// the recipes from the database; the Worker joins the two and owns neither.
import type { Context } from "hono";
import { readHosts } from "../config.ts";
import { db } from "../store/db.ts";
import { escape } from "./layout.ts";

const sitemapSeconds = 60;
const robotsSeconds = 3600;

const noStore = { "cache-control": "no-store" };

function unavailable(): Response {
  return new Response("sudo.food is not answering. Try again in a few minutes.", { status: 503, headers: { ...noStore, "content-type": "text/plain; charset=utf-8" } });
}

// The addresses the build wrote, or the landing page alone when it wrote none.
async function builtPages(env: Env, site: string): Promise<string[]> {
  const res = await env.ASSETS.fetch(new Request(`${site}/sitemap-pages.xml`)).catch(() => undefined);
  const locs = res?.ok ? [...(await res.text()).matchAll(/<loc>([^<]*)<\/loc>/g)].map((match) => match[1]!) : [];
  if (locs.length > 0) return locs;
  console.error("sitemap: the build wrote no sitemap-pages.xml");
  return [`${site}/`];
}

async function fromDatabase(env: Env): Promise<Response> {
  const { site } = readHosts(env);
  try {
    const res = await db(env)("/recipes?select=id,updated_at&status=eq.published&order=id");
    if (!res.ok) {
      console.error("sitemap: the database answered", res.status, await res.text());
      return unavailable();
    }
    const recipes = (await res.json()) as { id: string; updated_at: string }[];
    const urls = [
      ...(await builtPages(env, site)).map((loc) => `<url><loc>${escape(loc)}</loc></url>`),
      ...recipes.map(({ id, updated_at }) => `<url><loc>${escape(`${site}/recipes/${id}`)}</loc><lastmod>${updated_at}</lastmod></url>`),
    ];
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
    return new Response(xml, { headers: { "content-type": "application/xml; charset=utf-8", "cache-control": `public, max-age=${sitemapSeconds}` } });
  } catch (err) {
    console.error("sitemap: the database cannot be reached", err);
    return unavailable();
  }
}

// Kept at the edge for a minute, as /stats.json is: only an answer, never a failure. Tests may run
// without the edge cache or a context.
export async function sitemap(c: Context<{ Bindings: Env }>): Promise<Response> {
  const cache = typeof caches === "undefined" ? undefined : caches.default;
  const key = `${readHosts(c.env).site}/sitemap.xml`;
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

export function robots(c: Context<{ Bindings: Env }>): Response {
  const body = `User-agent: *\nAllow: /\nSitemap: ${readHosts(c.env).site}/sitemap.xml\n`;
  return new Response(c.req.method === "HEAD" ? null : body, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": `public, max-age=${robotsSeconds}` } });
}
