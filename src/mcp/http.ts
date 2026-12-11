import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { routes } from "../api/app.ts";
import { challenge } from "../auth/metadata.ts";
import { authenticate, signInInvalid, signInRequired, signInUnavailable } from "../auth/verify.ts";
import { readHosts } from "../config.ts";
import { batchMessage, maxBatch, networkMessage, readAllowed, readLimitMessage } from "../limits.ts";
import { rpcError, rpcMessages, sessionNotFound, startsSession, startWithInitialize } from "./session-do.ts";

// Who is calling, from the token the Worker has checked. The session's server takes it from the
// Worker's call to the session, never from a header of the request.
export type McpCaller = { cookId: string; authorization: string };

const toolRoutes = new Map(routes.map((route) => [route.operationId, route]));

function calledRoute(message: unknown) {
  if (typeof message !== "object" || message === null) return undefined;
  const { method, params } = message as { method?: unknown; params?: { name?: unknown } };
  if (method !== "tools/call" || typeof params?.name !== "string") return undefined;
  return toolRoutes.get(params.name);
}

const isCookCall = (message: unknown) => calledRoute(message)?.["x-access"] === "cook";

// Retry-After on a 503 tells an assistant when to try again.
function unavailable(): Response {
  const res = rpcError(503, -32001, signInUnavailable);
  res.headers.set("retry-after", "60");
  return res;
}

const allowedSites = ["https://claude.ai", "https://claude.com", "https://chatgpt.com"];

// A request with no Origin header comes from a client that is not a browser. Browsers send one, and
// it passes only as an exact match: the assistants' sites, this site, or a local tool on any port.
// A prefix or a substring would let https://claude.ai.evil.example in.
export function allowedOrigin(origin: string | null, env: Env): boolean {
  if (origin === null) return true;
  if (allowedSites.includes(origin) || origin === readHosts(env).site) return true;
  const url = URL.parse(origin);
  return url?.origin === origin && url.protocol === "http:" && url.port !== "" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
}

const corsHeaders = {
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, accept, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name, last-event-id",
  "access-control-expose-headers": "www-authenticate, retry-after",
  "access-control-max-age": "600",
};

// Every MCP answer is private to the caller, never sniffed, never cached, and tells a browser which
// origin may read it.
function sealed(res: Response, origin: string | null): Response {
  const out = new Response(res.body, res);
  out.headers.set("x-content-type-options", "nosniff");
  out.headers.set("cache-control", "no-store");
  out.headers.set("referrer-policy", "no-referrer");
  out.headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
  out.headers.append("vary", "Origin");
  if (origin !== null) out.headers.set("access-control-allow-origin", origin);
  return out;
}

// The MCP endpoint's front door: the Origin check comes before any token check, so a page on a
// foreign origin gets no answer about sign-in and builds no server.
export async function mcpFetch(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">): Promise<Response> {
  const origin = request.headers.get("origin");
  if (!allowedOrigin(origin, env)) {
    const site = readHosts(env).site;
    return sealed(rpcError(403, -32001, `This origin may not call MCP. Call it from ${allowedSites.join(", ")}, ${site}, or a local tool on localhost.`), null);
  }
  if (request.method === "OPTIONS") {
    const res = sealed(new Response(null, { status: 204 }), origin);
    for (const [name, value] of Object.entries(corsHeaders)) res.headers.set(name, value);
    return res;
  }
  return sealed(await handle(request, env, ctx), origin);
}

// The endpoint, for every method. Every POST needs a token that checks out. A call to a cook
// tool, alone or in a batch, also needs a live session (getUser); reads need only the signature.
// A cook's calls to cook tools are free; every other message counts against the minute's reads.
async function handle(request: Request, env: Env, _ctx: Pick<ExecutionContext, "waitUntil">): Promise<Response> {
  // Server-to-client event streams would hold a Durable Object open while the assistant idles;
  // the SDK client takes 405 as "no stream" and gets its answers on the POST.
  if (request.method !== "POST") {
    if (!(await readAllowed(env, request, undefined))) return rpcError(429, -32001, networkMessage);
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }

  const messages = await rpcMessages(request.clone());
  if (messages.length > maxBatch) return rpcError(400, ErrorCode.InvalidRequest, batchMessage);

  const access = await authenticate(request.headers.get("authorization") ?? undefined, env, messages.some(isCookCall));
  if (!("cook" in access)) {
    if (access.refused === "unavailable") return unavailable();
    const invalid = access.refused === "invalid";
    const res = rpcError(401, -32001, invalid ? signInInvalid : signInRequired);
    res.headers.set("www-authenticate", challenge(env, invalid));
    return res;
  }
  const caller: McpCaller = { cookId: access.cook.userId, authorization: `Bearer ${access.cook.token}` };

  const reads = messages.length === 0 ? 1 : messages.filter((message) => !isCookCall(message)).length;
  if (!(await readAllowed(env, request, caller.cookId, reads))) return rpcError(429, -32001, readLimitMessage(caller.cookId));

  // A fresh request for the session: the client's abort signal cannot cross to a Durable Object.
  const forward = new Request(request.url, { method: "POST", headers: request.headers, body: await request.arrayBuffer() });
  const sessionId = request.headers.get("mcp-session-id");
  const sessions = env.MCP_SESSION;
  if (sessionId === null) {
    if (!startsSession(messages)) return startWithInitialize();
    return sessions.get(sessions.newUniqueId()).handle(forward, caller);
  }
  let id: DurableObjectId;
  try {
    id = sessions.idFromString(sessionId);
  } catch {
    return sessionNotFound();
  }
  return sessions.get(id).handle(forward, caller);
}
