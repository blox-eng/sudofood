// The front page: the built page, with the slider of recipes written into its slot.
import type { Context } from "hono";
import { cached, keptAMinute, recipeIndex } from "./recipes.ts";
import { sliderCap, sliderMarkup } from "./slider.ts";

const slot = "div[data-slider-slot]";

const builtPage = (c: Context<{ Bindings: Env }>) => c.env.ASSETS.fetch(new Request(new URL("/", c.req.url)));

async function withSlider(c: Context<{ Bindings: Env }>): Promise<Response> {
  const { items, total } = await recipeIndex(c.env, undefined, sliderCap);
  const markup = sliderMarkup(items, total, c.env).value;
  const page = await builtPage(c);
  const res = new HTMLRewriter().on(slot, { element: (el) => void el.replace(markup, { html: true }) }).transform(page);
  const headers = new Headers(res.headers);
  // The body is no longer the built file's.
  headers.delete("etag");
  for (const [name, value] of Object.entries(cached)) headers.set(name, value);
  return new Response(res.body, { status: res.status, headers });
}

// Without its recipes the page answers bare and is not kept, so the edge never keeps a page with none.
// One copy whatever the query, so `/?anything` cannot make a database read each.
export async function homeResponse(c: Context<{ Bindings: Env }>): Promise<Response> {
  try {
    return await keptAMinute(c, () => withSlider(c), new URL("/", c.req.url).href);
  } catch (err) {
    console.error("home: the slider's recipes did not load", err, err instanceof Error ? err.cause : undefined);
    const page = await builtPage(c);
    const res = new HTMLRewriter().on(slot, { element: (el) => void el.remove() }).transform(page);
    return c.req.method === "HEAD" ? new Response(null, res) : res;
  }
}
