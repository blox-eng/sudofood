import { exports } from "cloudflare:workers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema, type ElicitRequest, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";

export const mcpUrl = new URL("http://localhost/mcp");

export const workerFetch = (input: string | URL | Request, init?: RequestInit) => exports.default.fetch(input, init);

type Options = {
  // Sent as the bearer token on every request of the session.
  token?: string;
  // Or headers the test may change between requests: the transport reads them for each request.
  headers?: Record<string, string>;
  // Declares the elicitation capability and answers each elicitation with this.
  elicit?: (request: ElicitRequest) => ElicitResult | Promise<ElicitResult>;
};

// The SDK's own client, talking streamable HTTP to the Worker in this test runtime.
export async function connect({ token, headers, elicit }: Options = {}): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const requestInit = headers ? { headers } : token === undefined ? undefined : { headers: { authorization: `Bearer ${token}` } };
  const transport = new StreamableHTTPClientTransport(mcpUrl, { fetch: workerFetch, requestInit });
  const client = new Client(
    { name: "test", version: "1" },
    { jsonSchemaValidator: new CfWorkerJsonSchemaValidator(), capabilities: elicit ? { elicitation: {} } : {} },
  );
  if (elicit) client.setRequestHandler(ElicitRequestSchema, (request) => elicit(request));
  await client.connect(transport);
  return { client, transport };
}
