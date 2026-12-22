import { type AuthInfo, createMcpHandler, type McpHttpHandler, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { routes } from "../api/app.ts";
import { downMessage } from "../api/errors.ts";
import { isOwnerCaller, ownerOnlyMessage } from "../api/routes/owner.ts";
import { challenge } from "../auth/metadata.ts";
import { authenticate, signInInvalid, signInRequired, signInUnavailable } from "../auth/verify.ts";
import { readHosts } from "../config.ts";
import { batchMessage, cookCallsAllowed, cookReadMessage, maxBatch, networkMessage, readAllowed, readLimitMessage } from "../limits.ts";
import { recordActivity } from "./activity.ts";
import { toolErrorFor } from "./errors.ts";
import { jobs } from "./jobs.ts";
import { renamedError } from "./renamed.ts";
import { createServer } from "./server.ts";

// Who is calling, from the token the Worker has checked, and whether that account is the owner's. The
// server takes it from the handler's authInfo, which the Worker sets, never from a header of the request.
export type McpCaller = { cookId: string; authorization: string; owner: boolean };

// A cap on each POST body, so a request cannot make the Worker parse an unbounded body.
const maxBodyBytes = 65_536;
const tooLargeMessage = "This request is over 64 KiB. Send a smaller request, or fewer calls in one batch.";
// add_photo's photos as data must fit in the cap: base64 makes 45 KB of photo about 60 KB.
const photoAdvice = "A photo as data must be under about 45 KB: send a phone photo by link, or with upload_link: true for the cook to send their own.";
const callsAddPhoto = (head: Uint8Array) => /"name"\s*:\s*"add_photo"/.test(new TextDecoder().decode(head));

export function rpcError(status: number, code: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status });
}

// sudo.food sends no change notifications, so it opens no listen stream: one would hold a connection
// open for nothing and count against the isolate's stream cap.
const listenMessage = "sudo.food sends no notifications, so there is nothing to listen to. Call find_recipes or another tool to read the latest.";

const isListen = (message: unknown) =>
  typeof message === "object" && message !== null && (message as { method?: unknown }).method === "subscriptions/listen";

// Each tool's access, a job's before a route's of the same name. A route's own name is an old name now,
// which keeps its route's access: an owner's old name is the owner's alone.
const toolAccess = new Map<string, string>([...routes.map((route) => [route.operationId, route["x-access"]] as const), ...jobs.map((job) => [job.name, job.access] as const)]);

function calledName(message: unknown) {
  if (typeof message !== "object" || message === null) return undefined;
  const { method, params } = message as { method?: unknown; params?: { name?: unknown } };
  return method === "tools/call" && typeof params?.name === "string" ? params.name : undefined;
}

const calledAccess = (message: unknown) => toolAccess.get(calledName(message) ?? "");

// A call to a cook's or the owner's tool needs a live session, and counts against the cook's own
// minute (COOK_LIMIT), not the minute's reads.
const isCookCall = (message: unknown) => ["cook", "owner"].includes(calledAccess(message) ?? "");

// A message that echoes a requestState counts as a read, cook call or not: the SDK checks the state
// before any route's own limit, so a flood of bad states meets the minute's limit first.
const echoesState = (message: unknown) =>
  typeof message === "object" && message !== null && (message as { params?: { requestState?: unknown } }).params?.requestState !== undefined;
const isOwnerCall = (message: unknown) => calledAccess(message) === "owner";

// A cook's server lists no owner tool, so a call to one by name gets the owner-only words here, as the
// REST route answers, not the SDK's "not found". A batch that holds one is refused whole.
function ownerOnly(messages: unknown[]): Response {
  const [message] = messages as { id?: unknown }[];
  if (messages.length !== 1 || message?.id === undefined) return rpcError(403, -32001, ownerOnlyMessage);
  return Response.json({ jsonrpc: "2.0", id: message.id, result: toolErrorFor(403, undefined, ownerOnlyMessage) });
}

// A call of an old tool name gets what replaced it here, as the SDK lists no such tool. A batch that
// holds one is refused whole, with the first one's words.
function renamedCall(messages: unknown[]): Response | undefined {
  const [renamed] = messages.flatMap((message) => {
    const error = renamedError(calledName(message) ?? "");
    return error === undefined ? [] : [{ message: message as { id?: unknown }, error }];
  });
  if (renamed === undefined) return undefined;
  if (messages.length !== 1 || renamed.message.id === undefined) {
    return rpcError(400, ProtocolErrorCode.InvalidParams, JSON.parse((renamed.error.content[0] as { text: string }).text).message);
  }
  return Response.json({ jsonrpc: "2.0", id: renamed.message.id, result: renamed.error });
}

// One refused row for a request that calls an owner tool as a cook, for the first one it names, so a
// batch writes one row. The era and the client's name come from the message's _meta, as they do for a
// tool the server ran.
function recordRefusedOwnerCall(env: Env, ctx: Pick<ExecutionContext, "waitUntil">, userId: string, messages: unknown[]): void {
  const message = messages.find(isOwnerCall) as { params: { name: string; _meta?: Record<string, { name?: unknown } | string | null | undefined> } };
  const info = message.params._meta?.["io.modelcontextprotocol/clientInfo"];
  recordActivity(env, ctx.waitUntil.bind(ctx), {
    userId,
    tool: message.params.name,
    outcome: "refused",
    code: "403",
    ms: 0,
    era: message.params._meta?.["io.modelcontextprotocol/protocolVersion"] === undefined ? "legacy" : "modern",
    client: typeof info === "object" && info !== null && typeof info.name === "string" ? info.name : undefined,
  });
}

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
  "access-control-allow-headers": "authorization, content-type, accept, mcp-protocol-version, mcp-method, mcp-name",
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
  let res: Response;
  try {
    res = await handle(request, env, ctx);
  } catch (err) {
    console.error("mcp: a request failed", err);
    res = rpcError(500, ProtocolErrorCode.InternalError, downMessage);
  }
  return sealed(res, origin);
}

