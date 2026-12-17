import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/client/validators/cf-worker";
import { decodeJwt, importJWK, SignJWT, type JWTPayload } from "jose";
import { describe, expect, inject, it } from "vitest";
import worker from "../src/index.ts";

// The Worker as it runs at go-live: the site on sudo.food, REST on api.sudo.food, MCP on mcp.sudo.food.
const fixture = inject("auth");
const site = "https://sudo.food";
const apiHost = "https://api.sudo.food";
const mcpHost = "https://mcp.sudo.food";
const split = { PUBLIC_ORIGIN: site, API_URL: apiHost, MCP_URL: mcpHost };
const challenge = `Bearer resource_metadata="${mcpHost}/.well-known/oauth-protected-resource"`;

const at = (url: string, init?: RequestInit) => worker.fetch(new Request(url, init), { ...env, ...split }, createExecutionContext());

const initialize = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};
const rpc = (url: string, headers: Record<string, string> = {}) =>
  at(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(initialize),
  });

async function mint(claims: JWTPayload): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload = { sub: crypto.randomUUID(), role: "authenticated", session_id: crypto.randomUUID() };
  return new SignJWT({ ...payload, iss: fixture.issuer, aud: mcpHost, iat: now, exp: now + 600, ...claims })
    .setProtectedHeader({ alg: "ES256", kid: fixture.testKey.kid!, typ: "JWT" })
    .sign(await importJWK(fixture.testKey, "ES256"));
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function expectRefused(res: Response) {
  expect(res.status).toBe(401);
  expect(res.headers.get("www-authenticate")).toBe(`${challenge}, error="invalid_token"`);
  expect(res.headers.get("mcp-session-id")).toBeNull();
}

describe("each host answers for its own part", () => {
  it("serves REST at the root of api.sudo.food", async () => {
    const res = await at(`${apiHost}/recipes?limit=1`);

    expect(res.status).toBe(200);
    expect(((await res.json()) as { items: unknown[] }).items).toHaveLength(1);
  });

  it("serves MCP at the root of mcp.sudo.food", async () => {
    const transport = new StreamableHTTPClientTransport(new URL(mcpHost), {
      fetch: async (input, init) => at(String(input), init),
      requestInit: { headers: bearer(fixture.cookCMcpHost) },
    });
    const client = new Client({ name: "test", version: "1" }, { jsonSchemaValidator: new CfWorkerJsonSchemaValidator() });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toContain("list_recipes");
    } finally {
      await client.close();
    }
  });

  it("names https://mcp.sudo.food as the protected resource, on the MCP host", async () => {
    const res = await at(`${mcpHost}/.well-known/oauth-protected-resource`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      resource: mcpHost,
      authorization_servers: [fixture.issuer],
      bearer_methods_supported: ["header"],
      resource_name: "sudo.food",
    });
  });

  it("points the sign-in challenge at the MCP host's metadata", async () => {
    const res = await at(`${apiHost}/me`);

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(challenge);
  });
});

describe("the site host never handles REST or MCP", () => {
  it("sends GET /mcp on to the MCP host with a 308", async () => {
    const res = await at(`${site}/mcp`);

    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe(`${mcpHost}/`);
  });

  it("answers GET /recipes?limit=1 with the recipes page, not REST's list", async () => {
    const res = await at(`${site}/recipes?limit=1`);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
  });

  it.each(["/me", "/v1/recipes", "/v1"])("answers GET %s with its 404 page: REST answers only on its own host", async (path) => {
    const res = await at(`${site}${path}`);
    const answered = res.status === 308 ? await at(new URL(res.headers.get("location")!, site).href) : res;

    expect(answered.status).toBe(404);
    expect(await answered.text()).toContain("404: dinner not found");
  });

  it.each(["/V1/recipes", "/v1%2Frecipes", "/v1/%2e%2e/mcp", "/MCP"])("does not serve %s, another spelling of a REST or MCP path", async (path) => {
    const res = await rpc(`${site}${path}`);

    expect(res.status).not.toBe(200);
    expect(res.headers.get("mcp-session-id")).toBeNull();
  });

  it("answers a POST to /mcp with a 308 and no session", async () => {
    const res = await rpc(`${site}/mcp`);

    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe(`${mcpHost}/`);
    expect(res.headers.get("mcp-session-id")).toBeNull();
    expect(await res.text()).toBe("");
  });

  it("answers a cook's POST of a REST path with 404 and handles nothing", async () => {
    const res = await at(`${site}/me`, {
      method: "POST",
      headers: { ...bearer(fixture.cookCMcpHost), "content-type": "application/json" },
      body: JSON.stringify({ handle: "renamed" }),
    });

    expect(res.status).toBe(404);
    expect(res.headers.get("location")).toBeNull();
  });

  it("serves no protected-resource metadata, which would name another host's resource", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const res = await at(`${site}${path}`);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).not.toContain(mcpHost);
    }
  });
});

describe("the site is the marketing site", () => {
  it.each(["/recipes/no-such-recipe", "/recipes/no-such-recipe/", "/cooks/"])("serves no cookbook, cook page or unknown recipe at %s", async (path) => {
    const res = await at(`${site}${path}`);
    const answered = res.status === 308 ? await at(new URL(res.headers.get("location")!, site).href) : res;

    expect(answered.status).toBe(404);
    expect(await answered.text()).toContain("404: dinner not found");
  });
});

