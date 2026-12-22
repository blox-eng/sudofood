import { env, exports } from "cloudflare:workers";
import { decodeJwt } from "jose";
import { afterAll, afterEach, describe, expect, inject, it, vi } from "vitest";
import { resetAnonymousReads } from "../src/limits.ts";
import { jpeg } from "./fixtures/images.ts";
import { connect } from "./mcp-client.ts";

// Each test sets a limit to 0 through the setup server and restores it, so this file runs alone,
// after every other Workers test (vitest.config.ts).
const fixture = inject("auth");
const cookQ = decodeJwt(fixture.cookQ).sub!;
const breather = "sudo.food is taking a breather. Try again tomorrow.";
const storageFull = "sudo.food has no room for more photos right now. Try again in a few days.";

async function call(method: string, path: string, body?: unknown) {
  const res = await exports.default.fetch(new URL(path, "http://localhost"), {
    method,
    headers: { authorization: `Bearer ${fixture.cookQ}`, ...(body !== undefined && { "content-type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return { status: res.status, type: res.headers.get("content-type"), body: (await res.json()) as any };
}

const setLimit = async (key: string, value: string) => {
  const res = await fetch(`${fixture.setupUrl}/settings/${key}/${value}`, { method: "POST" });
  expect(res.status, key).toBe(200);
  return res.text();
};

const restore: [string, string][] = [];
// A cap of 0 stays 0 at every level, so its answer names no level to reach.
async function lower(key: string, value = "0") {
  restore.push([key, await setLimit(key, value)]);
}

afterEach(async () => {
  vi.restoreAllMocks();
  resetAnonymousReads();
  for (const [key, value] of restore.splice(0).reverse()) await setLimit(key, value);
});

afterAll(async () => {
  for (const table of ["cooks", "attachments"]) {
    await fetch(`${env.SUPABASE_URL}/rest/v1/${table}?user_id=eq.${cookQ}`, { method: "DELETE", headers: { apikey: env.SUPABASE_SECRET_KEY } });
  }
});

async function doneCook() {
  const id = crypto.randomUUID();
  expect((await call("PUT", `http://api.localhost:8787/cooks/${id}`, { recipe_id: "carbonara", servings: 2 })).status).toBe(201);
  expect((await call("PATCH", `http://api.localhost:8787/cooks/${id}`, { status: "done", rating: 4 })).status).toBe(200);
  return id;
}

async function startedCook() {
  const id = crypto.randomUUID();
  expect((await call("PUT", `http://api.localhost:8787/cooks/${id}`, { recipe_id: "carbonara", servings: 2 })).status).toBe(201);
  return id;
}

// A photo as data, as an assistant sends a small one to add_photo.
const photo = { data: btoa(String.fromCharCode(...jpeg)), content_type: "image/jpeg" };

function expectDailyLimit(res: { status: number; type: string | null; body: any }) {
  expect(res.status).toBe(503);
  expect(res.type).toContain("application/problem+json");
  expect(res.body).toMatchObject({ type: "https://sudo.food/problems/daily-limit", detail: breather });
}

describe("the daily pools for everyone", () => {
  it("refuse a cook past the day's pool of cooks", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await lower("limit_cooks_per_day");
    expectDailyLimit(await call("PUT", `http://api.localhost:8787/cooks/${crypto.randomUUID()}`, { recipe_id: "carbonara", servings: 2 }));
  });

  it("refuse an observation past the day's pool of observations", async () => {
    const id = crypto.randomUUID();
    expect((await call("PUT", `http://api.localhost:8787/cooks/${id}`, { recipe_id: "carbonara", servings: 2 })).status).toBe(201);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await lower("limit_observations_per_day");
    expectDailyLimit(await call("PUT", `http://api.localhost:8787/cooks/${id}/observations/obs-1`, { step: 1, answer: "yes" }));
  });

  it("refuse a file past the day's pool of files", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await lower("limit_attachments_per_day");
    expectDailyLimit(await call("POST", "http://api.localhost:8787/attachments", { content_type: "image/jpeg", bytes: 2000 }));
  });

  it("refuse a draft past the day's pool of drafts", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await lower("limit_drafts_per_day");
    expectDailyLimit(await call("POST", "http://api.localhost:8787/techniques", { name: `Pool ${crypto.randomUUID()}`, principle: "x", heats: true, failure_modes: [] }));
  });

  it("refuse a signed-in report past the day's pool of signed-in reports", async () => {
    const id = await doneCook();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await lower("limit_signed_in_reports_per_day");
    expectDailyLimit(await call("POST", `http://api.localhost:8787/cooks/${id}/reports`, { reason: "spam" }));
  });

  it("show MCP's daily-limit words, not the down words", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await lower("limit_cooks_per_day");
    const { client } = await connect(fixture.cookQ);
    const result: any = await client.callTool({ name: "start_cook", arguments: { id: crypto.randomUUID(), recipe_id: "carbonara", servings: 2 } });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({ code: "DAILY_LIMIT", message: breather, retryable: false });
  });
});

describe("an account's files for the day", () => {
  it("refuse a file past the account's daily cap", async () => {
    await lower("limit_attachment_per_day");
    const res = await call("POST", "http://api.localhost:8787/attachments", { content_type: "image/jpeg", bytes: 2000 });
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ type: "https://sudo.food/problems/rate-limited", detail: "You've reached today's limit for your account. Try again tomorrow." });
  });

  it("answer an MCP tool with RATE_LIMITED that a retry does not help", async () => {
    const cook = await startedCook();
    await lower("limit_attachment_per_day");
    const { client } = await connect(fixture.cookQ);
    const result: any = await client.callTool({ name: "add_photo", arguments: { cook_id: cook, photos: [photo], place: ["cook"] } });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({
      code: "RATE_LIMITED",
      message: "You've reached today's limit for your account. Try again tomorrow.",
      retryable: false,
    });
  });
});

