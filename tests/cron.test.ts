import { env } from "cloudflare:workers";
import { createScheduledController } from "cloudflare:test";
import { afterAll, afterEach, describe, expect, inject, it, vi } from "vitest";
import worker from "../src/index.ts";

const fixture = inject("auth");
const origin = "http://localhost:8787";

const rest = (path: string, init: RequestInit = {}) =>
  fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    ...init,
    headers: { apikey: fixture.secretKey, "content-type": "application/json", prefer: "return=representation", ...init.headers },
  });
const storage = (key: string, init: RequestInit = {}) =>
  fetch(`${env.SUPABASE_URL}/storage/v1/object/photos/${key}`, { ...init, headers: { apikey: fixture.secretKey, ...init.headers } });

const hex = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const run = (overrides: Partial<Env> = {}) =>
  worker.scheduled(createScheduledController({ cron: "17 4 * * *" }), { ...env, ...overrides });

const created: string[] = [];
const storedKeys: string[] = [];
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  for (const id of created) await (await rest(`/cook_logs?id=eq.${id}`, { method: "DELETE" })).body?.cancel();
  for (const key of storedKeys) await (await storage(key, { method: "DELETE" })).body?.cancel();
});

async function storedPhoto(daysOld: number): Promise<string> {
  const key = `${hex(16)}.jpg`;
  storedKeys.push(key);
  const res = await storage(key, { method: "POST", headers: { "content-type": "image/jpeg" }, body: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) });
  expect(res.ok).toBe(true);
  await res.body?.cancel();
  if (daysOld > 0) expect((await fetch(fixture.photoAgeUrl, { method: "POST", body: JSON.stringify({ key, days: daysOld }) })).status).toBe(204);
  return key;
}

async function exists(key: string): Promise<boolean> {
  const res = await storage(key);
  await res.body?.cancel();
  return res.ok;
}

async function newLog(): Promise<string> {
  const res = await worker.fetch(
    new Request(`${origin}/v1/logs`, {
      method: "POST",
      headers: { authorization: `Bearer ${fixture.sweepCook}`, "content-type": "application/json" },
      body: JSON.stringify({ recipe_id: "carbonara", rating: 4 }),
    }),
    env,
  );
  expect(res.status).toBe(201);
  const { id } = (await res.json()) as { id: string };
  created.push(id);
  return id;
}

const attach = (id: string, key: string, more: Record<string, unknown> = {}) =>
  rest(`/cook_logs?id=eq.${id}&photo_key=is.null`, { method: "PATCH", body: JSON.stringify({ photo_key: key, ...more }) });

async function photoOf(id: string): Promise<string | null | undefined> {
  const rows = (await (await rest(`/cook_logs?id=eq.${id}&select=photo_key`)).json()) as { photo_key: string | null }[];
  return rows[0]?.photo_key;
}

const urlOf = (input: RequestInfo | URL) => (input instanceof Request ? input.url : String(input));

describe("the daily cron", () => {
  it("never deletes a photo that a log takes while the sweep runs", async () => {
    const id = await newLog();
    const key = await storedPhoto(3);
    const real = globalThis.fetch;
    let attachAnswer: number | undefined;
    // The log takes the photo after the sweep has picked its orphans and before storage removes them.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (urlOf(input).includes("/storage/v1/") && init?.method === "DELETE" && attachAnswer === undefined) {
        const res = await attach(id, key);
        attachAnswer = res.status;
        await res.body?.cancel();
      }
      return real(input, init);
    });
    await run();
    vi.restoreAllMocks();

    expect(attachAnswer).toBeDefined();
    const attached = await photoOf(id);
    // Whichever side wins, a log never points at a photo that is gone.
    if (attached === key) expect(await exists(key)).toBe(true);
    else expect(attached).toBeNull();
  });

  it("keeps the database awake with a query, and logs and throws when the query fails", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    await run();
    expect(spy.mock.calls.some(([input]) => urlOf(input).endsWith("/rest/v1/rpc/upkeep"))).toBe(true);
    vi.restoreAllMocks();

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(run({ SUPABASE_URL: "http://127.0.0.1:9" })).rejects.toThrow();
    expect(error).toHaveBeenCalled();
  });

  it("logs and throws when storage does not remove the orphans", async () => {
    await storedPhoto(3);
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
      urlOf(input).includes("/storage/v1/") && init?.method === "DELETE" ? new Response("down", { status: 500 }) : real(input, init),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(run()).rejects.toThrow();
    expect(error).toHaveBeenCalled();
  });

  it("warns when storage removes fewer photos than the sweep named", async () => {
    await storedPhoto(3);
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
      urlOf(input).includes("/storage/v1/") && init?.method === "DELETE" ? Response.json([]) : real(input, init),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await run();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^cron: storage removed 0 of [1-9]\d* photos$/));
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

  it("deletes stored photos that no log points at once they are a day old", async () => {
    const orphan = await storedPhoto(3);
    const fresh = await storedPhoto(0);
    const live = await storedPhoto(3);
    const hidden = await storedPhoto(3);
    const deleted = await storedPhoto(3);
    for (const [key, more] of [
      [live, {}],
      [hidden, { hidden: true }],
      [deleted, { deleted_at: new Date().toISOString() }],
    ] as const) {
      const id = await newLog();
      // Attach while new, as the upload page does, then let the photo age.
      expect((await fetch(fixture.photoAgeUrl, { method: "POST", body: JSON.stringify({ key, days: 0 }) })).status).toBe(204);
      const res = await attach(id, key, more);
      expect(res.ok).toBe(true);
      await res.body?.cancel();
      expect((await fetch(fixture.photoAgeUrl, { method: "POST", body: JSON.stringify({ key, days: 3 }) })).status).toBe(204);
    }

    const warn = vi.spyOn(console, "warn");
    await run();
    expect(warn).not.toHaveBeenCalled();
    expect(await exists(orphan)).toBe(false);
    expect(await exists(fresh)).toBe(true);
    for (const key of [live, hidden, deleted]) expect(await exists(key)).toBe(true);
  });

  it("refuses to attach a photo old enough for the sweep", async () => {
    const id = await newLog();
    const key = await storedPhoto(3);
    const res = await attach(id, key);
    await res.body?.cancel();
    expect(res.ok).toBe(false);
    expect(await photoOf(id)).toBeNull();
  });

  it("deletes at most PHOTOS_SWEPT_PER_RUN photos in one run", async () => {
    await storedPhoto(3);
    await storedPhoto(3);
    const spy = vi.spyOn(globalThis, "fetch");
    await run({ PHOTOS_SWEPT_PER_RUN: "1" });
    const upkeep = spy.mock.calls.find(([input]) => urlOf(input).endsWith("/rest/v1/rpc/upkeep"));
    expect(JSON.parse(String(upkeep![1]!.body))).toEqual({ max_photos: 1 });
    const removals = spy.mock.calls.filter(([input, init]) => urlOf(input).includes("/storage/v1/") && init?.method === "DELETE");
    expect(removals).toHaveLength(1);
    expect((JSON.parse(String(removals[0]![1]!.body)) as { prefixes: string[] }).prefixes).toHaveLength(1);
  });
});
