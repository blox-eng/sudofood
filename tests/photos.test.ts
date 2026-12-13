import { env } from "cloudflare:workers";
import { decodeJwt } from "jose";
import { afterAll, describe, expect, inject, it } from "vitest";
import worker from "../src/index.ts";
import { photoLink, photoLinkMs } from "../src/photos/link.ts";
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
  resized,
  riff,
  startOfScan,
  vp8x,
  webp,
  webpChunk,
  webpImageChunk,
  xmpSegment,
} from "./fixtures/images.ts";

const ascii = (text: string) => new TextEncoder().encode(text);
const latin1 = (data: Uint8Array) => new TextDecoder("latin1").decode(data);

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

describe("reading a photo's dimensions from its headers", () => {
  it("reads JPEG, PNG and WebP sizes without decoding", () => {
    for (const image of [jpeg, png, webp]) {
      expect(stripMetadata(resized(image, 6000, 4000))).toMatchObject({ width: 6000, height: 4000 });
    }
  });

  it("takes the larger of a WebP canvas and its image", () => {
    const canvas = webpChunk("VP8X", Uint8Array.of(0, 0, 0, 0, 0xff, 0xff, 0, 0x01, 0, 0));
    expect(stripMetadata(riff(canvas, webpImageChunk))).toMatchObject({ width: 65536, height: 2 });
  });

  it("refuses a JPEG frame whose height comes later, so no size hides", () => {
    expect(stripMetadata(resized(jpeg, 2, 0))).toBeUndefined();
  });
});

const fixture = inject("auth");
const cookJ = decodeJwt(fixture.cookJ).sub!;
const origin = "http://localhost:8787";
const service = { apikey: fixture.secretKey };
// Cloudflare's documented test secret that fails every token, and the dummy token its test keys take.
const alwaysFail = "2x0000000000000000000000000000000AA";
const dummyToken = "XXXX.DUMMY.TOKEN.XXXX";
const words = {
  expired: "This photo link expired. Ask your assistant for a new one.",
  person: "Confirm you&#39;re a person, then send again.",
  used: "This photo link was already used. Ask your assistant for a new one.",
};

const call = (path: string, init: RequestInit = {}, overrides: Partial<Env> = {}) =>
  worker.fetch(new Request(new URL(path, origin), { redirect: "manual", ...init }), { ...env, ...overrides });

async function started(): Promise<string> {
  const id = crypto.randomUUID();
  const res = await call(`http://api.localhost:8787/cooks/${id}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${fixture.cookJ}`, "content-type": "application/json" },
    body: JSON.stringify({ recipe_id: "carbonara", servings: 2 }),
  });
  expect(res.status, await res.text()).toBe(201);
  return id;
}

const pathOf = async (cookId: string, now?: number) => new URL((await photoLink(env, cookId, now)).url).pathname;

function send(path: string, fields: { photo?: Uint8Array; token?: string } = {}, { from = origin, overrides = {} as Partial<Env> } = {}) {
  const form = new FormData();
  if (fields.photo) form.set("photo", new File([fields.photo], "plate.jpg", { type: "image/jpeg" }));
  if (fields.token !== undefined) form.set("cf-turnstile-response", fields.token);
  return call(path, { method: "POST", headers: { origin: from }, body: form }, overrides);
}

async function filesOfJ(): Promise<{ id: string; status: string }[]> {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/attachments?user_id=eq.${cookJ}&select=id,status`, { headers: service });
  return (await res.json()) as { id: string; status: string }[];
}

async function attachmentIds(cookId: string): Promise<string[]> {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/cooks?id=eq.${cookId}&select=attachment_ids`, { headers: service });
  return ((await res.json()) as { attachment_ids: string[] }[])[0]!.attachment_ids;
}

afterAll(async () => {
  for (const table of ["cooks", "attachments"]) {
    await fetch(`${env.SUPABASE_URL}/rest/v1/${table}?user_id=eq.${cookJ}`, { method: "DELETE", headers: service });
  }
});

