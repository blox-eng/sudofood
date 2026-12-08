import { describe, expect, it } from "vitest";
import { readAccessConfig, readConfig } from "../src/config";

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
