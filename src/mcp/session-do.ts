import { DurableObject } from "cloudflare:workers";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ErrorCode, isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { McpCaller } from "./http.ts";
import { createServer } from "./server.ts";

export function rpcError(status: number, code: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status });
}

// The answer the SDK gives for a session it does not hold; the client then starts a new one.
export const sessionNotFound = () => rpcError(404, -32001, "Session not found");

export const startWithInitialize = () => rpcError(400, ErrorCode.InvalidRequest, "Start with initialize.");

const otherCook = () => rpcError(403, -32001, "This session belongs to another sign-in. Start a new session.");

// The JSON-RPC messages of a POST body, single or batch; none when it is not JSON.
export async function rpcMessages(request: Request): Promise<unknown[]> {
  const body: unknown = await request.json().catch(() => undefined);
  return Array.isArray(body) ? body : [body];
}

// Only an initialize, alone or in a batch, may start a session, and so a Durable Object.
export const startsSession = (messages: unknown[]) => messages.some((message) => isInitializeRequest(message));

// One MCP session. The session id is this object's id, so the Worker routes each request back here.
export class McpSession extends DurableObject<Env> {
  #transport?: WebStandardStreamableHTTPServerTransport;
  // The cook this session belongs to, from its first request.
  #cookId?: string;

  get sessionId(): string | undefined {
    return this.#transport?.sessionId;
  }

  // The Worker calls this with the cook its check of the token found: no header carries it, so a
  // client cannot set it.
  async handle(request: Request, caller: McpCaller): Promise<Response> {
    // Evicted, closed, or never opened here.
    if (!this.#transport && request.headers.has("mcp-session-id")) return sessionNotFound();

    this.#cookId ??= caller.cookId;
    if (caller.cookId !== this.#cookId) return otherCook();

    if (!this.#transport) {
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => this.ctx.id.toString() });
      transport.onclose = () => {
        this.#transport = undefined;
        this.#cookId = undefined;
      };
      await createServer(this.env).connect(transport);
      this.#transport = transport;
    }
    return this.#transport.handleRequest(request, { authInfo: { token: "", clientId: "", scopes: [], extra: { caller } } });
  }
}
