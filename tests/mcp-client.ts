import { exports } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/client/validators/cf-worker";

export const mcpUrl = new URL("http://localhost/mcp");

export const workerFetch = (input: string | URL | Request, init?: RequestInit) => exports.default.fetch(input, init);

// "legacy" is the 2025-era handshake (initialize); "modern" is MCP 2026-07-28 (server/discover).
export type Era = "legacy" | "modern";

// The SDK's own client, talking streamable HTTP to the Worker in this test runtime, signed in when
// given a cook's token. It speaks the 2025-era protocol unless asked for the modern one.
export async function connect(token?: string, era: Era = "legacy"): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const requestInit = token === undefined ? undefined : { headers: { authorization: `Bearer ${token}` } };
  const transport = new StreamableHTTPClientTransport(mcpUrl, { fetch: workerFetch, requestInit });
  const client = new Client(
    { name: "test", version: "1" },
    {
      jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
      versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" },
    },
  );
  await client.connect(transport);
  return { client, transport };
}

// One 2026-07-28 tools/call as raw JSON-RPC, so a test controls the client's capabilities and a
// retry's requestState and inputResponses. A client shows forms unless given other capabilities.
export type Retry = { requestState?: string; inputResponses?: Record<string, unknown> };
export const showsForms = { elicitation: { form: {} } };
export const noForms = {};

export async function modernTool(token: string, name: string, args: Record<string, unknown>, retry: Retry = {}, capabilities: object = showsForms): Promise<any> {
  const res = await exports.default.fetch(
    new Request(mcpUrl, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          ...retry,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": capabilities,
          },
        },
      }),
    }),
  );
  const text = await res.text();
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(data === undefined ? text : data.slice(6));
}

// A tool's answer as JSON: its first text.
export const answerOf = (reply: any) => JSON.parse(reply.result.content[0].text);