describe("an account's activity rows for the day", () => {
  // The account's rows since midnight UTC, as the owner's view holds them.
  async function rowsToday(): Promise<number> {
    const midnight = new Date(new Date().setUTCHours(0, 0, 0, 0)).toISOString();
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/admin_activity?select=id&user_id=eq.${cookQ}&at=gte.${encodeURIComponent(midnight)}`, {
      headers: { apikey: env.SUPABASE_SECRET_KEY },
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as unknown[]).length;
  }

  it("stop at the account's daily cap, and the calls past it still answer", async () => {
    const before = await rowsToday();
    await lower("limit_mcp_activity_per_day", String(before + 2));
    const { client } = await connect(fixture.cookQ);
    for (let i = 0; i < 5; i++) expect(((await client.callTool({ name: "get_me", arguments: {} })) as { isError?: boolean }).isError, `call ${i + 1}`).toBeFalsy();
    await client.close();

    await vi.waitFor(async () => expect(await rowsToday()).toBe(before + 2));
    // The rows are written after each answer: a late one would land by now.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await rowsToday()).toBe(before + 2);
  });
});

describe("the storage ceiling", () => {
  it("refuses to prepare an upload once the stored files are over it", async () => {
    const prepared = await call("POST", "http://api.localhost:8787/attachments", { content_type: "image/jpeg", bytes: jpeg.length });
    expect(prepared.status).toBe(201);
    expect((await fetch(prepared.body.upload_url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: jpeg })).status).toBe(200);
    expect((await call("PATCH", `http://api.localhost:8787/attachments/${prepared.body.id}`, { status: "uploaded" })).status).toBe(200);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await lower("limit_storage_bytes", String(jpeg.length - 1));
    const res = await call("POST", "http://api.localhost:8787/attachments", { content_type: "image/jpeg", bytes: 2000 });
    expect(res.status).toBe(507);
    expect(res.type).toContain("application/problem+json");
    expect(res.body).toMatchObject({ type: "https://sudo.food/problems/storage-full", detail: storageFull });
    expect(logged.mock.calls.flat().join(" ")).toContain("storage");

    const { client } = await connect(fixture.cookQ);
    const result: any = await client.callTool({ name: "add_photo", arguments: { cook_id: await startedCook(), photos: [photo], place: ["cook"] } });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({ code: "STORAGE_FULL", message: storageFull, retryable: false });
  });

  it("counts an upload on its way as 5 MiB, whatever size it declared", async () => {
    const fiveMiB = 5 * 1024 * 1024;
    const rows = (await (await fetch(`${env.SUPABASE_URL}/rest/v1/attachments?select=status,bytes`, { headers: { apikey: env.SUPABASE_SECRET_KEY } })).json()) as {
      status: string;
      bytes: number | null;
    }[];
    const held = rows.reduce((sum, row) => sum + (row.status === "uploaded" ? row.bytes! : fiveMiB), 0);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await lower("limit_storage_bytes", String(held + fiveMiB - 1));
    expect((await call("POST", "http://api.localhost:8787/attachments", { content_type: "image/jpeg", bytes: 1 })).status).toBe(201);
    expect(await call("POST", "http://api.localhost:8787/attachments", { content_type: "image/jpeg", bytes: 1 })).toMatchObject({
      status: 507,
      body: { type: "https://sudo.food/problems/storage-full", detail: storageFull },
    });
  });
});

