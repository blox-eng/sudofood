import type { CallToolResult } from "@modelcontextprotocol/server";
import { downMessage, problemType } from "../api/errors.ts";

export type Problem = { type?: string; detail?: string; missing?: unknown; resets?: string };

type Code = { code: string; retryable: boolean };

const plain: Record<number, string> = {
  400: "INVALID_INPUT",
  401: "SIGN_IN",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  412: "CHANGED",
  422: "UNPROCESSABLE",
  501: "NOT_BUILT",
  507: "STORAGE_FULL",
};

// Whether a retry can help: a rate limit lifts in an hour at most, unless it resets tomorrow, and a server error may pass; every other
// answer stays the same until the agent or the cook changes something.
function codeFor(status: number, problem: Problem | undefined): Code {
  if (status === 429) return { code: "RATE_LIMITED", retryable: problem?.resets !== "tomorrow" };
  if (status === 503 && problem?.type === problemType("daily-limit")) return { code: "DAILY_LIMIT", retryable: false };
  if (status === 503 && problem?.type === problemType("photos-not-ready")) return { code: "PHOTOS_OFF", retryable: false };
  const code = plain[status];
  if (code !== undefined) return { code, retryable: false };
  if (status >= 500) return { code: "SERVICE_ERROR", retryable: true };
  // Any other status below 500 (405, 413, 415 ...) is a request the agent has to change.
  return { code: "INVALID_INPUT", retryable: false };
}

// A failed tool's answer: one JSON text block, { code, message, retryable }, and isError. A server error
// says the down words, never the server's own. A 501 passes on what it knows is missing.
export function toolErrorFor(status: number, problem?: Problem, message?: string): CallToolResult {
  const { code, retryable } = codeFor(status, problem);
  let words = message ?? problem?.detail ?? "";
  if (code === "SERVICE_ERROR") words = downMessage;
  if (code === "CHANGED") words = `${words} Read it again first, then make the change.`.trim();
  const body = { code, message: words, retryable, ...(code === "NOT_BUILT" && problem?.missing !== undefined && { missing: problem.missing }) };
  return { isError: true, content: [{ type: "text", text: JSON.stringify(body) }] };
}
