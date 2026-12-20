import { env } from "cloudflare:workers";
import { decodeJwt } from "jose";
import { afterAll, describe, expect, inject, it } from "vitest";
import { ApiError } from "../src/api/errors.ts";
import { storePhoto } from "../src/photos/store.ts";
import { fileKey, storageFetch } from "../src/storage.ts";
import { concat, exifWithGps, fakeGps, intoJpeg, jpeg, png, resized } from "./fixtures/images.ts";

const fixture = inject("auth");
const [token] = fixture.addPhotoCooks as [string];
const caller = { userId: decodeJwt(token).sub!, token };
const service = { apikey: env.SUPABASE_SECRET_KEY, authorization: `Bearer ${env.SUPABASE_SECRET_KEY}` };
const photoMessage = "Photos must be JPEG, PNG or WebP under 5 MB.";
const tooLarge = "Photos must be at most 8,000 pixels on a side and 40 megapixels.";
const hasText = (data: Uint8Array, text: string) => new TextDecoder("latin1").decode(data).includes(text);

async function rows(): Promise<{ id: string; status: string; content_type: string; bytes: number }[]> {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/attachments?user_id=eq.${caller.userId}&select=id,status,content_type,bytes`, { headers: service });
  expect(res.ok).toBe(true);
  return res.json();
}

async function refusal(bytes: Uint8Array, contentType: string): Promise<ApiError> {
  const err = await storePhoto(env, caller, bytes, contentType).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(err).toBeInstanceOf(ApiError);
  return err as ApiError;
}

afterAll(async () => {
  await fetch(`${env.SUPABASE_URL}/rest/v1/attachments?user_id=eq.${caller.userId}`, { method: "DELETE", headers: service });
});

describe("storePhoto", () => {
  it("store refuses what confirm refuses", async () => {
    const html = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");
    expect(await refusal(html, "image/jpeg")).toMatchObject({ status: 422, slug: "not-an-image", message: photoMessage });
    expect(await refusal(resized(png, 8001, 10), "image/png")).toMatchObject({ status: 422, slug: "image-too-large", message: tooLarge });
    const oversized = concat(jpeg, new Uint8Array(Number(env.PHOTO_MAX_BYTES) + 1 - jpeg.length));
    expect(await refusal(oversized, "image/jpeg")).toMatchObject({ status: 422, slug: "too-large", message: photoMessage });
    expect(await rows()).toEqual([]);
  });

  it("store keeps a JPEG and strips its GPS", async () => {
    const gpsJpeg = intoJpeg(jpeg, exifWithGps());
    expect(hasText(gpsJpeg, fakeGps)).toBe(true);

    const { id } = await storePhoto(env, caller, gpsJpeg, "image/jpeg");

    const stored = await storageFetch(env, "GET", fileKey(id));
    expect(stored.status).toBe(200);
    const file = new Uint8Array(await stored.arrayBuffer());
    expect(hasText(file, fakeGps)).toBe(false);
    expect(await rows()).toEqual([{ id, status: "uploaded", content_type: "image/jpeg", bytes: file.length }]);
  });
});
