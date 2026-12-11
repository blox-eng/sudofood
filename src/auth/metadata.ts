import type { Context } from "hono";
import { readAuthConfig, readHosts } from "../config.ts";

export const metadataPaths = ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"];

// RFC 9728: what an assistant reads to find where its cook signs in.
export function protectedResource(c: Context<{ Bindings: Env }>) {
  const { resource, issuer } = readAuthConfig(c.env);
  // Any page may read it: it names public things, and a browser client starts sign-in from it.
  c.header("access-control-allow-origin", "*");
  c.header("cache-control", "public, max-age=3600");
  return c.json({
    resource,
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
    resource_name: "sudo.food",
  });
}

// RFC 6750 and the MCP authorization spec: the 401 that starts sign-in, on REST too. It points at
// the MCP host, the one host that serves the metadata.
export function challenge(env: Env, invalidToken: boolean): string {
  const metadata = `${new URL(readHosts(env).mcp).origin}${metadataPaths[0]}`;
  return `Bearer resource_metadata="${metadata}"${invalidToken ? ', error="invalid_token"' : ""}`;
}
