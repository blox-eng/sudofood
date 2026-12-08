import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { Hono } from "hono";
import { api } from "./api/app.ts";
import { apiNotFound } from "./api/errors.ts";
import { metadataPaths, protectedResource } from "./auth/metadata.ts";
import { authPages } from "./auth/pages.ts";
import { batchMessage, formAllowed, maxBatch, readAllowed, readLimitMessage } from "./limits.ts";
import { gate, isCookCall } from "./mcp/access.ts";
import { rpcError, rpcMessages, sessionNotFound, startsSession, startWithInitialize, subjectHeader, unverified } from "./mcp/session-do.ts";
import { networkLimitPage, notFoundPage, pageError, webPages } from "./web/pages.ts";

export { McpSession } from "./mcp/session-do.ts";

const app = new Hono<{ Bindings: Env }>();

app.get("/health", (c) => c.json({ ok: true }));
// Every web form, signed in or not: sign-in, consent, photo upload, report and suggest.
app.on("POST", ["/auth/*", "/photos/*", "/forms/*"], async (c, next) =>
  (await formAllowed(c.env, c.req.raw)) ? next() : networkLimitPage(c),
);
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
  if (messages.length > maxBatch) return rpcError(400, ErrorCode.InvalidRequest, batchMessage);
  const forward = await gate(c.req.raw, messages, c.env);
  if (forward instanceof Response) return forward;
  // Every JSON-RPC message counts against the minute's reads, so a batch of N calls counts N: the
  // address's without a checked sign-in, the cook's own with one, where only cook tools are free.
  // A request with no message (closing a session) counts one.
  const subject = forward.headers.get(subjectHeader);
  const cookId = subject === null || subject === unverified ? undefined : subject;
  const reads =
    messages.length === 0 ? 1 : cookId === undefined ? messages.length : messages.filter((message) => !isCookCall(message)).length;
  if (!(await readAllowed(c.env, c.req.raw, cookId, reads))) {
    return rpcError(429, -32001, readLimitMessage(cookId));
  }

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
