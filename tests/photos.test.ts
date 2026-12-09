import { env } from "cloudflare:workers";
import { afterAll, describe, expect, inject, it, vi } from "vitest";
import { sign } from "../src/auth/session.ts";
import worker from "../src/index.ts";
import { stripMetadata } from "../src/photos/strip.ts";
import {
  commentSegment,
  concat,
  exifWithGps,
  fakeGps,
  intoJpeg,
  intoPng,
  iptcSegment,
  jpeg,
  jpegSegment,
  orientationOnly,
  png,
  pngChunk,
  progressiveJpeg,
  riff,
  startOfScan,
  vp8x,
  webp,
  webpChunk,
  webpImageChunk,
  xmpSegment,
} from "./fixtures/images.ts";

const fixture = inject("auth");
const origin = "http://localhost:8787";
const ascii = (text: string) => new TextEncoder().encode(text);
const latin1 = (data: Uint8Array) => new TextDecoder("latin1").decode(data);

const words = {
  badFile: "Photos must be JPEG, PNG or WebP under 5 MB.",
  expired: "This photo link expired. Ask your assistant for a new one.",
  person: "Confirm you&#39;re a person, then send again.",
  down: "sudo.food is not answering.",
};
// Cloudflare's documented test secret that fails every token, and the dummy token its test keys take.
const alwaysFail = "2x0000000000000000000000000000000AA";
const dummyToken = "XXXX.DUMMY.TOKEN.XXXX";

