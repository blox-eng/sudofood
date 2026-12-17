import { expect } from "@playwright/test";
import { assistantToken, deleteCooks } from "./cook.ts";
import { test } from "./hosts.ts";

// The Worker behind wrangler dev, static assets included, on hosts of its own for REST and MCP: what
// tests/hosts.test.ts checks on the Worker alone, here with the asset layer in front of it.
test.beforeEach(({ hosts }) => test.skip(new URL(hosts.mcp).origin === hosts.site, "needs MCP on a host of its own"));
test.afterAll(deleteCooks);

const initialize = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "e2e", version: "1" } },
};
const rpc = (url: string, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(initialize),
  });

const isPage = (res: Response, body: string) => /text\/html/.test(res.headers.get("content-type") ?? "") || /<html|<!doctype/i.test(body);

test("MCP answers at the root of its host, and asks for a sign-in first", { tag: "@hosts" }, async ({ hosts }) => {
  const res = await rpc(hosts.mcp);

  expect(res.status).toBe(401);
  expect(res.headers.get("www-authenticate")).toBe(
    `Bearer resource_metadata="${new URL(hosts.mcp).origin}/.well-known/oauth-protected-resource"`,
  );
  expect(res.headers.get("mcp-session-id")).toBeNull();
});

test("a token for another address is refused there, with the MCP host's challenge", { tag: "@hosts" }, async ({ hosts }) => {
  const res = await rpc(hosts.mcp, { authorization: `Bearer ${await assistantToken(`${hosts.site}/mcp`)}` });

  expect(res.status).toBe(401);
  expect(res.headers.get("www-authenticate")).toBe(
    `Bearer resource_metadata="${new URL(hosts.mcp).origin}/.well-known/oauth-protected-resource", error="invalid_token"`,
  );
  expect(res.headers.get("mcp-session-id")).toBeNull();
});

test("a cook's token for the MCP host initializes, with no session to keep", { tag: "@hosts" }, async ({ hosts }) => {
  const res = await rpc(hosts.mcp, { authorization: `Bearer ${await assistantToken(hosts.mcp)}` });

  expect(res.status).toBe(200);
  expect(res.headers.get("mcp-session-id")).toBeNull();
  expect(await res.text()).toContain('"name":"sudo.food"');
});

test("the API and MCP hosts never serve the site's pages", { tag: "@hosts" }, async ({ hosts }) => {
  const api = new URL(hosts.api).origin;
  const mcp = new URL(hosts.mcp).origin;
  for (const url of [`${mcp}/`, `${api}/`, `${api}/docs/`, `${mcp}/docs/filters/`, `${api}/assets/hero.js`, `${mcp}/docs/`]) {
    const res = await fetch(url);
    const body = await res.text();
    expect(isPage(res, body), url).toBe(false);
    if (url.startsWith(api) || url.endsWith(".js")) expect(res.status, url).toBe(404);
  }
});

test("the site host serves its pages, each with the site's CSP, and a published recipe's page", { tag: "@hosts" }, async ({ hosts }) => {
  for (const path of ["/", "/docs/", "/docs/filters/"]) {
    const res = await fetch(`${hosts.site}${path}`);
    expect(res.status, path).toBe(200);
    expect(isPage(res, await res.text()), path).toBe(true);
    expect(res.headers.get("content-security-policy"), path).toContain(`connect-src 'self' ${new URL(hosts.api).origin};`);
  }
  const list = await fetch(`${hosts.site}/recipes/`, { redirect: "manual" });
  expect(list.status).toBe(308);
  expect(new URL(list.headers.get("location")!, hosts.site).pathname).toBe("/recipes");
  const slashed = await fetch(`${hosts.site}/recipes/carbonara/`, { redirect: "manual" });
  expect(slashed.status).toBe(308);
  expect(new URL(slashed.headers.get("location")!, hosts.site).pathname).toBe("/recipes/carbonara");
  const recipe = await fetch(`${hosts.site}/recipes/carbonara`);
  expect(recipe.status).toBe(200);
  expect(await recipe.text()).toContain('"@type":"Recipe"');
});
