// Server-rendered pages in the TUI look: the owner's /admin, the 404 page and the page every
// unexpected error answers with.
import { type Context, Hono } from "hono";
import { ApiError, downMessage } from "../api/errors.ts";
import { isOwner } from "../api/routes/admin.ts";
import { readLimitMessage } from "../limits.ts";
import { html, panel, renderPage } from "./layout.ts";

const ownerOnly = "Only sudo.food's owner can open this page.";

export function notFoundPage(c: Context) {
  return renderPage(c, {
    title: "404",
    status: 404,
    body: panel(
      "[q] order pizza",
      html`<h1>404: dinner not found. sudo make me dinner?</h1>
<p>Nothing is cooking at this address.</p>
<p class="actions"><a href="/">back home</a><a href="/recipes/">open the cookbook</a></p>`,
    ),
  });
}

const notice = (c: Context, status: number, label: string, text: string) =>
  renderPage(c, { title: label, status, body: panel(label, html`<p class="message">${text}</p>`) });

// The one error handler for pages: a database that does not answer reads as the down words with 503.
export function pageError(err: Error, c: Context) {
  if (err instanceof ApiError && err.status === 503) return notice(c, 503, "down", downMessage);
  console.error(err);
  return notice(c, 500, "error", "Something went wrong on sudo.food. Try again in a few minutes.");
}

// Past a per-minute limit: the cook's own words when the count was theirs, else the network's.
export const limitPage = (c: Context, cookId?: string) => notice(c, 429, "slow down", readLimitMessage(cookId));

export const webPages = new Hono<{ Bindings: Env }>();

// --- /admin: the owner, vouched for by Cloudflare Access ---

webPages.use("/admin/*", async (c, next) => ((await isOwner(c.env, c.req.raw)) ? next() : notice(c, 403, "admin", ownerOnly)));

webPages.get("/admin", (c) => renderPage(c, { title: "admin", body: panel("admin", html`<h1>admin</h1><p>Nothing waits for you here.</p>`) }));
