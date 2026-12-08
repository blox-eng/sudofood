import { readConfig } from "./config.ts";

const siteverify = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

type Result = { success?: boolean; action?: string; hostname?: string; metadata?: { result_with_testing_key?: boolean } };

// Server-side Turnstile check; fails closed. A token passes once, for this action, on sudo.food's own
// host. Cloudflare's test keys answer with no action and hostname example.com, so a test-key result
// counts only while sudo.food runs on localhost.
export async function passesTurnstile(env: Env, token: unknown, action: string, ip?: string): Promise<boolean> {
  if (typeof token !== "string" || token.length === 0 || token.length > 2048) return false;
  if (!env.TURNSTILE_SECRET) throw new Error("TURNSTILE_SECRET is not set.");

  const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token });
  if (ip) body.set("remoteip", ip);
  let result: Result;
  try {
    const res = await fetch(siteverify, { method: "POST", body, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`siteverify answered ${res.status}`);
    result = (await res.json()) as Result;
  } catch (err) {
    console.error(err);
    return false;
  }
  if (result.success !== true) return false;

  const host = new URL(readConfig(env).publicOrigin).hostname;
  if (result.metadata?.result_with_testing_key === true) return host === "localhost";
  return result.action === action && result.hostname === host;
}
