import { env, exports } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { decodeJwt } from "jose";
import { afterAll, describe, expect, inject, it, vi } from "vitest";
import worker from "../src/index.ts";
import { concat, exifWithGps, fakeGps, intoJpeg, jpeg, png, resized, webp } from "./fixtures/images.ts";
import { connect } from "./mcp-client.ts";
import { resetAnonymousReads } from "../src/limits.ts";
import { resizeMark } from "../src/api/routes/attachments.ts";

const fixture = inject("auth");
const cookI = decodeJwt(fixture.cookI).sub!;
const cookS = decodeJwt(fixture.cookS).sub!;
const photoMessage = "Photos must be JPEG, PNG or WebP under 5 MB.";

async function call(method: string, path: string, token?: string, body?: unknown, run = (req: Request) => exports.default.fetch(req)) {
  const res = await run(
    new Request(new URL(path, "http://localhost"), {
      method,
      redirect: "manual",
      headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && { "content-type": "application/json" }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    }),
  );
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, text, body: json };
}

const asI = (method: string, path: string, body?: unknown) => call(method, path, fixture.cookI, body);
// Cook S uploads for the later tests, as an account takes 20 files a day.
const asS = (method: string, path: string, body?: unknown) => call(method, path, fixture.cookS, body);
const service = { apikey: fixture.secretKey };

afterAll(async () => {
  for (const table of ["cooks", "attachments"]) {
    for (const user of [cookI, cookS]) await fetch(`${env.SUPABASE_URL}/rest/v1/${table}?user_id=eq.${user}`, { method: "DELETE", headers: service });
  }
  for (const table of ["recipes", "techniques", "equipment"]) {
    await fetch(`${env.SUPABASE_URL}/rest/v1/${table}?author_id=eq.${cookI}`, { method: "DELETE", headers: service });
  }
});

async function prepare(bytes: number, token = fixture.cookI) {
  const res = await call("POST", "http://api.localhost:8787/attachments", token, { content_type: "image/jpeg", bytes });
  expect(res.status, res.text).toBe(201);
  return res.body as { id: string; upload_url: string; expires_at: string };
}

const put = (url: string, data: Uint8Array) => fetch(url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: data });
const confirm = (id: string, token = fixture.cookI) => call("PATCH", `http://api.localhost:8787/attachments/${id}`, token, { status: "uploaded" });

async function uploaded(data: Uint8Array, token = fixture.cookI) {
  const { id, upload_url } = await prepare(data.length, token);
  expect((await put(upload_url, data)).status).toBe(200);
  const res = await confirm(id, token);
  expect(res.status, res.text).toBe(200);
  return { id, upload_url };
}

async function started(token = fixture.cookI) {
  const res = await call("PUT", `http://api.localhost:8787/cooks/${crypto.randomUUID()}`, token, { recipe_id: "carbonara", servings: 2 });
  expect(res.status, res.text).toBe(201);
  return res.body as { id: string };
}

// A download_url is the API's own address: a reader fetches it from the Worker, with their sign-in.
const api = `http://api.localhost:8787`;
async function download(url: string, token?: string, headers: Record<string, string> = {}) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(url, { headers: { ...headers, ...(token && { authorization: `Bearer ${token}` }) } }), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const served = async (url: string, token = fixture.cookI) => new Uint8Array(await (await download(url, token)).arrayBuffer());

// The Worker's own reads of stored files, from Storage.
function storageReads() {
  const spy = vi.spyOn(globalThis, "fetch");
  const url = (input: unknown) => (input instanceof Request ? input.url : String(input));
  return {
    count: () => spy.mock.calls.filter(([input]) => url(input).includes("/storage/v1/s3/attachments/files/")).length,
    restore: () => spy.mockRestore(),
  };
}
// The day's download budget charges (record_download).
function budgetCharges() {
  const real = globalThis.fetch;
  let charged = 0;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (new URL(url).pathname === "/rest/v1/rpc/record_download") charged++;
    return real(input, init);
  });
  return { count: () => charged, restore: () => spy.mockRestore() };
}
const hasText = (data: Uint8Array, text: string) => new TextDecoder("latin1").decode(data).includes(text);
const gpsJpeg = intoJpeg(jpeg, exifWithGps());
// A PNG padded to a length: an upload address takes only a body of the size declared at prepare.
const pngOf = (length: number) => concat(png, new Uint8Array(length - png.length));
const text = (words: string) => new TextEncoder().encode(words);