describe("stripping metadata", () => {
  it("drops a JPEG's EXIF (with GPS), XMP, IPTC and comment blocks, keeps Orientation, and leaves the scan byte-equal", () => {
    const hostile = intoJpeg(jpeg, exifWithGps(6), xmpSegment, iptcSegment, commentSegment);
    const out = stripMetadata(hostile)!;
    expect(out.type).toBe("image/jpeg");
    expect(out.bytes).toEqual(intoJpeg(jpeg, orientationOnly(6)));
    expect(latin1(out.bytes)).not.toContain("FAKE-GPS");
    expect(out.bytes.subarray(startOfScan(out.bytes))).toEqual(jpeg.subarray(startOfScan(jpeg)));
  });

  it("writes no EXIF block when the photo has no Orientation", () => {
    expect(stripMetadata(intoJpeg(jpeg, exifWithGps()))!.bytes).toEqual(jpeg);
  });

  it("drops blocks between the scans of a progressive JPEG", () => {
    const at = startOfScan(progressiveJpeg) + 20;
    const second = progressiveJpeg.indexOf(0xda, at) - 1; // the next scan's marker
    const hostile = concat(progressiveJpeg.subarray(0, second), commentSegment, iptcSegment, progressiveJpeg.subarray(second));
    expect(stripMetadata(hostile)!.bytes).toEqual(progressiveJpeg);
  });

  it("drops anything after the JPEG's end: an appended zip or web page", () => {
    const polyglot = concat(jpeg, ascii("PK\x03\x04 zip <html><script>alert(1)</script></html>"));
    expect(stripMetadata(polyglot)!.bytes).toEqual(jpeg);
  });

  it("drops PNG eXIf, tEXt, iTXt, zTXt and tIME chunks and keeps the image data byte-equal", () => {
    const hostile = intoPng(
      png,
      pngChunk("eXIf", exifWithGps(6).subarray(10)),
      pngChunk("tEXt", ascii(`Location\0${fakeGps}`)),
      pngChunk("iTXt", ascii(`XML:com.adobe.xmp\0\0\0\0\0${fakeGps}`)),
      pngChunk("zTXt", ascii("Comment\0\0x")),
      pngChunk("tIME", Uint8Array.of(7, 234, 12, 8, 12, 0, 0)),
    );
    const out = stripMetadata(concat(hostile, ascii("<html>")))!;
    expect(out.type).toBe("image/png");
    expect(out.bytes).toEqual(png);
  });

  it("drops WebP EXIF and XMP chunks, clears their flags, and keeps the image data byte-equal", () => {
    const hostile = riff(vp8x(0x08 | 0x04), webpImageChunk, webpChunk("EXIF", exifWithGps(6).subarray(10)), webpChunk("XMP ", ascii(fakeGps)));
    const out = stripMetadata(hostile)!;
    expect(out.type).toBe("image/webp");
    expect(out.bytes).toEqual(riff(vp8x(0), webpImageChunk));
    expect(stripMetadata(webp)!.bytes).toEqual(webp);
  });

  it("drops a JFXX thumbnail (a whole JPEG with its own GPS) and anything after the JFIF header", () => {
    const thumbnail = intoJpeg(jpeg, exifWithGps(6));
    const jfxx = jpegSegment(0xe0, concat(ascii("JFXX\0"), Uint8Array.of(0x10), thumbnail));
    const jfifWithExtra = jpegSegment(0xe0, concat(jpeg.subarray(6, 18), Uint8Array.of(0, 0), ascii(`left over ${fakeGps}`)));
    const hostile = concat(jpeg.subarray(0, 2), jfifWithExtra, jfxx, jpeg.subarray(20));
    const out = stripMetadata(hostile)!;
    expect(out.bytes).toEqual(jpeg);
    expect(latin1(out.bytes)).not.toContain("FAKE-GPS");
    expect(latin1(out.bytes)).not.toContain("Exif");
  });

  it("drops a JFIF header's own thumbnail and keeps the fixed 16-byte header", () => {
    const withThumbnail = jpegSegment(0xe0, concat(jpeg.subarray(6, 18), Uint8Array.of(1, 1), Uint8Array.of(1, 2, 3)));
    expect(stripMetadata(concat(jpeg.subarray(0, 2), withThumbnail, jpeg.subarray(20)))!.bytes).toEqual(jpeg);
  });

  it("takes Orientation from a later EXIF block when the first cannot be read", () => {
    const broken = jpegSegment(0xe1, concat(ascii("Exif\0\0MM\0*"), Uint8Array.of(0, 0, 0xff, 0xff)));
    expect(stripMetadata(intoJpeg(jpeg, broken, exifWithGps(3)))!.bytes).toEqual(intoJpeg(jpeg, orientationOnly(3)));
  });

  it("refuses what is not a JPEG, PNG or WebP by its bytes", () => {
    const refused = {
      pdf: ascii("%PDF-1.7\n1 0 obj << >> endobj\n%%EOF"),
      gif: ascii("GIF89a\x01\x00\x01\x00\x00\x00\x00;"),
      svg: ascii('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      html: ascii("<!doctype html><script>alert(1)</script>"),
      empty: new Uint8Array(),
      "a truncated JPEG": jpeg.subarray(0, 300),
      "a JPEG without its end": jpeg.subarray(0, jpeg.length - 2),
      "a JPEG with a block running past the end": concat(jpeg.subarray(0, 20), Uint8Array.of(0xff, 0xe1, 0xff, 0xff, 1, 2)),
      "a JPEG with no frame": concat(jpeg.subarray(0, 20), jpeg.subarray(startOfScan(jpeg))),
      "a truncated PNG": png.subarray(0, 50),
      "a PNG without IHDR first": concat(png.subarray(0, 8), png.subarray(33)),
      "a PNG with a chunk running past the end": concat(png.subarray(0, 33), Uint8Array.of(0x7f, 0xff, 0xff, 0xff), ascii("IDAT")),
      "a truncated WebP": webp.subarray(0, 30),
      "a WebP with no image": riff(vp8x(0), webpChunk("EXIF", ascii(fakeGps))),
      "a RIFF that is not WebP": concat(ascii("RIFF"), webp.subarray(4, 8), ascii("WAVE"), webp.subarray(12)),
      "a JPEG with a reserved marker": intoJpeg(jpeg, jpegSegment(0xf0, ascii("x"))),
      "a JPEG with a reserved JPG marker": intoJpeg(jpeg, jpegSegment(0xc8, ascii("x"))),
      "a JPEG-looking PDF": concat(Uint8Array.of(0xff, 0xd8, 0xff), ascii("%PDF-1.7")),
    };
    for (const [name, data] of Object.entries(refused)) expect(stripMetadata(data), name).toBeUndefined();
  });

  it("drops a malformed EXIF block and keeps the photo", () => {
    const broken = jpegSegment(0xe1, concat(ascii("Exif\0\0MM\0*"), Uint8Array.of(0, 0, 0xff, 0xff)));
    expect(stripMetadata(intoJpeg(jpeg, broken))!.bytes).toEqual(jpeg);
  });
});

// --- the upload page and the photo route, against the local stack ---

async function call(path: string, init: RequestInit = {}, overrides: Partial<Env> = {}): Promise<Response> {
  return worker.fetch(new Request(`${origin}${path}`, init), { ...env, ...overrides });
}

function upload(link: string, file: Uint8Array | undefined, name = "dinner.jpg", options: { token?: string; from?: string; overrides?: Partial<Env> } = {}) {
  const form = new FormData();
  if (file) form.set("photo", new File([file], name, { type: "image/jpeg" }));
  if (options.token !== "") form.set("cf-turnstile-response", options.token ?? dummyToken);
  const headers: Record<string, string> = {};
  if (options.from !== "") headers.origin = options.from ?? origin;
  return call(new URL(link).pathname, { method: "POST", body: form, headers }, options.overrides);
}

const rest = (path: string, init: RequestInit = {}) =>
  fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    ...init,
    headers: { apikey: fixture.secretKey, "content-type": "application/json", prefer: "return=representation" },
  });

