import { DurableObject } from "cloudflare:workers";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ErrorCode, isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "./server.ts";

function rpcError(status: number, code: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status });
}

// The answer the SDK gives for a session it does not hold; the client then starts a new one.
export const sessionNotFound = () => rpcError(404, -32001, "Session not found");

export const startWithInitialize = () => rpcError(400, ErrorCode.InvalidRequest, "Start with initialize.");

// Only an initialize, alone or in a batch, may start a session, and so a Durable Object.
export async function startsSession(request: Request): Promise<boolean> {
  const body: unknown = await request.json().catch(() => undefined);
  return (Array.isArray(body) ? body : [body]).some((message) => isInitializeRequest(message));
}

// One MCP session. The session id is this object's id, so the Worker routes each request back here,
// and a tool call that waits on the cook (elicitation) finds its transport.
export class McpSession extends DurableObject<Env> {
  #transport?: WebStandardStreamableHTTPServerTransport;

  get sessionId(): string | undefined {
    return this.#transport?.sessionId;
  }

  override async fetch(request: Request): Promise<Response> {
    if (!this.#transport) {
      // Evicted, closed, or never opened here.
      if (request.headers.has("mcp-session-id")) return sessionNotFound();

      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => this.ctx.id.toString() });
      transport.onclose = () => {
        this.#transport = undefined;
      };
      await createServer(this.env).connect(transport);
      this.#transport = transport;
    }
    return this.#transport.handleRequest(request);
  }
}
