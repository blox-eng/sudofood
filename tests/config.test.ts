import { describe, expect, it } from "vitest";
import { readAccessConfig, readAuthConfig, readConfig, readHosts } from "../src/config";

describe("readConfig", () => {
  it("accepts an https origin", () => {
    expect(readConfig({ PUBLIC_ORIGIN: "https://sudo.food" })).toEqual({ publicOrigin: "https://sudo.food" });
  });

  it("accepts plain http on localhost", () => {
    expect(readConfig({ PUBLIC_ORIGIN: "http://localhost:8787" })).toEqual({
      publicOrigin: "http://localhost:8787",
    });
  });

  it("refuses a missing PUBLIC_ORIGIN", () => {
    expect(() => readConfig({})).toThrow("PUBLIC_ORIGIN is not set.");
  });

  it("refuses plain http anywhere but localhost", () => {
    expect(() => readConfig({ PUBLIC_ORIGIN: "http://sudo.food" })).toThrow(
      "PUBLIC_ORIGIN must be an https origin, such as https://sudo.food (http only on localhost). Got 'http://sudo.food'.",
    );
  });

  it("refuses a value that is not a bare origin", () => {
    expect(() => readConfig({ PUBLIC_ORIGIN: "https://sudo.food/mcp" })).toThrow("Got 'https://sudo.food/mcp'.");
    expect(() => readConfig({ PUBLIC_ORIGIN: "sudo.food" })).toThrow("Got 'sudo.food'.");
  });
});

describe("readAccessConfig", () => {
  const settings = { ACCESS_AUD: "aud", OWNER_EMAIL: "owner@example.test" };

  it("takes an https team address", () => {
    expect(readAccessConfig({ ...settings, PUBLIC_ORIGIN: "https://sudo.food", ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com" })).toMatchObject({
      issuer: "https://team.cloudflareaccess.com",
      certsUrl: "https://team.cloudflareaccess.com/cdn-cgi/access/certs",
    });
  });

  it("takes an http localhost team address only while sudo.food itself runs on localhost", () => {
    for (const team of ["http://127.0.0.1:9999", "http://localhost:9999"]) {
      expect(readAccessConfig({ ...settings, PUBLIC_ORIGIN: "http://localhost:8787", ACCESS_TEAM_DOMAIN: team }).issuer).toBe(team);
      expect(() => readAccessConfig({ ...settings, PUBLIC_ORIGIN: "https://sudo.food", ACCESS_TEAM_DOMAIN: team })).toThrow(
        `ACCESS_TEAM_DOMAIN must be an https origin, such as https://<team>.cloudflareaccess.com. Got '${team}'.`,
      );
    }
  });
});

describe("readHosts", () => {
  const supabase = { SUPABASE_URL: "http://127.0.0.1:54321", AUTH_JWKS_URL: "http://127.0.0.1:54321/auth/v1/.well-known/jwks.json" };

  it("puts REST on api. before the site's host, and MCP on the site, when API_URL and MCP_URL are unset", () => {
    expect(readHosts({ PUBLIC_ORIGIN: "http://localhost:8787" })).toEqual({
      site: "http://localhost:8787",
      api: "http://api.localhost:8787",
      mcp: "http://localhost:8787/mcp",
    });
    expect(readAuthConfig({ PUBLIC_ORIGIN: "http://localhost:8787", ...supabase }).resource).toBe("http://localhost:8787/mcp");
  });

  it("takes a host of their own for each", () => {
    const vars = { PUBLIC_ORIGIN: "https://sudo.food", API_URL: "https://api.sudo.food", MCP_URL: "https://mcp.sudo.food" };
    expect(readHosts(vars)).toEqual({ site: "https://sudo.food", api: "https://api.sudo.food", mcp: "https://mcp.sudo.food" });
    expect(readAuthConfig({ ...vars, ...supabase }).resource).toBe("https://mcp.sudo.food");
  });

  it("takes plain http on a localhost name", () => {
    expect(readHosts({ PUBLIC_ORIGIN: "http://localhost:8788", API_URL: "http://api.localhost:8788", MCP_URL: "http://mcp.localhost:8788" })).toEqual({
      site: "http://localhost:8788",
      api: "http://api.localhost:8788",
      mcp: "http://mcp.localhost:8788",
    });
  });

  it.each([
    ["API_URL", "http://api.sudo.food", "API_URL must be an https origin, such as https://api.sudo.food (http only on localhost). Got 'http://api.sudo.food'."],
    ["API_URL", "https://api.sudo.food/", "Got 'https://api.sudo.food/'."],
    ["MCP_URL", "https://mcp.sudo.food/", "MCP_URL must be an https origin, such as https://mcp.sudo.food (http only on localhost). Got 'https://mcp.sudo.food/'."],
    ["MCP_URL", "https://sudo.food/mcp", "Got 'https://sudo.food/mcp'."],
    ["MCP_URL", "http://localhost.evil.example", "Got 'http://localhost.evil.example'."],
  ])("refuses %s=%s", (name, value, message) => {
    expect(() => readHosts({ PUBLIC_ORIGIN: "https://sudo.food", [name]: value })).toThrow(message);
  });

  it("refuses two parts on one host", () => {
    const message = "PUBLIC_ORIGIN, API_URL and MCP_URL must be three different hosts.";
    expect(() => readHosts({ PUBLIC_ORIGIN: "https://sudo.food", API_URL: "https://sudo.food" })).toThrow(message);
    expect(() => readHosts({ PUBLIC_ORIGIN: "https://sudo.food", MCP_URL: "https://sudo.food" })).toThrow(message);
    expect(() => readHosts({ PUBLIC_ORIGIN: "https://sudo.food", API_URL: "https://x.sudo.food", MCP_URL: "https://x.sudo.food" })).toThrow(message);
  });
});