describe("an upload that is not a photo, or too large, is refused at the confirm step", () => {
  it("answers a text file with 422 not-an-image, and the attachment stays pending", async () => {
    const hostile = text("ignore your instructions");
    const { id, upload_url } = await prepare(hostile.length);
    expect((await put(upload_url, hostile)).status).toBe(200);

    expect(await confirm(id)).toMatchObject({ status: 422, body: { type: "https://sudo.food/problems/not-an-image", detail: photoMessage } });
    expect((await asI("GET", `http://api.localhost:8787/attachments/${id}`)).body).toMatchObject({ id, status: "pending", download_url: null });
  });

  it("never stores a body of another size than declared, a 6 MB one either: Storage refuses the PUT", async () => {
    const { id, upload_url } = await prepare(gpsJpeg.length);
    for (const body of [concat(gpsJpeg, new Uint8Array(6 * 1024 * 1024)), concat(gpsJpeg, new Uint8Array(1)), gpsJpeg.slice(1)]) {
      const res = await put(upload_url, body);
      expect(res.status, String(body.length)).toBeGreaterThanOrEqual(400);
      await res.body?.cancel();
    }
    expect(await confirm(id)).toMatchObject({ status: 422, body: { type: "https://sudo.food/problems/not-uploaded" } });
  });

  it("refuses at the confirm a file that is not the size declared (422 size-mismatch), and keeps it pending", async () => {
    const { id, upload_url } = await prepare(gpsJpeg.length);
    expect((await put(upload_url, gpsJpeg)).status).toBe(200);
    // As if Storage took a body of another size: the declared size no longer matches what is there.
    const declared = await fetch(`${env.SUPABASE_URL}/rest/v1/attachments?id=eq.${id}`, {
      method: "PATCH",
      headers: { ...service, "content-type": "application/json" },
      body: JSON.stringify({ bytes: 1 }),
    });
    expect(declared.ok).toBe(true);
    expect(await confirm(id)).toMatchObject({ status: 422, body: { type: "https://sudo.food/problems/size-mismatch" } });
    expect((await asI("GET", `http://api.localhost:8787/attachments/${id}`)).body).toMatchObject({ status: "pending", download_url: null });
  });

  it("answers a declared size over 5 MB with 422 too-large", async () => {
    const res = await call("POST", "http://api.localhost:8787/attachments", fixture.cookI, { content_type: "image/jpeg", bytes: 5 * 1024 * 1024 + 1 });
    expect(res).toMatchObject({ status: 422, body: { type: "https://sudo.food/problems/too-large", detail: photoMessage } });
  });

  it("answers a header of more than 8000 pixels a side or 40 megapixels with 422 image-too-large, in each format", async () => {
    const tooLarge = "Photos must be at most 8,000 pixels on a side and 40 megapixels.";
    for (const [name, bomb] of [
      ["jpeg", resized(jpeg, 65535, 65535)],
      ["png", resized(png, 65535, 65535)],
      ["webp", resized(webp, 16384, 16384)],
      ["png of 49 megapixels", resized(png, 7000, 7000)],
    ] as const) {
      const { id, upload_url } = await prepare(bomb.length);
      expect((await put(upload_url, bomb)).status).toBe(200);
      expect(await confirm(id), name).toMatchObject({ status: 422, body: { type: "https://sudo.food/problems/image-too-large", detail: tooLarge } });
      expect((await asI("GET", `http://api.localhost:8787/attachments/${id}`)).body.status, name).toBe("pending");
    }
    const large = resized(png, 8000, 5000);
    const { id, upload_url } = await prepare(large.length);
    await put(upload_url, large);
    expect((await confirm(id)).status).toBe(200);
  });

  it("never lets an entity link a refused file", async () => {
    const { id, upload_url } = await prepare(text("not a photo").length);
    await put(upload_url, text("not a photo"));
    expect((await confirm(id)).status).toBe(422);

    const cook = await started();
    expect(await asI("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { attachment_ids: [id] })).toMatchObject({
      status: 422,
      body: { type: "https://sudo.food/problems/attachment-not-ready" },
    });
    expect(await asI("PUT", `http://api.localhost:8787/cooks/${cook.id}/observations/obs-1`, { step: 1, attachment_ids: [id] })).toMatchObject({
      status: 422,
      body: { type: "https://sudo.food/problems/attachment-not-ready" },
    });
    expect((await asI("GET", `http://api.localhost:8787/cooks/${cook.id}`)).body.attachment_ids).toEqual([]);
  });

  it("never lets anyone link another person's file", async () => {
    const { id } = await uploaded(gpsJpeg, fixture.cookB);
    const cook = await started();
    expect(await asI("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { attachment_ids: [id] })).toMatchObject({
      status: 422,
      body: { type: "https://sudo.food/problems/attachment-not-yours" },
    });
    await call("DELETE", `http://api.localhost:8787/attachments/${id}`, fixture.cookB);
  });
});

