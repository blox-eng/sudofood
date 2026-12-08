import { DurableObject } from "cloudflare:workers";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ErrorCode, isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { signInUnavailable } from "../auth/verify.ts";
import { createServer } from "./server.ts";

export function rpcError(status: number, code: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status });
}

// The answer the SDK gives for a session it does not hold; the client then starts a new one.
export const sessionNotFound = () => rpcError(404, -32001, "Session not found");

export const startWithInitialize = () => rpcError(400, ErrorCode.InvalidRequest, "Start with initialize.");

// The Worker tells the session whose request it forwards (src/mcp/access.ts): a verified token's
// subject, or "-" for a token it could not check while sign-in was down. A client's own value is dropped.
export const subjectHeader = "x-sudofood-subject";
export const unverified = "-";

const otherCook = () => rpcError(403, -32001, "This session belongs to another sign-in. Start a new session.");

// The JSON-RPC messages of a POST body, single or batch; none when it is not JSON.
export async function rpcMessages(request: Request): Promise<unknown[]> {
  const body: unknown = await request.json().catch(() => undefined);
  return Array.isArray(body) ? body : [body];
}

// Only an initialize, alone or in a batch, may start a session, and so a Durable Object.
export const startsSession = (messages: unknown[]) => messages.some((message) => isInitializeRequest(message));

// One MCP session. The session id is this object's id, so the Worker routes each request back here,
// and a tool call that waits on the cook (elicitation) finds its transport.
export class McpSession extends DurableObject<Env> {
  #transport?: WebStandardStreamableHTTPServerTransport;
  // The cook this session belongs to, from the first request that carried a token.
  #subject?: string;
  // The newest token the cook's client sent: an answer that comes late uses it, not the call's own.
  #authorization?: string;

  get sessionId(): string | undefined {
    return this.#transport?.sessionId;
  }

  override async fetch(request: Request): Promise<Response> {
    // Evicted, closed, or never opened here.
    if (!this.#transport && request.headers.has("mcp-session-id")) return sessionNotFound();

    // A session that belongs to a cook takes only that cook's checked token: while sign-in is down,
    // nothing reaches it, closing it and answering its questions included. An unchecked token
    // may only read in a session that belongs to no one, and does not claim it.
    const subject = request.headers.get(subjectHeader) ?? undefined;
    if (this.#subject !== undefined) {
      if (subject === unverified) return rpcError(503, -32001, signInUnavailable);
      if (subject !== this.#subject) return otherCook();
    } else if (subject !== unverified) {
      this.#subject = subject;
    }
    // The Worker checked this token and that it is the session's cook's.
    if (subject !== undefined && subject !== unverified) this.#authorization = request.headers.get("authorization") ?? undefined;

    if (!this.#transport) {
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => this.ctx.id.toString() });
      transport.onclose = () => {
        this.#transport = undefined;
        this.#subject = undefined;
        this.#authorization = undefined;
      };
      await createServer(this.env, () => this.#authorization).connect(transport);
      this.#transport = transport;
    }
    return this.#transport.handleRequest(request);
  }
}
