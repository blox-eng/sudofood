import type { Context } from "hono";
import { readAuthConfig, readConfig } from "../config.ts";

export const metadataPaths = ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"];

// RFC 9728: what an assistant reads to find where its cook signs in.
export function protectedResource(c: Context<{ Bindings: Env }>) {
  const { resource, issuer } = readAuthConfig(c.env);
  return c.json({
    resource,
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
    resource_name: "sudo.food",
  });
}

// RFC 6750 and the MCP authorization spec: the 401 that starts sign-in.
export function challenge(env: { PUBLIC_ORIGIN?: string }, invalidToken: boolean): string {
  const metadata = `${readConfig(env).publicOrigin}${metadataPaths[0]}`;
  return `Bearer resource_metadata="${metadata}"${invalidToken ? ', error="invalid_token"' : ""}`;
}
