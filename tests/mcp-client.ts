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