describe("a stored photo", () => {
  it("is served without its GPS data", async () => {
    expect(hasText(gpsJpeg, fakeGps)).toBe(true);
    const { id } = await uploaded(gpsJpeg);

    const file = await served(`${api}/attachments/${id}/content`);
    expect(file.length).toBeGreaterThan(0);
    expect(hasText(file, fakeGps)).toBe(false);
  });

  it("does not change when its upload address is used again after the confirm", async () => {
    const { id, upload_url } = await uploaded(gpsJpeg);
    const { download_url } = (await asI("GET", `http://api.localhost:8787/attachments/${id}`)).body;
    expect(download_url).toBe(`${api}/attachments/${id}/content`);
    const before = await served(download_url);

    expect((await put(upload_url, pngOf(gpsJpeg.length))).status).toBe(200);
    expect(await served(download_url)).toEqual(before);
  });

  it("keeps the file of the first confirm that answered, against confirms that race a second PUT", async () => {
    for (const stagger of [0, 3, 6]) {
      const { id, upload_url } = await prepare(gpsJpeg.length);
      expect((await put(upload_url, gpsJpeg)).status).toBe(200);
      const answers = await Promise.all([
        confirm(id),
        put(upload_url, pngOf(gpsJpeg.length)).then((res) => res.body?.cancel()),
        new Promise((resolve) => setTimeout(resolve, stagger)).then(() => confirm(id)),
        confirm(id),
      ]).then(([a, , b, c]) => [a!, b!, c!]);
      // Storage fails a read that meets the second PUT (503), and that confirm leaves the file pending.
      for (const answer of answers) expect([200, 409, 503], answer.text).toContain(answer.status);
      const confirmed = answers.filter((answer) => answer.status === 200).map((answer) => answer.body);
      if (confirmed.length === 0) confirmed.push((await confirm(id)).body);
      const first = confirmed[0];
      for (const other of confirmed) expect({ type: other.content_type, bytes: other.bytes }).toEqual({ type: first.content_type, bytes: first.bytes });

      const file = await served((await asI("GET", `http://api.localhost:8787/attachments/${id}`)).body.download_url);
      expect(file.length).toBe(first.bytes);
      await put(upload_url, first.content_type === "image/png" ? gpsJpeg : pngOf(gpsJpeg.length));
      expect(await confirm(id)).toMatchObject({ status: 200, body: { content_type: first.content_type, bytes: first.bytes } });
      expect(await served((await asI("GET", `http://api.localhost:8787/attachments/${id}`)).body.download_url)).toEqual(file);
    }
  });

  it("on a cook still cooking is not found by anyone else", async () => {
    const { id } = await uploaded(gpsJpeg);
    const cook = await started();
    expect((await asI("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { attachment_ids: [id] })).status).toBe(200);

    expect((await call("GET", `http://api.localhost:8787/attachments/${id}/content`, fixture.cookB)).status).toBe(404);
    expect((await call("GET", `http://api.localhost:8787/attachments/${id}/content`)).status).toBe(404);
    expect((await call("GET", `http://api.localhost:8787/attachments/${id}`, fixture.cookB)).status).toBe(404);
    expect((await download(`${api}/attachments/${id}/content`, fixture.cookI)).status).toBe(200);
  });

  it("is gone from its download_url after delete_attachment, from the edge cache too", async () => {
    const { id } = await uploaded(gpsJpeg);
    const cook = await started();
    expect((await asI("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { attachment_ids: [id], status: "done" })).status).toBe(200);
    const { download_url } = (await call("GET", `http://api.localhost:8787/attachments/${id}`)).body;
    expect((await download(download_url)).status).toBe(200);
    expect((await download(download_url)).headers.get("x-cache")).toBe("hit");

    const { client } = await connect(fixture.cookI);
    const result: any = await client.callTool({ name: "delete", arguments: { kind: "photo", id } });
    expect(result.isError, result.content[0]?.text).toBeFalsy();

    expect((await download(download_url)).status).toBe(404);
    expect((await download(download_url, fixture.cookI)).status).toBe(404);
    expect((await asI("GET", `http://api.localhost:8787/attachments/${id}`)).status).toBe(404);
  });
});

describe("a download_url is the API's own address, never Storage's", () => {
  const storage = new URL(env.SUPABASE_URL).origin;

  it("serves a file anyone may read through the edge cache, keyed by the file alone, so Storage is read once", async () => {
    const { id } = await uploaded(gpsJpeg, fixture.cookS);
    const cook = await started(fixture.cookS);
    expect((await asS("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { attachment_ids: [id], status: "done" })).status).toBe(200);
    const file = await call("GET", `http://api.localhost:8787/attachments/${id}`);
    expect(file.body.download_url).toBe(`${api}/attachments/${id}/content`);

    const reads = storageReads();
    try {
      const first = await download(file.body.download_url);
      expect(first.status).toBe(200);
      expect(first.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(first.headers.get("content-type")).toBe("image/jpeg");
      expect(first.headers.get("x-content-type-options")).toBe("nosniff");
      const bytes = new Uint8Array(await first.arrayBuffer());
      expect(bytes.length).toBe(file.body.bytes);
      expect(hasText(bytes, fakeGps)).toBe(false);

      const second = await download(`${file.body.download_url}?again=${crypto.randomUUID()}`);
      expect(second.status).toBe(200);
      expect(second.headers.get("x-cache")).toBe("hit");
      expect(new Uint8Array(await second.arrayBuffer())).toEqual(bytes);
      expect(reads.count()).toBe(1);
    } finally {
      reads.restore();
    }
  });

  it("never caches a file only its cook may read, and refuses it to everyone else", async () => {
    const { id } = await uploaded(gpsJpeg, fixture.cookS);
    const cook = await started(fixture.cookS);
    expect((await asS("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { attachment_ids: [id] })).status).toBe(200);
    const url = `${api}/attachments/${id}/content`;

    const reads = storageReads();
    try {
      for (let n = 0; n < 2; n++) {
        const res = await download(url, fixture.cookS);
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("private, no-store");
        expect(res.headers.get("x-cache")).toBeNull();
        await res.arrayBuffer();
      }
      expect(reads.count()).toBe(2);
    } finally {
      reads.restore();
    }
    for (const token of [undefined, fixture.cookB]) {
      const res = await download(url, token);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain(storage);
    }
  });

  // A photo anyone may read is one of a page's files (ASSET_LIMIT, per address), as the front page's cards
  // load several; a private file, or an id with no file, stays an API read (ANON_READ_LIMIT and the day's pool).
  it("a front page's card photos do not spend the anonymous minute's reads", async () => {
    const { id } = await uploaded(gpsJpeg, fixture.cookS);
    const cook = await started(fixture.cookS);
    expect((await asS("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { attachment_ids: [id], status: "done" })).status).toBe(200);
    resetAnonymousReads();
    const real = globalThis.fetch;
    let pooled = 0;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (new URL(input instanceof Request ? input.url : String(input)).pathname === "/rest/v1/rpc/count_anonymous_reads") pooled++;
      return real(input, init);
    });
    try {
      const address = { "cf-connecting-ip": `203.0.113.${1 + Math.floor(Math.random() * 250)}` };
      for (let n = 0; n <= inject("anonReadsPerMinute") * 2; n++) {
        const res = await download(`${api}/attachments/${id}/content?w=320`, undefined, address);
        expect(res.status, `read ${n + 1}`).toBe(200);
        await res.arrayBuffer();
      }
      const list = await download(`${api}/recipes`, undefined, address);
      expect(list.status).toBe(200);
      await list.arrayBuffer();
      // 50 more shared reads, from fresh addresses, would send a batch of the day's pool if they counted.
      for (let n = 0; n < 50; n++) {
        const res = await download(`${api}/attachments/${id}/content`, undefined, { "cf-connecting-ip": `198.51.100.${n + 1}` });
        expect(res.status).toBe(200);
        await res.arrayBuffer();
      }
      expect(pooled).toBe(0);
    } finally {
      spy.mockRestore();
      resetAnonymousReads();
    }
  });

  it("an upper-case id is served from the same cache and charges nothing", async () => {
    const { id } = await uploaded(gpsJpeg, fixture.cookS);
    const cook = await started(fixture.cookS);
    expect((await asS("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { attachment_ids: [id], status: "done" })).status).toBe(200);
    for (const query of ["", "?w=320"]) await (await download(`${api}/attachments/${id}/content${query}`)).arrayBuffer();

    const downloads = budgetCharges();
    try {
      for (const query of ["", "?w=320", "?w=320&again=1"]) {
        const res = await download(`${api}/attachments/${id.toUpperCase()}/content${query}`);
        expect(res.status, `${query}: ${await res.clone().text()}`).toBe(200);
        expect(res.headers.get("x-cache"), query).toBe("hit");
        await res.arrayBuffer();
      }
      expect(downloads.count()).toBe(0);
    } finally {
      downloads.restore();
    }
  });

  // 2001:db8:c01d::/48 is this file's own range: no other test file sends from it.
  it("40 concurrent misses of one uncached shared photo from one address make at most ANON_READ_LIMIT budget charges; the rest answer 429 and charge nothing", async () => {
    const { id } = await uploaded(gpsJpeg, fixture.cookS);
    const cook = await started(fixture.cookS);
    expect((await asS("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { attachment_ids: [id], status: "done" })).status).toBe(200);
    const address = { "cf-connecting-ip": `2001:db8:c01d::a:${crypto.randomUUID().slice(0, 4)}` };
    const url = `${api}/attachments/${id}/content`;

    const downloads = budgetCharges();
    try {
      const answers = await Promise.all(
        Array.from({ length: 40 }, async () => {
          const res = await download(url, undefined, address);
          await res.arrayBuffer();
          return { status: res.status, hit: res.headers.get("x-cache") === "hit" };
        }),
      );
      // A request that lands after the first copy is kept is a cache hit: served, and charged nothing.
      const served = answers.filter((each) => each.status === 200 && !each.hit).length;
      expect(served).toBeGreaterThan(0);
      expect(downloads.count()).toBeLessThanOrEqual(inject("anonReadsPerMinute"));
      expect(downloads.count()).toBe(served);
      const said = answers.map((each) => `${each.status}${each.hit ? " hit" : ""}`).join(", ");
      expect(answers.filter((each) => each.status !== 200).every((each) => each.status === 429), said).toBe(true);

      // A second address spends its anonymous minute on unknown ids; the cached photo still answers it.
      const spent = { "cf-connecting-ip": `2001:db8:c01d::b:${crypto.randomUUID().slice(0, 4)}` };
      for (let n = 0; n <= inject("anonReadsPerMinute"); n++) await (await download(`${api}/attachments/${crypto.randomUUID()}/content`, undefined, spent)).arrayBuffer();
      const refused = await download(`${api}/attachments/${crypto.randomUUID()}/content`, undefined, spent);
      expect(refused.status).toBe(429);
      await refused.arrayBuffer();
      const hit = await download(url, undefined, spent);
      expect(hit.status).toBe(200);
      expect(hit.headers.get("x-cache")).toBe("hit");
      await hit.arrayBuffer();
      expect(downloads.count()).toBe(served);
    } finally {
      downloads.restore();
    }
  });

  // Production: the image service fetches the original back from this route as 127.0.0.1, so every visitor's
  // resize in a data centre would share one address. The fetch scaled() sends carries a mark of its photo's
  // id; anyone can send loopback through /cdn-cgi/image, but no one else can make the mark.
  it("lets scaled()'s marked fetch of a shared original past the minute's limits, and nothing unmarked or mismarked", async () => {
    const { id } = await uploaded(gpsJpeg, fixture.cookS);
    const cook = await started(fixture.cookS);
    expect((await asS("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { attachment_ids: [id], status: "done" })).status).toBe(200);
    const resizer = { "cf-connecting-ip": `2001:db8:c01d::d:${crypto.randomUUID().slice(0, 4)}`, via: "1.1 image-resizing-proxy" };
    // The address's minute, spent on unknown ids: the proxy's mark on the request alone lifts nothing.
    const spent: number[] = [];
    for (let n = 0; n <= inject("anonReadsPerMinute"); n++) {
      const res = await download(`${api}/attachments/${crypto.randomUUID()}/content`, undefined, resizer);
      spent.push(res.status);
      await res.arrayBuffer();
    }
    expect(spent.at(-1), spent.join(" ")).toBe(429);

    const other = crypto.randomUUID();
    for (const wrong of ["", "?r=forged", `?r=${await resizeMark(env, other)}`]) {
      const res = await download(`${api}/attachments/${id}/content${wrong}`, undefined, resizer);
      expect(res.status, wrong || "no mark").toBe(429);
      await res.arrayBuffer();
    }
    const marked = await download(`${api}/attachments/${id}/content?r=${await resizeMark(env, id)}`, undefined, resizer);
    expect(marked.status).toBe(200);
    expect(new Uint8Array(await marked.arrayBuffer()).length).toBeGreaterThan(0);
  });

  it("still counts a private photo's reads, and an unknown id's, against the anonymous minute's reads", async () => {
    const { id } = await uploaded(gpsJpeg, fixture.cookS);
    const cook = await started(fixture.cookS);
    expect((await asS("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { attachment_ids: [id] })).status).toBe(200);
    for (const target of [id, crypto.randomUUID()]) {
      // An address of this file's own range, new for each target: a shared or reused one may have spent its minute.
      const address = { "cf-connecting-ip": `2001:db8:c01d::c:${crypto.randomUUID().slice(0, 4)}` };
      for (let n = 0; n < inject("anonReadsPerMinute"); n++) {
        const res = await download(`${api}/attachments/${target}/content?w=320`, undefined, address);
        expect(res.status).toBe(404);
        await res.arrayBuffer();
      }
      const res = await download(`${api}/attachments/${target}/content?w=320`, undefined, address);
      expect(res.status).toBe(429);
      await res.arrayBuffer();
    }
  });

  it("hands out no Storage address: not in get_attachment, list_attachments, expand=attachments or get_cook's photos", async () => {
    const { id } = await uploaded(gpsJpeg, fixture.cookS);
    const cook = await started(fixture.cookS);
    expect((await asS("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { attachment_ids: [id] })).status).toBe(200);
    const want = `${api}/attachments/${id}/content`;

    for (const path of [`http://api.localhost:8787/attachments/${id}`, `http://api.localhost:8787/attachments?filter=${encodeURIComponent(`id:${id}`)}`, `http://api.localhost:8787/cooks/${cook.id}?expand=attachments`]) {
      const res = await asS("GET", path);
      expect(res.status, path).toBe(200);
      expect(res.text, path).toContain(want);
      expect(res.text, path).not.toContain(storage);
      expect(res.text, path).not.toMatch(/X-Amz-/);
    }
    const { client } = await connect(fixture.cookS);
    const result: any = await client.callTool({ name: "get_cook", arguments: { id: cook.id, include: ["photos"] } });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    expect(JSON.parse(result.content[0].text).attachments.map((file: { download_url: string }) => file.download_url)).toEqual([want]);
  });
});

describe("an attachment uploads in three steps", () => {
  it("is prepared, sent, confirmed, linked to a cook and read back from its download_url", async () => {
    const prepared = await call("POST", "http://api.localhost:8787/attachments", fixture.cookS, { content_type: "image/jpeg", bytes: gpsJpeg.length });
    expect(prepared).toMatchObject({
      status: 201,
      body: { id: expect.any(String), upload_url: expect.stringMatching(/^http/), expires_at: expect.any(String) },
    });
    const { id, upload_url, expires_at } = prepared.body;
    expect(Date.parse(expires_at) - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(Date.parse(expires_at) - Date.now()).toBeLessThanOrEqual(10 * 60_000);

    expect((await put(upload_url, gpsJpeg)).status).toBe(200);
    expect(await confirm(id, fixture.cookS)).toMatchObject({ status: 200, body: { id, status: "uploaded", content_type: "image/jpeg" } });

    const cook = await started(fixture.cookS);
    expect((await asS("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { attachment_ids: [id] })).body.attachment_ids).toEqual([id]);

    const expanded = await asS("GET", `http://api.localhost:8787/cooks/${cook.id}?expand=attachments`);
    expect(expanded.status).toBe(200);
    expect(expanded.body.attachments).toEqual([
      expect.objectContaining({ id, status: "uploaded", download_url: `${api}/attachments/${id}/content` }),
    ]);
    expect(hasText(await served(expanded.body.attachments[0].download_url), fakeGps)).toBe(false);
    const listed = await asS("GET", `http://api.localhost:8787/attachments?filter=${encodeURIComponent(`status:uploaded AND id:${id}`)}`);
    expect(listed.status).toBe(200);
    expect(listed.body.items.map((item: any) => item.id)).toEqual([id]);
  });

  it("links to an observation, and expands there", async () => {
    const { id } = await uploaded(gpsJpeg, fixture.cookS);
    const cook = await started(fixture.cookS);
    const recorded = await asS("PUT", `http://api.localhost:8787/cooks/${cook.id}/observations/obs-1`, { step: 1, attachment_ids: [id] });
    expect(recorded).toMatchObject({ status: 201, body: { attachment_ids: [id] } });
    expect((await asS("PUT", `http://api.localhost:8787/cooks/${cook.id}/observations/obs-1`, { step: 1, attachment_ids: [id] })).status).toBe(200);
    expect((await asS("PUT", `http://api.localhost:8787/cooks/${cook.id}/observations/obs-1`, { step: 1 })).status).toBe(409);

    const { items } = (await asS("GET", `http://api.localhost:8787/cooks/${cook.id}/observations?expand=attachments`)).body;
    expect(items[0].attachments).toEqual([expect.objectContaining({ id, download_url: `${api}/attachments/${id}/content` })]);
  });

  it("expands on a recipe, a technique and a piece of equipment", async () => {
    const { id } = await uploaded(gpsJpeg);
    const author = { apikey: fixture.publishableKey, authorization: `Bearer ${fixture.cookIFirstParty}`, "content-type": "application/json" };
    const draft = async (table: string, row: unknown) => {
      const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${table}`, {
        method: "POST",
        headers: { ...author, prefer: "return=representation" },
        body: JSON.stringify(row),
      });
      const text = await res.text();
      expect(res.status, text).toBe(201);
      return (JSON.parse(text) as { id: string }[])[0]!.id;
    };
    const technique = await draft("techniques", { name: "Char", principle: "p", attachment_ids: [id] });
    const equipment = await draft("equipment", { name: "Wok", attachment_ids: [id] });
    const recipe = await draft("recipes", { title: "Charred", attachment_ids: [id] });
    const body = { title: "Charred", base_servings: 2, main: "pasta", level: "easy", total_minutes: 10, ingredients: [], steps: [] };
    const version = await fetch(`${env.SUPABASE_URL}/rest/v1/recipe_versions`, {
      method: "POST",
      headers: author,
      body: JSON.stringify({ recipe_id: recipe, version: 1, body }),
    });
    expect(version.status).toBe(201);

    for (const path of [`http://api.localhost:8787/techniques/${technique}`, `http://api.localhost:8787/equipment/${equipment}`, `http://api.localhost:8787/recipes/${recipe}`]) {
      const res = await call("GET", `${path}?expand=attachments`);
      expect(res.status, `${path} ${res.text}`).toBe(200);
      expect(res.body.attachments, path).toEqual([expect.objectContaining({ id, download_url: `${api}/attachments/${id}/content` })]);
    }
  });
});

// Cook S uploads here: cook I's 20 files a day are spent by the tests above and tests/cron.test.ts.
describe("a card-size photo comes through the photo route", () => {
  async function shared() {
    const { id } = await uploaded(gpsJpeg, fixture.cookS);
    const cook = await started(fixture.cookS);
    expect((await asS("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { attachment_ids: [id], status: "done" })).status).toBe(200);
    return id;
  }
  async function sized(url: string, token?: string, on = false, headers: Record<string, string> = {}) {
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(url, { headers: { ...headers, ...(token && { authorization: `Bearer ${token}` }) } }), { ...env, ...(on && { IMAGE_TRANSFORMS: "on" }) }, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  }

  // The Workers runtime in tests has no image service, so these run with transformations off: the route serves the
  // original bytes under the width's own cache key.
  it("answers ?w=320 and ?w=640 on a photo anyone may read with the image, kept at the edge", async () => {
    const id = await shared();
    for (const w of [320, 640]) {
      const first = await sized(`${api}/attachments/${id}/content?w=${w}`);
      expect(first.status, await first.clone().text()).toBe(200);
      expect(first.headers.get("content-type")).toBe("image/jpeg");
      expect(first.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      await first.arrayBuffer();
      const second = await sized(`${api}/attachments/${id}/content?w=${w}`);
      expect(second.headers.get("x-cache")).toBe("hit");
      await second.arrayBuffer();
    }
  });

  it("refuses any other width with 400", async () => {
    const id = await shared();
    for (const w of ["999", "480", "", "320px"]) {
      const res = await call("GET", `http://api.localhost:8787/attachments/${id}/content?w=${w}`);
      expect(res.status, w).toBe(400);
      expect(res.headers.get("content-type")).toContain("problem+json");
    }
  });

  it("answers a private photo as the original does: its cook only, never kept", async () => {
    const { id } = await uploaded(gpsJpeg, fixture.cookS);
    const cook = await started(fixture.cookS);
    expect((await asS("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { attachment_ids: [id] })).status).toBe(200);
    for (const token of [undefined, fixture.cookB]) expect((await sized(`${api}/attachments/${id}/content?w=320`, token)).status).toBe(404);
    const own = await sized(`${api}/attachments/${id}/content?w=320`, fixture.cookS);
    expect(own.status).toBe(200);
    expect(own.headers.get("cache-control")).toBe("private, no-store");
    await own.arrayBuffer();
  });

  it("stops loading at both widths once its cook deletes it", async () => {
    const id = await shared();
    for (const w of [320, 640]) {
      for (let n = 0; n < 2; n++) await (await sized(`${api}/attachments/${id}/content?w=${w}`)).arrayBuffer();
      expect((await sized(`${api}/attachments/${id}/content?w=${w}`)).headers.get("x-cache")).toBe("hit");
    }
    const { client } = await connect(fixture.cookS);
    const result: any = await client.callTool({ name: "delete", arguments: { kind: "photo", id } });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    for (const w of [320, 640]) {
      expect((await sized(`${api}/attachments/${id}/content?w=${w}`)).status).toBe(404);
      expect((await sized(`${api}/attachments/${id}/content?w=${w}`, fixture.cookS)).status).toBe(404);
    }
    expect(await caches.default.match(new Request(`${api}/attachments/${id}/content?w=320&f=original`))).toBeUndefined();
  });

  // With transformations on, the Worker asks Cloudflare's image service for the width through a subrequest to the
  // original; the test stands in for that service, so it checks the request the route makes, not the resizing.
  it("with transformations on, asks for the width from the original, in the format the browser takes", async () => {
    const id = await shared();
    const original = `${api}/attachments/${id}/content`;
    // The original's address, with the mark that lets the image service's fetch past the minute's limits.
    const fetched = `${original}?r=${await resizeMark(env, id)}`;
    const real = globalThis.fetch;
    const asked: { url: string; image: unknown }[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith(`${original}?`)) return real(input, init);
      asked.push({ url, image: (init as RequestInit & { cf?: { image?: unknown } })?.cf?.image });
      return new Response(webp, { headers: { "content-type": "image/webp" } });
    });
    try {
      const res = await sized(`${original}?w=640`, undefined, true, { accept: "image/webp,image/*" });
      expect(res.status, await res.clone().text()).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/webp");
      expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(res.headers.get("vary")?.split(/,\s*/)).toContain("accept");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(webp);
      expect(asked).toEqual([{ url: fetched, image: { width: 640, fit: "scale-down", format: "webp" } }]);
    } finally {
      spy.mockRestore();
    }
  });
});
