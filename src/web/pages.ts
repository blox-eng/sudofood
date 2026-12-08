// Server-rendered pages in the TUI look: one cook log, and the 404 page (Task 17 restyles it).
import { type Context, Hono } from "hono";
import { publicLog } from "../api/routes/logs.ts";
import { html, panel, renderPage } from "./layout.ts";

export function notFoundPage(c: Context) {
  return renderPage(c, {
    title: "404",
    status: 404,
    body: panel("404", html`<h1>404: dinner not found. sudo make me dinner?</h1><p><a href="/">Back to sudo.food</a></p>`),
  });
}

export const webPages = new Hono<{ Bindings: Env }>();

// Notes, changes and the handle are a stranger's words: `html` escapes every one of them.
webPages.get("/cooks/:id", async (c) => {
  const log = await publicLog(c.env, c.req.param("id"));
  if (!log) return notFoundPage(c);
  const { handle, notes, changes } = log.untrusted_text;
  const stars = "★".repeat(log.rating) + "☆".repeat(5 - log.rating);
  return renderPage(c, {
    title: `${log.recipe_title} by ${handle}`,
    body: panel(
      "cook log",
      html`<h1>${log.recipe_title}</h1>
<p class="row"><span>by ${handle}</span><span title="${log.rating}/5">${stars} ${log.rating}/5</span></p>
<p class="dim">${log.created_at.slice(0, 10)}</p>
${notes ? html`<p>${notes}</p>` : ""}
${changes ? html`<p><span class="dim">changes:</span> ${changes}</p>` : ""}
<p><a href="/cookbook/">The cookbook</a></p>`,
    ),
  });
});