describe("the photo link page", () => {
  it("refuses an upload without Turnstile, from another site, or through a link changed to name another cook", async () => {
    const cook = await started();
    const other = await started();
    const path = await pathOf(cook);

    for (const res of [await send(path, { photo: jpeg }), await send(path, { photo: jpeg, token: dummyToken }, { overrides: { TURNSTILE_SECRET: alwaysFail } })]) {
      expect(res.status).toBe(400);
      expect(await res.text()).toContain(words.person);
    }
    expect((await send(path, { photo: jpeg, token: dummyToken }, { from: "https://evil.example" })).status).toBe(403);
    const forged = path.replace(cook, other);
    const res = await send(forged, { photo: jpeg, token: dummyToken });
    expect(res.status).toBe(410);
    expect(await res.text()).toContain(words.expired);

    expect(await filesOfJ()).toEqual([]);
    expect(await attachmentIds(cook)).toEqual([]);
    expect(await attachmentIds(other)).toEqual([]);
  });

  it("shows the expired text for a link older than 24 hours", async () => {
    const res = await call(await pathOf(await started(), Date.now() - photoLinkMs - 1000));
    expect(res.status).toBe(410);
    expect(await res.text()).toContain(words.expired);
  });

  it("uploads a photo that its cook's user owns, linked to that cook only, without its GPS data", async () => {
    const cook = await started();
    const other = await started();
    const path = await pathOf(cook);
    const page = await call(path);
    expect(page.status).toBe(200);
    expect(await page.text()).toMatch(/<form method="post" enctype="multipart\/form-data">[\s\S]*data-action="photo"/);

    const res = await send(path, { photo: intoJpeg(jpeg, exifWithGps()), token: dummyToken });
    expect(res.status, await res.text()).toBe(200);

    const files = await filesOfJ();
    expect(files).toEqual([{ id: expect.any(String), status: "uploaded" }]);
    expect(await attachmentIds(cook)).toEqual([files[0]!.id]);
    expect(await attachmentIds(other)).toEqual([]);
    const read = await call(`http://api.localhost:8787/attachments/${files[0]!.id}/content`, { headers: { authorization: `Bearer ${fixture.cookJ}` } });
    expect(read.status).toBe(200);
    const served = new Uint8Array(await read.arrayBuffer());
    expect(new TextDecoder("latin1").decode(served)).not.toContain(fakeGps);
  });

  it("is given to the cook's own assistant only, by get_photo_link", async () => {
    const cook = await started();
    const own = await call(`http://api.localhost:8787/cooks/${cook}/photo-link`, { headers: { authorization: `Bearer ${fixture.cookJ}` } });
    expect(own.status).toBe(200);
    const { url, expires_at } = (await own.json()) as { url: string; expires_at: string };
    expect(new URL(url).pathname).toMatch(new RegExp(`^/photos/add/${cook}\\.`));
    expect(Date.parse(expires_at) - Date.now()).toBeGreaterThan(photoLinkMs - 60_000);
    expect((await call(url.replace(origin, ""))).status).toBe(200);

    expect((await call(`http://api.localhost:8787/cooks/${cook}/photo-link`, { headers: { authorization: `Bearer ${fixture.cookB}` } })).status).toBe(404);
    expect((await call(`http://api.localhost:8787/cooks/${cook}/photo-link`)).status).toBe(401);
  });

  it("adds nothing to a cook the owner hid, and get_photo_link answers 404 for it", async () => {
    const cook = await started();
    const path = await pathOf(cook);
    const before = await filesOfJ();
    const hide = await fetch(`${env.SUPABASE_URL}/rest/v1/cooks?id=eq.${cook}`, {
      method: "PATCH",
      headers: { ...service, "content-type": "application/json" },
      body: JSON.stringify({ hidden: true }),
    });
    expect(hide.ok).toBe(true);

    for (const res of [await call(path), await send(path, { photo: jpeg, token: dummyToken })]) {
      expect(res.status).toBe(410);
      expect(await res.text()).toContain(words.expired);
    }
    expect(await attachmentIds(cook)).toEqual([]);
    expect(await filesOfJ()).toEqual(before);
    expect((await call(`http://api.localhost:8787/cooks/${cook}/photo-link`, { headers: { authorization: `Bearer ${fixture.cookJ}` } })).status).toBe(404);
  });

  it("adds one photo per link: a second upload answers 410 and adds nothing", async () => {
    const cook = await started();
    const path = await pathOf(cook);
    const before = await filesOfJ();
    expect((await send(path, { photo: jpeg, token: dummyToken })).status).toBe(200);

    for (const res of [await send(path, { photo: png, token: dummyToken }), await call(path)]) {
      expect(res.status).toBe(410);
      expect(await res.text()).toContain(words.used);
    }
    expect(await attachmentIds(cook)).toHaveLength(1);
    expect(await filesOfJ()).toHaveLength(before.length + 1);
  });

  it("spends every older link of the cook when a newer one adds a photo (410)", async () => {
    const cook = await started();
    const older = await pathOf(cook, Date.now() - 60 * 60 * 1000);
    expect((await send(await pathOf(cook), { photo: jpeg, token: dummyToken })).status).toBe(200);

    for (const res of [await send(older, { photo: png, token: dummyToken }), await call(older)]) {
      expect(res.status).toBe(410);
      expect(await res.text()).toContain(words.used);
    }
    expect(await attachmentIds(cook)).toHaveLength(1);
  });

  it("is not spent by a refused photo, and removes the pending file the refusal left", async () => {
    const cook = await started();
    const path = await pathOf(cook);
    const before = await filesOfJ();
    expect((await send(path, { photo: new TextEncoder().encode("not a photo"), token: dummyToken })).status).toBe(422);
    expect(await filesOfJ()).toEqual(before);

    expect((await send(path, { photo: jpeg, token: dummyToken })).status).toBe(200);
    const added = (await filesOfJ()).filter((file) => !before.some((old) => old.id === file.id));
    expect(added).toEqual([{ id: expect.any(String), status: "uploaded" }]);
    expect(await attachmentIds(cook)).toEqual([added[0]!.id]);
  });

  it("leaves the old /photos/<key> path answering 404", async () => {
    expect((await call(`/photos/${"ab".repeat(16)}.jpg`)).status).toBe(404);
  });
});