describe("the day's downloads from Storage", () => {
  const resting = "Photos are resting until tomorrow; everything else works.";
  const download = (id: string, token?: string) =>
    exports.default.fetch(`http://api.localhost:8787/attachments/${id}/content`, token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } });
  const evict = async (id: string) => expect(await caches.default.delete(`http://api.localhost:8787/attachments/${id}/content`)).toBe(true);

  // A file of cook Q's on a done public cook, so anyone may read it.
  async function publicFile(): Promise<string> {
    const prepared = await call("POST", "http://api.localhost:8787/attachments", { content_type: "image/jpeg", bytes: jpeg.length });
    expect(prepared.status).toBe(201);
    expect((await fetch(prepared.body.upload_url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: jpeg })).status).toBe(200);
    const { id } = prepared.body as { id: string };
    expect((await call("PATCH", `http://api.localhost:8787/attachments/${id}`, { status: "uploaded" })).status).toBe(200);
    const cook = crypto.randomUUID();
    expect((await call("PUT", `http://api.localhost:8787/cooks/${cook}`, { recipe_id: "carbonara", servings: 2 })).status).toBe(201);
    expect((await call("PATCH", `http://api.localhost:8787/cooks/${cook}`, { attachment_ids: [id], status: "done" })).status).toBe(200);
    return id;
  }

  async function downloadedToday(user = ""): Promise<number> {
    const ledger = await fetch(`${fixture.setupUrl}/ledger/download${user && `/${user}`}`);
    expect(ledger.status).toBe(200);
    return Number(await ledger.text());
  }

  function storageReads() {
    const fetched = vi.spyOn(globalThis, "fetch");
    return () => fetched.mock.calls.filter(([input]) => (input instanceof Request ? input.url : String(input)).includes("/storage/v1/s3/attachments/files/")).length;
  }

  it("downloads stop at the day's byte budget", async () => {
    const id = await publicFile();
    await lower("limit_download_bytes_per_day", String((await downloadedToday()) + jpeg.length));
    const reads = storageReads();

    const first = await download(id);
    expect(first.status).toBe(200);
    expect(new Uint8Array(await first.arrayBuffer()).length).toBe(jpeg.length);
    expect((await download(id)).headers.get("x-cache")).toBe("hit");

    await evict(id);
    const refused = await download(id);
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ type: "https://sudo.food/problems/daily-limit", detail: resting });
    expect(reads()).toBe(1);
  });

  it("a signed-in account stops at its own share of the budget, and the others still download", async () => {
    const id = await publicFile();
    await lower("limit_account_download_bytes_per_day", String((await downloadedToday(cookQ)) + jpeg.length));
    const reads = storageReads();

    expect((await download(id, fixture.cookQ)).status).toBe(200);
    expect(await downloadedToday(cookQ)).toBeGreaterThanOrEqual(jpeg.length);
    await evict(id);
    const refused = await download(id, fixture.cookQ);
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ type: "https://sudo.food/problems/daily-limit", detail: resting });
    expect(reads()).toBe(1);

    const anyone = await download(id);
    expect(anyone.status).toBe(200);
    expect(reads()).toBe(2);
  });
});

describe("the photo link page", () => {
  const origin = "http://localhost:8787";
  // Cloudflare's documented dummy token, which the always-pass test secret takes.
  const dummyToken = "XXXX.DUMMY.TOKEN.XXXX";

  async function sendPhoto(): Promise<Response> {
    const id = crypto.randomUUID();
    expect((await call("PUT", `http://api.localhost:8787/cooks/${id}`, { recipe_id: "carbonara", servings: 2 })).status).toBe(201);
    const { url } = (await call("GET", `http://api.localhost:8787/cooks/${id}/photo-link`)).body as { url: string };
    const form = new FormData();
    form.set("photo", new File([jpeg], "plate.jpg", { type: "image/jpeg" }));
    form.set("cf-turnstile-response", dummyToken);
    return exports.default.fetch(new Request(`${origin}${new URL(url).pathname}`, { method: "POST", headers: { origin }, body: form }));
  }

  it.each([
    ["limit_attachments_per_day", 503, breather],
    ["limit_storage_bytes", 507, storageFull],
    ["limit_attachment_per_day", 429, "You&#39;ve reached today&#39;s limit for your account. Try again tomorrow."],
  ] as const)("shows the form again with the reason when %s is spent, keeping the status", async (key, status, reason) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await lower(key);
    const res = await sendPhoto();
    const page = await res.text();
    expect(res.status).toBe(status);
    expect(page).toContain(reason);
    expect(page).toContain('<form method="post" enctype="multipart/form-data">');
  });
});

describe("the daily pool for anonymous reads", () => {
  it("closes at the database's answer, and signed-in reads go on", async () => {
    await lower("limit_anonymous_reads_daily");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const read = (address: string, headers: Record<string, string> = {}) =>
      exports.default.fetch(new Request("http://api.localhost:8787/recipes/carbonara", { headers: { ...headers, "cf-connecting-ip": address } }));
    for (let i = 0; i < 50; i++) await (await read(`203.0.113.${i + 1}`)).body?.cancel();

    await vi.waitFor(async () => {
      const res = await read("203.0.113.100");
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ type: "https://sudo.food/problems/daily-limit", detail: breather });
    });
    const cook = await read("203.0.113.101", { authorization: `Bearer ${fixture.cookQ}` });
    expect(cook.status).toBe(200);
    await cook.body?.cancel();
  });
});
