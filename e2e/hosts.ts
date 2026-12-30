import { test as base } from "@playwright/test";
import type { Hosts } from "../src/config.ts";

// Where the pages under test live (src/config.ts readHosts). The "chromium" project runs as locally,
// with REST on api.localhost and MCP on the site; "split hosts" runs the tests tagged @hosts against a
// second Worker that gives MCP its own host too and has photos switched on, as at go-live. Names under localhost reach this machine.
export const local: Hosts = { site: "http://localhost:8787", api: "http://api.localhost:8787", mcp: "http://localhost:8787/mcp" };
export const split: Hosts = { site: "http://localhost:8788", api: "http://api.localhost:8788", mcp: "http://mcp.localhost:8788" };
export const splitVars = { PUBLIC_ORIGIN: split.site, API_URL: new URL(split.api).origin, MCP_URL: split.mcp };
// The split Worker's built site and local state, apart from the main one's.
export const splitDir = ".wrangler/split-hosts";

export const test = base.extend<{ hosts: Hosts }>({ hosts: [local, { option: true }] });
