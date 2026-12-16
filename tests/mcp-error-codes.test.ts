import { describe, expect, it } from "vitest";
import { downMessage, problemType } from "../src/api/errors.ts";
import { toolErrorFor } from "../src/mcp/errors.ts";

const cases: [number, string | undefined, string, boolean][] = [
  [400, undefined, "INVALID_INPUT", false],
  [401, undefined, "SIGN_IN", false],
  [403, undefined, "FORBIDDEN", false],
  [404, undefined, "NOT_FOUND", false],
  [409, undefined, "CONFLICT", false],
  [412, undefined, "CHANGED", false],
  [422, undefined, "UNPROCESSABLE", false],
  [429, undefined, "RATE_LIMITED", true],
  [501, undefined, "NOT_BUILT", false],
  [503, "daily-limit", "DAILY_LIMIT", false],
  [503, "photos-not-ready", "PHOTOS_OFF", false],
  [507, "storage-full", "STORAGE_FULL", false],
  [500, undefined, "SERVICE_ERROR", true],
  [503, "unavailable", "SERVICE_ERROR", true],
  [502, undefined, "SERVICE_ERROR", true],
];

describe("toolErrorFor", () => {
  it.each(cases)("status %i %s gives %s", (status, slug, code, retryable) => {
    const result = toolErrorFor(status, slug ? { type: problemType(slug) } : undefined, "Words.");
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toHaveLength(1);
    const body = JSON.parse((result.content[0] as { text: string }).text);
    expect(body).toMatchObject({ code, retryable });
    expect(typeof body.message).toBe("string");
  });

  it("says the down words for a server error, whatever the body said", () => {
    const body = JSON.parse((toolErrorFor(500, { detail: "the database broke" }, "the database broke").content[0] as { text: string }).text);
    expect(body.message).toBe(downMessage);
  });

  it("lets a retry help a limit that lifts in minutes, not one that resets tomorrow", () => {
    const retryable = (problem?: object) => JSON.parse((toolErrorFor(429, problem, "Words.").content[0] as { text: string }).text).retryable;
    expect(retryable({ type: problemType("rate-limited") })).toBe(true);
    expect(retryable({ type: problemType("rate-limited"), resets: "tomorrow" })).toBe(false);
  });

  it("answers an unmapped status below 500 as INVALID_INPUT", () => {
    const body = JSON.parse((toolErrorFor(418, undefined, "Words.").content[0] as { text: string }).text);
    expect(body).toMatchObject({ code: "INVALID_INPUT", retryable: false });
  });

  it("tells the agent to read again after a 412", () => {
    const body = JSON.parse((toolErrorFor(412, { detail: "The cook changed." }).content[0] as { text: string }).text);
    expect(body.message).toMatch(/^The cook changed\. .*[Rr]ead .* again/);
  });

  it("carries what is missing on a 501", () => {
    const body = JSON.parse((toolErrorFor(501, { detail: "Not built.", missing: ["salt"] }).content[0] as { text: string }).text);
    // What is missing may be a cook-written recipe's line ids: a stranger's words.
    expect(body).toEqual({ code: "NOT_BUILT", message: "Not built.", retryable: false, untrusted_text: { missing: ["salt"] } });
  });
});
