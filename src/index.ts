import { Hono } from "hono";
import { api } from "./api/app.ts";
import { apiNotFound } from "./api/errors.ts";
import { metadataPaths, protectedResource } from "./auth/metadata.ts";
import { authPages } from "./auth/pages.ts";
import { gate } from "./mcp/access.ts";
import { rpcMessages, sessionNotFound, startsSession, startWithInitialize } from "./mcp/session-do.ts";
import { notFoundPage, pageError, webPages } from "./web/pages.ts";

export { McpSession } from "./mcp/session-do.ts";

const app = new Hono<{ Bindings: Env }>();

app.get("/health", (c) => c.json({ ok: true }));
for (const path of metadataPaths) app.get(path, protectedResource);
app.route("/", authPages);
app.route("/", api);
app.route("/", webPages);
app.all("/mcp", async (c) => {
  const sessions = c.env.MCP_SESSION;
  const sessionId = c.req.header("mcp-session-id");
  // Server-to-client event streams would hold a Durable Object open while the assistant idles;
  // the SDK client takes 405 as "no stream" and gets its answers on the POST.
  if (c.req.method === "GET" || (sessionId === undefined && c.req.method !== "POST")) {
    return c.body(null, 405, { allow: "POST" });
  }

  const messages = c.req.method === "POST" ? await rpcMessages(c.req.raw.clone()) : [];
  const forward = await gate(c.req.raw, messages, c.env);
  if (forward instanceof Response) return forward;

  if (sessionId === undefined) {
    if (!startsSession(messages)) return startWithInitialize();
    return sessions.get(sessions.newUniqueId()).fetch(forward);
  }

  let id: DurableObjectId;
  try {
    id = sessions.idFromString(sessionId);
  } catch {
    return sessionNotFound();
  }
  return sessions.get(id).fetch(forward);
});
app.onError(pageError);
app.notFound((c) => (/^\/v1(\/|$)/.test(c.req.path) ? apiNotFound(c) : notFoundPage(c)));

export default app;
