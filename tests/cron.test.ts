import { env } from "cloudflare:workers";
import { createScheduledController } from "cloudflare:test";
import { decodeJwt } from "jose";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import worker from "../src/index.ts";
import { signedUrl } from "../src/storage.ts";

const fixture = inject("auth");

const rest = (path: string, init: RequestInit = {}) =>
  fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    ...init,
    headers: { apikey: fixture.secretKey, "content-type": "application/json", prefer: "return=representation", ...init.headers },
  });

const hex = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const run = (overrides: Partial<Env> = {}) =>
  worker.scheduled(createScheduledController({ cron: "17 * * * *" }), { ...env, ...overrides });

const urlOf = (input: RequestInfo | URL) => (input instanceof Request ? input.url : String(input));

async function store(key: string) {
  const { url } = await signedUrl(env, "PUT", key, 60);
  expect((await fetch(url, { method: "PUT", body: "x" })).status).toBe(200);
}

async function stored(key: string) {
  const { url } = await signedUrl(env, "GET", key, 60);
  const got = await fetch(url);
  await got.body?.cancel();
  return got.status === 200;
}

async function remove(key: string) {
  const { url } = await signedUrl(env, "DELETE", key, 60);
  await (await fetch(url, { method: "DELETE" })).body?.cancel();
}

async function age(key: string, minutes: number) {
  expect((await fetch(`${fixture.setupUrl}/objects/${key}/age/${minutes}`, { method: "POST" })).status).toBe(204);
}

afterEach(() => vi.restoreAllMocks());

describe("the hourly cron", () => {
  it("keeps the database awake with a query, and logs and throws when the query fails", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    await run();
    expect(spy.mock.calls.some(([input]) => urlOf(input).endsWith("/rest/v1/rpc/upkeep"))).toBe(true);
    vi.restoreAllMocks();

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(run({ SUPABASE_URL: "http://127.0.0.1:9" })).rejects.toThrow();
    expect(error).toHaveBeenCalled();
  });

  it("deletes wrong-code rows older than the code's hour and keeps newer ones", async () => {
    // Shaped like the HMAC the Worker stores, as tests/signin.test.ts expects of every row.
    const key = hex(32);
    const old = new Date(Date.now() - 61 * 60_000).toISOString();
    const recent = new Date(Date.now() - 59 * 60_000).toISOString();
    const res = await rest("/signin_failures", { method: "POST", body: JSON.stringify([{ email_hmac: key, at: old }, { email_hmac: key, at: recent }]) });
    expect(res.status).toBe(201);
    await run();
    const rows = (await (await rest(`/signin_failures?email_hmac=eq.${key}&select=at`)).json()) as { at: string }[];
    expect(rows).toHaveLength(1);
    expect(Date.parse(rows[0]!.at)).toBe(Date.parse(recent));
    await (await rest(`/signin_failures?email_hmac=eq.${key}`, { method: "DELETE" })).body?.cancel();
  });

  it("removes attachments not uploaded after an hour, and stored files that no attachment names", async () => {
    const userId = decodeJwt(fixture.cookI).sub!;
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const res = await rest("/attachments?select=id", {
      method: "POST",
      body: JSON.stringify([
        { user_id: userId, content_type: "image/jpeg", created_at: at(61), status: "pending" },
        { user_id: userId, content_type: "image/jpeg", created_at: at(59), status: "pending" },
        // A confirm that died after its claim.
        { user_id: userId, content_type: "image/jpeg", created_at: at(61), status: "confirming" },
      ]),
    });
    expect(res.status).toBe(201);
    const [old, recent, stuck] = ((await res.json()) as { id: string }[]).map((row) => row.id);
    const orphan = `files/${crypto.randomUUID()}`;
    await store(orphan);
    await store(`files/${recent}`);

    await run();

    const left = (await (await rest(`/attachments?select=id&id=in.(${old},${recent},${stuck})`)).json()) as { id: string }[];
    expect(left.map((row) => row.id)).toEqual([recent]);
    expect(await stored(orphan)).toBe(false);
    expect(await stored(`files/${recent}`)).toBe(true);
    await (await rest(`/attachments?id=eq.${recent}`, { method: "DELETE" })).body?.cancel();
  });

  it("deletes every upload older than an hour, confirmed or not, and keeps a newer one", async () => {
    const [old, recent] = [`uploads/${crypto.randomUUID()}`, `uploads/${crypto.randomUUID()}`];
    await store(old);
    await store(recent);
    await age(old, 61);
    await age(recent, 59);

    await run();

    expect(await stored(old)).toBe(false);
    expect(await stored(recent)).toBe(true);
    await remove(recent);
  });

  it("deletes at most 40 stored files a run", async () => {
    const orphans = Array.from({ length: 41 }, () => `files/${crypto.randomUUID()}`);
    await Promise.all(orphans.map(store));
    const spy = vi.spyOn(globalThis, "fetch");

    await run();

    const deletes = spy.mock.calls.filter(([input, init]) => urlOf(input).includes("/storage/v1/s3/") && init?.method === "DELETE");
    expect(deletes).toHaveLength(40);
    vi.restoreAllMocks();
    const left = (await Promise.all(orphans.map(stored))).filter(Boolean);
    expect(left.length).toBeGreaterThan(0);
    await Promise.all(orphans.map(remove));
  });
});