describe("a host the Worker does not expect", () => {
  it("is never handled as REST or MCP", async () => {
    const page = await at("https://evil.example/recipes");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect((await at("https://evil.example/v1/recipes")).status).toBe(404);
    expect((await at("https://evil.example/mcp")).status).toBe(308);
    const post = await rpc("https://evil.example/mcp");
    expect(post.status).toBe(308);
    expect(post.headers.get("mcp-session-id")).toBeNull();
  });

  it("does not reach MCP at its root", async () => {
    const res = await rpc("https://evil.example/");
    expect(res.status).toBe(404);
    expect(res.headers.get("mcp-session-id")).toBeNull();
  });
});

describe("the API and MCP hosts answer only for themselves", () => {
  it.each([
    [`${mcpHost}/recipes`],
    [`${mcpHost}/mcp`],
    [`${mcpHost}/auth/sign-in`],
    [`${mcpHost}/cooks/x`],
    [`${mcpHost}/.well-known/oauth-protected-resource/mcp`],
    [`${apiHost}/`],
    [`${apiHost}/v1/recipes`],
    [`${apiHost}/mcp`],
    [`${apiHost}/auth/sign-in`],
    [`${apiHost}/.well-known/oauth-protected-resource`],
  ])("%s is not found", async (url) => {
    const res = await at(url);
    expect(res.status).toBe(404);
  });

  it("does not open an MCP session on the API host", async () => {
    for (const url of [`${apiHost}/`, `${apiHost}/mcp`]) {
      const res = await rpc(url);
      expect(res.status, url).toBe(404);
      expect(res.headers.get("mcp-session-id"), url).toBeNull();
    }
  });
});

describe("the icon on every host", () => {
  // An assistant's connector list and a browser tab ask the host they know for its icon.
  it.each([site, apiHost, mcpHost])("%s/favicon.ico answers with sudo.food's icon", async (host) => {
    const res = await at(`${host}/favicon.ico`);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^image\//);
    expect(new Uint8Array(await res.arrayBuffer()).subarray(0, 4)).toEqual(new Uint8Array([0, 0, 1, 0]));
  });
});

describe("tokens on the MCP host", () => {
  it("refuses a token for the old audience https://sudo.food/mcp", async () => {
    await expectRefused(await rpc(mcpHost, bearer(await mint({ aud: `${site}/mcp` }))));
    await expectRefused(await at(`${apiHost}/me`, { headers: bearer(await mint({ aud: `${site}/mcp` })) }));
  });

  it("refuses a token minted for the site or the API host, at MCP and at REST", async () => {
    for (const aud of [site, apiHost, `${apiHost}/v1`, `${mcpHost}/`]) {
      await expectRefused(await rpc(mcpHost, bearer(await mint({ aud }))));
      await expectRefused(await at(`${apiHost}/me`, { headers: bearer(await mint({ aud })) }));
    }
  });

  it("takes a cook's token for https://mcp.sudo.food, at MCP and at REST", async () => {
    const res = await rpc(mcpHost, bearer(fixture.cookCMcpHost));
    expect(res.status).toBe(200);
    await res.body?.cancel();

    const me = await at(`${apiHost}/me`, { headers: bearer(fixture.cookCMcpHost) });
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({ id: decodeJwt(fixture.cookCMcpHost).sub, handle: fixture.handleC, level: 0, score: 0, next_score: 3, next: "3 more 👍 to level 1", limitless: false });
  });
});

describe("CORS on the API host", () => {
  const preflight = (origin: string, method = "GET", headers = "") =>
    at(`${apiHost}/recipes`, {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": method, ...(headers ? { "access-control-request-headers": headers } : {}) },
    });

  it("lets the site read, with no credentials", async () => {
    const res = await at(`${apiHost}/recipes?limit=1`, { headers: { origin: site } });

    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe(site);
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("vary")).toMatch(/origin/i);
  });

  it("gives a foreign origin no Access-Control-Allow-Origin", async () => {
    for (const origin of ["https://evil.example", "https://sudo.food.evil.example", "null", apiHost, mcpHost]) {
      const res = await at(`${apiHost}/recipes?limit=1`, { headers: { origin } });
      expect(res.headers.get("access-control-allow-origin"), origin).toBeNull();
      expect(res.headers.get("access-control-allow-credentials"), origin).toBeNull();
    }
  });

  it("answers the site's preflight for GET only, with no credentials and no extra headers", async () => {
    const res = await preflight(site, "GET", "authorization, content-type");

    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(site);
    expect(res.headers.get("access-control-allow-methods")).toBe("GET");
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("access-control-allow-headers") ?? "").not.toMatch(/authorization|content-type/i);
  });

  it("gives a foreign preflight no Access-Control-Allow-Origin", async () => {
    const res = await preflight("https://evil.example", "POST", "authorization");

    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("never answers with a wildcard origin", async () => {
    for (const res of [await preflight(site), await at(`${apiHost}/recipes`, { headers: { origin: site } }), await at(`${apiHost}/recipes`)]) {
      expect(res.headers.get("access-control-allow-origin")).not.toBe("*");
    }
  });
});
