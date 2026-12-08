import { Hono } from "hono";
import { api } from "./api/app.ts";
import { apiNotFound } from "./api/errors.ts";
import { sessionNotFound, startsSession, startWithInitialize } from "./mcp/session-do.ts";

export { McpSession } from "./mcp/session-do.ts";

const app = new Hono<{ Bindings: Env }>();

app.get("/health", (c) => c.json({ ok: true }));
app.route("/", api);
app.all("/mcp", async (c) => {
  const sessions = c.env.MCP_SESSION;
  const sessionId = c.req.header("mcp-session-id");
  // Server-to-client event streams would hold a Durable Object open while the assistant idles;
  // the SDK client takes 405 as "no stream" and gets its answers on the POST.
  if (c.req.method === "GET" || (sessionId === undefined && c.req.method !== "POST")) {
    return c.body(null, 405, { allow: "POST" });
  }
  if (sessionId === undefined) {
    if (!(await startsSession(c.req.raw.clone()))) return startWithInitialize();
    return sessions.get(sessions.newUniqueId()).fetch(c.req.raw);
  }

  let id: DurableObjectId;
  try {
    id = sessions.idFromString(sessionId);
  } catch {
    return sessionNotFound();
  }
  return sessions.get(id).fetch(c.req.raw);
});
app.notFound((c) => (/^\/v1(\/|$)/.test(c.req.path) ? apiNotFound(c) : c.text("404 Not Found", 404)));

export default app;