async function newLog(): Promise<{ id: string; photo_link: string }> {
  const res = await call("/v1/logs", {
    method: "POST",
    headers: { authorization: `Bearer ${fixture.cookA}`, "content-type": "application/json" },
    body: JSON.stringify({ recipe_id: "carbonara", rating: 5 }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; photo_link: string };
}

// Every photo the tests store, deleted afterwards so the bucket is left as it was found.
const storedKeys = new Set<string>();
const storage = (key: string, method = "GET") =>
  fetch(`${env.SUPABASE_URL}/storage/v1/object/photos/${key}`, { method, headers: { apikey: fixture.secretKey } });
afterAll(async () => {
  for (const key of storedKeys) await (await storage(key, "DELETE")).body?.cancel();
});

async function photoKey(id: string): Promise<string | null> {
  const [row] = (await (await rest(`/cook_logs?id=eq.${id}&select=photo_key`)).json()) as { photo_key: string | null }[];
  if (row!.photo_key) storedKeys.add(row!.photo_key);
  return row!.photo_key;
}

async function isStored(key: string): Promise<boolean> {
  const res = await storage(key);
  await res.body?.cancel();
  return res.ok;
}

// A database whose answer to the attach is lost: after it commits, before it commits, or with the
// read that follows lost too.
function loseAttach(when: "after commit" | "before commit" | "and the read after") {
  const real = globalThis.fetch;
  const keys: string[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (url.pathname === "/rest/v1/cook_logs" && method === "PATCH" && typeof init?.body === "string") {
      const key = JSON.parse(init.body).photo_key as string;
      keys.push(key);
      storedKeys.add(key);
      if (when === "after commit") await (await real(input, init)).body?.cancel();
      throw new Error("Network connection lost.");
    }
    if (when === "and the read after" && url.pathname === "/rest/v1/cook_logs" && method === "GET") throw new Error("Network connection lost.");
    return real(input, init);
  });
  return { keys, restore: () => spy.mockRestore() };
}

const linkFor = async (id: string, expires: number, purpose = "photo-link") =>
  `${origin}/photos/add/${id}.${expires}.${await sign(env, [purpose, id, String(expires)])}`;
const now = () => Math.floor(Date.now() / 1000);

describe("the photo link", () => {
  it("opens the upload page with a Turnstile check", async () => {
    const { photo_link } = await newLog();
    const res = await call(new URL(photo_link).pathname);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('class="cf-turnstile"');
    expect(html).toContain('data-action="photo"');
    expect(html).toContain(`data-sitekey="${env.TURNSTILE_SITE_KEY}"`);
    expect(html).not.toContain(env.TURNSTILE_SIGNIN_SITE_KEY);
    expect(html).toContain('enctype="multipart/form-data"');
  });

  it("refuses an expired, forged, wrong-purpose or malformed link", async () => {
    const { id, photo_link } = await newLog();
    const good = new URL(photo_link).pathname;
    const forged = good.slice(0, -2) + (good.endsWith("AA") ? "BB" : "AA");
    const links = [
      await linkFor(id, now() - 1),
      await linkFor(id, now()),
      `${origin}${forged}`,
      await linkFor(id, now() + 3600, "form"),
      await linkFor(id.toUpperCase(), now() + 3600),
      `${origin}/photos/add/${id}.${(now() + 3600) * 1000}.${good.split(".").at(-1)}`,
      `${origin}/photos/add/${id}`,
      `${origin}/photos/add/not-a-log.1.x`,
    ];
    for (const link of links) {
      const page = await call(new URL(link).pathname);
      expect(page.status, link).toBe(410);
      expect(await page.text(), link).toContain(words.expired);
      const post = await upload(link, jpeg);
      expect(post.status, link).toBe(410);
      expect(await post.text()).toContain(words.expired);
    }
    expect(await photoKey(id)).toBeNull();
  });

  it("refuses an upload without Turnstile, with a failing Turnstile, or from another site", async () => {
    const { id, photo_link } = await newLog();
    const none = await upload(photo_link, jpeg, "dinner.jpg", { token: "" });
    expect(none.status).toBe(400);
    expect(await none.text()).toContain(words.person);

    const failing = await upload(photo_link, jpeg, "dinner.jpg", { overrides: { TURNSTILE_SECRET: alwaysFail } });
    expect(failing.status).toBe(400);
    await failing.body?.cancel();

    expect((await upload(photo_link, jpeg, "dinner.jpg", { from: "https://evil.example" })).status).toBe(403);
    expect((await upload(photo_link, jpeg, "dinner.jpg", { from: "" })).status).toBe(403);
    expect(await photoKey(id)).toBeNull();
  });

  it("refuses a 6 MB file, a PDF named .jpg, a corrupt file and no file, and keeps the log as it is", async () => {
    const { id, photo_link } = await newLog();
    const big = new Uint8Array(6 * 1024 * 1024);
    big.set(jpeg);
    const files: [Uint8Array | undefined, string, number][] = [
      [big, "big.jpg", 413],
      [ascii("%PDF-1.7\n%%EOF"), "dinner.jpg", 400],
      [jpeg.subarray(0, 300), "dinner.jpg", 400],
      [undefined, "dinner.jpg", 400],
    ];
    for (const [file, name, status] of files) {
      const res = await upload(photo_link, file, name);
      expect(res.status, name).toBe(status);
      expect(await res.text()).toContain(words.badFile);
    }
    expect(await photoKey(id)).toBeNull();
    const log = await call(`/cooks/${id}`);
    expect(log.status).toBe(200);
    await log.body?.cancel();
  });

  it("stores the photo without its metadata, serves it through the Worker, and takes one photo per log", async () => {
    const { id, photo_link } = await newLog();
    const hostile = concat(intoJpeg(jpeg, exifWithGps(6), xmpSegment, iptcSegment, commentSegment), ascii("<html><script>alert(1)</script>"));
    const res = await upload(photo_link, hostile, "dinner.pdf");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(`/cooks/${id}`);

    const key = (await photoKey(id))!;
    expect(key).toMatch(/^[0-9a-f]{32}\.jpg$/);
    const photo = await call(`/photos/${key}`);
    expect(photo.status).toBe(200);
    expect(photo.headers.get("content-type")).toBe("image/jpeg");
    expect(photo.headers.get("x-content-type-options")).toBe("nosniff");
    expect(photo.headers.get("content-disposition")).toBe("inline");
    expect(photo.headers.get("cache-control")).toMatch(/max-age=\d+/);
    const served = new Uint8Array(await photo.arrayBuffer());
    expect(served).toEqual(intoJpeg(jpeg, orientationOnly(6)));
    expect(latin1(served)).not.toContain("FAKE-GPS");

    const page = await (await call(`/cooks/${id}`)).text();
    expect(page).toContain(`<img src="/photos/${key}"`);

    // The link worked once: a second photo for the same log is refused, and the first stays.
    const again = await upload(photo_link, png, "second.png");
    expect(again.status).toBe(410);
    expect(await again.text()).toContain(words.expired);
    expect(await photoKey(id)).toBe(key);
  });

  it("keeps the log and the link when the storage write fails, and the same link works again", async () => {
    const { id, photo_link } = await newLog();
    // Storage refuses the write; the database still answers.
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.startsWith("/storage/v1/object/photos/") && init?.method === "POST") return new Response("down", { status: 500 });
      return real(input, init);
    });
    const failed = await upload(photo_link, png, "dinner.png");
    spy.mockRestore();
    expect(failed.status).toBe(503);
    expect(await failed.text()).toContain("Your cook log is fine. Try the same link again in a few minutes.");
    expect(await photoKey(id)).toBeNull();

    const res = await upload(photo_link, png, "dinner.png");
    expect(res.status).toBe(200);
    await res.body?.cancel();
    const key = (await photoKey(id))!;
    expect(key).toMatch(/^[0-9a-f]{32}\.png$/);
    const photo = await call(`/photos/${key}`);
    expect(photo.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await photo.arrayBuffer())).toEqual(png);
  });

  it("answers 'Photo added' when the attach committed but its answer was lost", async () => {
    const { id, photo_link } = await newLog();
    const lost = loseAttach("after commit");
    const res = await upload(photo_link, png, "dinner.png");
    lost.restore();
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Photo added.");
    expect(await photoKey(id)).toBe(lost.keys[0]);
    expect(await isStored(lost.keys[0]!)).toBe(true);
  });

  it("removes the stored photo when the attach did not happen, and keeps the link", async () => {
    const { id, photo_link } = await newLog();
    const lost = loseAttach("before commit");
    const res = await upload(photo_link, png, "dinner.png");
    lost.restore();
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("Your cook log is fine. Try the same link again in a few minutes.");
    expect(await photoKey(id)).toBeNull();
    expect(await isStored(lost.keys[0]!)).toBe(false);
  });

  it("keeps the stored photo when it cannot tell whether the attach happened", async () => {
    const { id, photo_link } = await newLog();
    const lost = loseAttach("and the read after");
    const res = await upload(photo_link, png, "dinner.png");
    lost.restore();
    expect(res.status).toBe(503);
    await res.body?.cancel();
    expect(await photoKey(id)).toBeNull();
    expect(await isStored(lost.keys[0]!)).toBe(true);
  });

  it("gives up on an upload that stalls", async () => {
    const { id, photo_link } = await newLog();
    const boundary = "stall";
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(ascii(`--${boundary}\r\ncontent-disposition: form-data; name="photo"; filename="a.jpg"\r\n\r\n`));
      },
    });
    const res = await call(
      new URL(photo_link).pathname,
      { method: "POST", body: stalled, headers: { origin, "content-type": `multipart/form-data; boundary=${boundary}` } },
      { UPLOAD_TIMEOUT_SECONDS: "1" },
    );
    expect(res.status).toBe(408);
    expect(await res.text()).toContain("That upload took too long. Try again on a better connection.");
    expect(await photoKey(id)).toBeNull();
  });

  it("refuses the link of a hidden or deleted log, and their photos answer 404", async () => {
    for (const change of [{ hidden: true }, { deleted_at: new Date().toISOString() }]) {
      const { id, photo_link } = await newLog();
      const res = await upload(photo_link, webp, "dinner.webp");
      expect(res.status).toBe(200);
      await res.body?.cancel();
      const key = (await photoKey(id))!;
      expect((await call(`/photos/${key}`)).headers.get("content-type")).toBe("image/webp");

      const patched = await rest(`/cook_logs?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ ...change, photo_key: null }) });
      expect(patched.status).toBe(200);
      const page = await call(new URL(photo_link).pathname);
      expect(page.status).toBe(410);
      await page.body?.cancel();

      await rest(`/cook_logs?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ photo_key: key }) });
      const photo = await call(`/photos/${key}`);
      expect(photo.status, JSON.stringify(change)).toBe(404);
      await photo.body?.cancel();
    }
  });

  it("fetches a photo from storage once and serves every later view from the cache", async () => {
    const { id, photo_link } = await newLog();
    const res = await upload(photo_link, png, "dinner.png");
    expect(res.status).toBe(200);
    await res.body?.cancel();
    const key = (await photoKey(id))!;

    const real = globalThis.fetch;
    const storageReads: string[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (url.pathname === `/storage/v1/object/photos/${key}` && method === "GET") storageReads.push(url.pathname);
      return real(input, init);
    });
    for (let view = 0; view < 5; view++) {
      const photo = await call(`/photos/${key}`);
      expect(photo.status).toBe(200);
      // Short for browsers and shared caches, so a photo the owner hides leaves them soon after.
      expect(photo.headers.get("cache-control")).toBe("public, max-age=300");
      expect(new Uint8Array(await photo.arrayBuffer())).toEqual(png);
    }
    spy.mockRestore();
    expect(storageReads).toHaveLength(1);
  });

  it("answers 404 for an unknown or malformed photo key", async () => {
    for (const path of ["/photos/0123456789abcdef0123456789abcdef.jpg", "/photos/..%2Fsecret.jpg", "/photos/x.svg", "/photos/recipes/zzz/cover.jpg"]) {
      const res = await call(path);
      expect(res.status, path).toBe(404);
      await res.body?.cancel();
    }
  });
});

describe("pages when the database is down", () => {
  it("answer the down words with 503, not a bare 500", async () => {
    const { id, photo_link } = await newLog();
    const down = { SUPABASE_URL: "http://127.0.0.1:9" };
    for (const path of [`/cooks/${id}`, new URL(photo_link).pathname, "/photos/0123456789abcdef0123456789abcdef.jpg"]) {
      const res = await call(path, {}, down);
      expect(res.status, path).toBe(503);
      expect(await res.text(), path).toContain(words.down);
    }
  });
});
