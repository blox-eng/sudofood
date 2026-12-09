import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { Hono } from "hono";
import { api } from "./api/app.ts";
import { apiNotFound } from "./api/errors.ts";
import { metadataPaths, protectedResource } from "./auth/metadata.ts";
import { authPages } from "./auth/pages.ts";
import { batchMessage, formAllowed, maxBatch, readAllowed, readLimitMessage } from "./limits.ts";
import { gate, isCookCall } from "./mcp/access.ts";
import { privileged, privilegedStorage } from "./store/privileged.ts";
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

// The daily cron. Its one query keeps the free Supabase project from pausing; the same call prunes the
// wrong-code counter and names stored photos that no cook log points at, which storage then removes.
// Any failure is logged and thrown, so Cloudflare marks the run failed.
async function upkeep(env: Env): Promise<void> {
  const maxPhotos = Number(env.PHOTOS_SWEPT_PER_RUN);
  if (!Number.isInteger(maxPhotos) || maxPhotos < 1) throw new Error("PHOTOS_SWEPT_PER_RUN must be a whole number above 0.");
  const res = await privileged(env, "/rpc/upkeep", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ max_photos: maxPhotos }),
  });
  if (!res.ok) throw new Error(`the database answered ${res.status}: ${await res.text()}`);
  const orphans = ((await res.json()) as { photo_key: string }[]).map((row) => row.photo_key);
  if (orphans.length === 0) return;
  const removed = await privilegedStorage(env, "/object/photos", {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prefixes: orphans }),
  });
  if (!removed.ok) throw new Error(`storage answered ${removed.status}: ${await removed.text()}`);
  // Storage answers with the objects it removed. Fewer means some stay; the next run names them again.
  const count = ((await removed.json()) as unknown[]).length;
  if (count < orphans.length) console.warn(`cron: storage removed ${count} of ${orphans.length} photos`);
}

export default {
  fetch: app.fetch,
  async scheduled(_controller, env) {
    try {
      await upkeep(env);
    } catch (err) {
      console.error("cron: the daily upkeep failed", err);
      throw err;
    }
  },
} satisfies ExportedHandler<Env>;
