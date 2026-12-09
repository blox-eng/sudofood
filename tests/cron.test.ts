import { env } from "cloudflare:workers";
import { createScheduledController } from "cloudflare:test";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import worker from "../src/index.ts";

const fixture = inject("auth");

const rest = (path: string, init: RequestInit = {}) =>
  fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    ...init,
    headers: { apikey: fixture.secretKey, "content-type": "application/json", prefer: "return=representation", ...init.headers },
  });

const hex = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const run = (overrides: Partial<Env> = {}) =>
  worker.scheduled(createScheduledController({ cron: "17 4 * * *" }), { ...env, ...overrides });

const urlOf = (input: RequestInfo | URL) => (input instanceof Request ? input.url : String(input));

afterEach(() => vi.restoreAllMocks());

describe("the daily cron", () => {
  it("keeps the database awake with a query, and logs and throws when the query fails", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    await run();
    expect(spy.mock.calls.some(([input]) => urlOf(input).endsWith("/rest/v1/rpc/upkeep"))).toBe(true);
    vi.restoreAllMocks();

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(run({ SUPABASE_URL: "http://127.0.0.1:9" })).rejects.toThrow();
    expect(error).toHaveBeenCalled();
  });

  it("deletes wrong-code rows older than 15 minutes and keeps newer ones", async () => {
    // Shaped like the HMAC the Worker stores, as tests/signin.test.ts expects of every row.
    const key = hex(32);
    const old = new Date(Date.now() - 16 * 60_000).toISOString();
    const recent = new Date(Date.now() - 14 * 60_000).toISOString();
    const res = await rest("/signin_failures", { method: "POST", body: JSON.stringify([{ email_hmac: key, at: old }, { email_hmac: key, at: recent }]) });
    expect(res.status).toBe(201);
    await run();
    const rows = (await (await rest(`/signin_failures?email_hmac=eq.${key}&select=at`)).json()) as { at: string }[];
    expect(rows).toHaveLength(1);
    expect(Date.parse(rows[0]!.at)).toBe(Date.parse(recent));
    await (await rest(`/signin_failures?email_hmac=eq.${key}`, { method: "DELETE" })).body?.cancel();
  });
});