function joined(chunks: Uint8Array[]): Uint8Array {
  const body = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return body;
}

// The body, read up to maxBodyBytes. Past that, only its first maxBodyBytes, to say which tool it
// calls; the rest is never read.
async function boundedBody(request: Request): Promise<{ body: Uint8Array } | { head: Uint8Array }> {
  if (request.body === null) return { body: new Uint8Array() };
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body.getReader();
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    if (size + chunk.value.byteLength > maxBodyBytes) {
      chunks.push(chunk.value.subarray(0, maxBodyBytes - size));
      await reader.cancel();
      return { head: joined(chunks) };
    }
    size += chunk.value.byteLength;
    chunks.push(chunk.value);
  }
  return { body: joined(chunks) };
}

// The JSON-RPC messages of a POST body, single or batch; none when it is not JSON.
function rpcMessages(body: Uint8Array): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    parsed = undefined;
  }
  return Array.isArray(parsed) ? parsed : [parsed];
}

// One handler per Env: in production that is once per isolate. Every request gets a fresh server
// from the factory, so nothing outlives a request. A 2025-era client is served statelessly: no
// session id, and a server-to-client request such as elicitation has no channel back.
const handlers = new WeakMap<Env, McpHttpHandler>();

function handlerFor(env: Env): McpHttpHandler {
  let handler = handlers.get(env);
  if (!handler) {
    handler = createMcpHandler((ctx) => createServer(env, ctx), { legacy: "stateless", maxRequestBodySize: maxBodyBytes, responseMode: "auto" });
    handlers.set(env, handler);
  }
  return handler;
}

// The endpoint, for every method. Every POST needs a token that checks out. A call to a cook or
// owner tool, alone or in a batch, also needs a live session (getUser); reads need only the
// signature. Only the owner's account sees or calls owner tools. Calls to cook and owner tools count
// against the cook's own minute, and against the minute's reads too when they echo a requestState;
// every other message counts against the minute's reads.
async function handle(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">): Promise<Response> {
  // No sessions means no server-to-client event stream to open or session to delete.
  if (request.method !== "POST") {
    if (!(await readAllowed(env, request, undefined))) return rpcError(429, -32001, networkMessage);
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }

  const read = await boundedBody(request);
  if ("head" in read) return rpcError(413, ProtocolErrorCode.InvalidRequest, callsAddPhoto(read.head) ? `${tooLargeMessage} ${photoAdvice}` : tooLargeMessage);
  const { body } = read;
  const messages = rpcMessages(body);
  if (messages.length > maxBatch) return rpcError(400, ProtocolErrorCode.InvalidRequest, batchMessage);
  if (messages.some(isListen)) return rpcError(400, ProtocolErrorCode.MethodNotFound, listenMessage);

  const access = await authenticate(request.headers.get("authorization") ?? undefined, env, messages.some(isCookCall));
  if (!("cook" in access)) {
    if (access.refused === "unavailable") return unavailable();
    const invalid = access.refused === "invalid";
    const res = rpcError(401, -32001, invalid ? signInInvalid : signInRequired);
    res.headers.set("www-authenticate", challenge(env, invalid));
    return res;
  }
  const { cook } = access;
  // Only a request that holds an owner tool call needs the answer: any other goes on as a cook's.
  let owner = false;
  try {
    owner = await isOwnerCaller(env, cook.userId);
  } catch {
    if (messages.some(isOwnerCall)) return unavailable();
  }
  if (!owner && messages.some(isOwnerCall)) {
    // The refusal counts as one read, so probing owner tools is limited like any other read.
    if (!(await readAllowed(env, request, cook.userId, 1))) return rpcError(429, -32001, readLimitMessage(cook.userId));
    recordRefusedOwnerCall(env, ctx, cook.userId, messages);
    return ownerOnly(messages);
  }
  const caller: McpCaller = { cookId: cook.userId, authorization: `Bearer ${cook.token}`, owner };

  const reads = messages.length === 0 ? 1 : messages.filter((message) => !isCookCall(message) || echoesState(message)).length;
  if (!(await readAllowed(env, request, caller.cookId, reads))) return rpcError(429, -32001, readLimitMessage(caller.cookId));
  const cookCalls = messages.filter(isCookCall).length;
  if (!(await cookCallsAllowed(env, request, caller.cookId, cookCalls))) return rpcError(429, -32001, cookReadMessage);
  const renamed = renamedCall(messages);
  if (renamed !== undefined) return renamed;

  // sudo.food grants no OAuth scopes, and a first-party sign-in has no OAuth client, so clientId is "".
  const authInfo: AuthInfo = {
    token: cook.token,
    clientId: cook.clientId ?? "",
    scopes: [],
    expiresAt: cook.expiresAt,
    extra: { caller, waitUntil: ctx.waitUntil.bind(ctx) },
  };
  const forward = new Request(request.url, { method: "POST", headers: request.headers, body });
  return handlerFor(env).fetch(forward, { authInfo });
}
