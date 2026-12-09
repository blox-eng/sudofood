import { exports } from "cloudflare:workers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type ElicitRequest, ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";

export const mcpUrl = new URL("http://localhost/mcp");

export const workerFetch = (input: string | URL | Request, init?: RequestInit) => exports.default.fetch(input, init);

export type Elicit = (request: ElicitRequest) => ElicitResult | Promise<ElicitResult>;

// The SDK's own client, talking streamable HTTP to the Worker in this test runtime, signed in when
// given a cook's token. Given elicit, it declares form elicitation and answers each form with it.
export async function connect(token?: string, elicit?: Elicit): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const requestInit = token === undefined ? undefined : { headers: { authorization: `Bearer ${token}` } };
  const transport = new StreamableHTTPClientTransport(mcpUrl, { fetch: workerFetch, requestInit });
  const client = new Client(
    { name: "test", version: "1" },
    { jsonSchemaValidator: new CfWorkerJsonSchemaValidator(), capabilities: elicit ? { elicitation: { form: {} } } : {} },
  );
  if (elicit) client.setRequestHandler(ElicitRequestSchema, (request) => elicit(request));
  await client.connect(transport);
  return { client, transport };
}
