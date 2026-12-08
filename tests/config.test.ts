import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config";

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
