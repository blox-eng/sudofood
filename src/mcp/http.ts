import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { routes } from "../api/app.ts";
import { challenge } from "../auth/metadata.ts";
import { authenticate, signInInvalid, signInRequired, signInUnavailable } from "../auth/verify.ts";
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

// The MCP endpoint, for every method. Every POST needs a token that checks out. A call to a cook
// tool, alone or in a batch, also needs a live session (getUser); reads need only the signature.
// A cook's calls to cook tools are free; every other message counts against the minute's reads.
export async function mcpFetch(request: Request, env: Env, _ctx: Pick<ExecutionContext, "waitUntil">): Promise<Response> {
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
