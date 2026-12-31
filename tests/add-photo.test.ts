import { env, exports } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { decodeJwt } from "jose";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { ApiError } from "../src/api/errors.ts";
import { readHosts } from "../src/config.ts";
import worker from "../src/index.ts";
import { decodeData } from "../src/api/routes/photos.ts";
import { storePhoto } from "../src/photos/store.ts";
import { fileKey, storageFetch } from "../src/storage.ts";
import { photoPlaces } from "../src/photos/places.ts";
import { concat, exifWithGps, fakeGps, intoJpeg, jpeg, png, resized } from "./fixtures/images.ts";

const fixture = inject("auth");
const [token, stranger, keeper, cooker] = fixture.addPhotoCooks as [string, string, string, string];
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
  for (const cook of [token, stranger, keeper, cooker]) {
    await fetch(`${env.SUPABASE_URL}/rest/v1/attachments?user_id=eq.${decodeJwt(cook).sub}`, { method: "DELETE", headers: service });
  }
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

const api = "http://api.localhost:8787";
const photoHost = "http://93.184.215.14";
const plate = `${photoHost}/plate.jpg`;
const notFetchable = "That link is not a photo sudo.food can fetch. Send the file, or ask for an upload link.";
const data = { data: btoa(String.fromCharCode(...jpeg)), content_type: "image/jpeg" };
const asked: string[] = [];
const web: Record<string, () => Response> = {
  [plate]: () => new Response(jpeg, { headers: { "content-type": "image/jpeg" } }),
  [`${photoHost}/to-metadata`]: () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }),
};

// The web a link reaches: the photo host's answers, and a refusal for anything else a link names.
beforeAll(() => {
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const host = new URL(url).hostname;
    if (url.startsWith(photoHost) || host === "169.254.169.254") {
      asked.push(url);
      return web[url]?.() ?? new Response("", { status: 404 });
    }
    return real(input, init);
  });
});
afterAll(() => vi.restoreAllMocks());

async function addPhoto(cook: string, body: unknown, overrides: Partial<Env> = {}) {
  const request = new Request(`${api}/photos`, {
    method: "POST",
    headers: { authorization: `Bearer ${cook}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const res = Object.keys(overrides).length === 0 ? await exports.default.fetch(request) : await worker.fetch(request, { ...env, ...overrides });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as any };
}

async function serviceCall(path: string, init: RequestInit = {}) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    ...init,
    headers: { ...service, "content-type": "application/json", prefer: "return=representation" },
  });
  expect(res.ok, await res.clone().text()).toBe(true);
  return res.json();
}

// A live recipe of the cook's, carbonara's 8 steps under a selfpub- id the setup's teardown removes.
async function liveRecipe(photos: string[] = [], library = false): Promise<string> {
  const id = `selfpub-add-photo-${Math.random().toString(16).slice(2, 10)}`;
  const carbonara = (await (await exports.default.fetch(new Request(`${api}/recipes/carbonara/versions/1`))).json()) as { body: object };
  await serviceCall("/recipes", { method: "POST", body: JSON.stringify({ id, title: id, author_id: caller.userId }) });
  await serviceCall("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: id, version: 1, body: { ...carbonara.body, title: id, total_minutes: 70 } }) });
  const published = await exports.default.fetch(
    new Request(`${api}/recipes/${id}/publication`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    }),
  );
  expect(published.status, await published.clone().text()).toBe(200);
  await serviceCall(`/recipes?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ attachment_ids: photos, ...(library && { written_by_cook: false }) }) });
  return id;
}

async function current(id: string) {
  const res = await exports.default.fetch(new Request(`${api}/recipes/${id}`, { headers: { authorization: `Bearer ${token}` } }));
  expect(res.status).toBe(200);
  return (await res.json()) as { version: number; attachment_ids: string[]; steps: { attachment_ids?: string[] }[]; photos: { step: number | null }[] };
}

// Photos already on a recipe or a cook, stored as an upload leaves them, by default under another
// account so they count against none of the cook's uploads today.
async function storedPhotos(count: number, owner = keeper): Promise<string[]> {
  const ids = Array.from({ length: count }, () => crypto.randomUUID());
  await serviceCall("/attachments", {
    method: "POST",
    body: JSON.stringify(ids.map((id) => ({ id, user_id: decodeJwt(owner).sub, status: "uploaded", content_type: "image/jpeg", bytes: jpeg.length, storage_key: fileKey(id) }))),
  });
  for (const id of ids) expect((await storageFetch(env, "PUT", fileKey(id), { headers: { "content-type": "image/jpeg" }, body: jpeg })).ok).toBe(true);
  return ids;
}

const rowsOf = async (cook: string) => (await serviceCall(`/attachments?user_id=eq.${decodeJwt(cook).sub}&select=id`)) as { id: string }[];

async function readable(id: string): Promise<number> {
  const res = await exports.default.fetch(new Request(`${api}/attachments/${id}/content`));
  await res.body?.cancel();
  return res.status;
}

describe("add_photo on a recipe", () => {
  it("another cook's recipe is refused", async () => {
    const recipe = await liveRecipe();
    const before = asked.length;
    const res = await addPhoto(stranger, { recipe_id: recipe, photos: [{ link: plate }, data], place: ["cover", "step:2"] });
    expect(res.status, res.text).toBe(404);
    expect(res.body).toMatchObject({ detail: "No recipe of yours has that id." });
    expect(await rowsOf(stranger)).toEqual([]);
    expect(asked.length).toBe(before);
  });

  it("a library recipe is refused", async () => {
    const recipe = await liveRecipe([], true);
    const rows = (await rowsOf(token)).length;
    const res = await addPhoto(token, { recipe_id: recipe, photos: [data], place: ["cover"] });
    expect(res.status, res.text).toBe(409);
    expect(res.body).toMatchObject({ detail: "A library recipe's photos are the owner's to change." });
    expect((await rowsOf(token)).length).toBe(rows);
  });

  it("a private link is refused, directly or through a redirect, and stores nothing", async () => {
    const recipe = await liveRecipe();
    const rows = (await rowsOf(token)).length;
    for (const link of ["http://169.254.169.254/latest/meta-data/", "http://localhost/", `${photoHost}/to-metadata`]) {
      const res = await addPhoto(token, { recipe_id: recipe, photos: [data, { link }], place: ["cover", "gallery"] });
      expect(res.status, link).toBe(422);
      expect(res.body, link).toMatchObject({ detail: notFetchable });
    }
    expect(asked).not.toContain("http://169.254.169.254/latest/meta-data/");
    expect((await rowsOf(token)).length).toBe(rows);
    expect(await current(recipe)).toMatchObject({ version: 1, attachment_ids: [] });
  });

  it("a step past the last is refused", async () => {
    const recipe = await liveRecipe();
    const res = await addPhoto(token, { recipe_id: recipe, photos: [data], place: ["step:99"] });
    expect(res.status, res.text).toBe(400);
    expect(res.body).toMatchObject({ detail: "Step 99 does not exist. This recipe has 8 steps." });
  });

  it("too much data is refused", async () => {
    const recipe = await liveRecipe();
    const max = 100;
    const sizes = [max, max, max, 1];
    const photos = sizes.map((size) => ({ data: btoa("x".repeat(size)), content_type: "image/jpeg" }));
    const res = await addPhoto(token, { recipe_id: recipe, photos, place: sizes.map(() => "gallery") }, { PHOTO_MAX_BYTES: String(max) });
    expect(res.status, res.text).toBe(413);
    expect(res.body).toMatchObject({ detail: "Send at most 3 photos as data in one call, or ask for an upload link." });
    const atLimit = await addPhoto(token, { recipe_id: recipe, photos: photos.slice(0, 3), confirm: false }, { PHOTO_MAX_BYTES: String(max) });
    expect(atLimit.status, atLimit.text).toBe(200);
  });

  it("add-photo: photos over 20 MB in one call are refused and nothing is stored", async () => {
    const recipe = await liveRecipe();
    const big = concat(jpeg, new Uint8Array(4.5 * 1024 * 1024 - jpeg.length));
    const links = Array.from({ length: 5 }, (_, i) => `${photoHost}/big-${i}.jpg`);
    for (const link of links) web[link] = () => new Response(big, { headers: { "content-type": "image/jpeg" } });
    const rows = (await rowsOf(token)).length;
    const res = await addPhoto(token, { recipe_id: recipe, photos: links.map((link) => ({ link })), place: links.map(() => "gallery") });
    expect(res.status, res.text).toBe(413);
    expect(res.body).toMatchObject({ detail: "This send is over 20 MB. Send fewer photos at once." });
    expect((await rowsOf(token)).length).toBe(rows);
    expect(await current(recipe)).toMatchObject({ version: 1, attachment_ids: [] });
  });

  it("a 3 MB photo as data decodes natively", async () => {
    const bytes = new Uint8Array(3 * 1024 * 1024).map((_, i) => (i * 7) % 256);
    let text = "";
    for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
    const sent = btoa(text);
    const started = performance.now();
    const decoded = decodeData(sent);
    const ms = performance.now() - started;
    expect(decoded).toEqual(bytes);
    // A per-byte decode takes 100 ms or more per MB; the native one a few ms for all 3 MB.
    expect(ms).toBeLessThan(60);

    const bad = await addPhoto(token, { recipe_id: await liveRecipe(), photos: [{ data: "not base64!", content_type: "image/jpeg" }], place: ["gallery"] });
    expect(bad.status, bad.text).toBe(400);
    expect(bad.body.detail).toContain("data is the file's bytes in base64.");
  });

  it("no photos is refused", async () => {
    const res = await addPhoto(token, { recipe_id: await liveRecipe(), photos: [] });
    expect(res.status, res.text).toBe(400);
    expect(res.body).toMatchObject({ detail: "Send at least one photo." });
  });

  it("confirm false stores nothing, even with place", async () => {
    const recipe = await liveRecipe();
    const [rows, fetched] = [(await rowsOf(token)).length, asked.length];

    const preview = await addPhoto(token, { recipe_id: recipe, photos: [{ link: plate }, data], place: ["cover", "step:2"], confirm: false });
    expect(preview.status, preview.text).toBe(200);
    expect(preview.body).toMatchObject({ confirm_needed: true, place: ["cover", "step:2"] });
    expect(preview.body.choices.map((choice: { place: string }) => choice.place)).toEqual(["cover", "gallery", ...Array.from({ length: 8 }, (_, i) => `step:${i + 1}`)]);
    expect(preview.body.choices[0]).toMatchObject({ label: "Cover", shows: photoPlaces.cover });
    expect(preview.body.choices[1]).toMatchObject({ label: "Gallery, on no step", shows: photoPlaces.gallery });
    expect(preview.body.choices[2].label).toMatch(/^Step 1 — ./);
    expect(preview.body.choices[2].shows).toBe(photoPlaces.step);

    const unplaced = await addPhoto(token, { recipe_id: recipe, photos: [{ link: plate }, data] });
    expect(unplaced.status, unplaced.text).toBe(200);
    expect(unplaced.body).toMatchObject({
      confirm_needed: true,
      place: ["gallery", "gallery"],
      message: "Ask the cook where each photo goes, then call add_photo again with place.",
    });

    const confirmed = await addPhoto(token, { recipe_id: recipe, photos: [data], confirm: true });
    expect(confirmed.status, confirmed.text).toBe(400);
    expect(confirmed.body).toMatchObject({ detail: "Send place for each photo." });

    expect((await rowsOf(token)).length).toBe(rows);
    expect(asked.length).toBe(fetched);
    expect(await current(recipe)).toMatchObject({ version: 1, attachment_ids: [] });
  });

  it("with place: each photo lands where named, a step photo readable by anyone", async () => {
    const recipe = await liveRecipe();
    const res = await addPhoto(token, { recipe_id: recipe, photos: [{ link: plate }, data, data], place: ["cover", "step:2", "step:2"] });
    expect(res.status, res.text).toBe(201);
    const ids = res.body.added.map((photo: { id: string }) => photo.id);
    expect(res.body.added.map((photo: { place: string }) => photo.place)).toEqual(["cover", "step:2", "step:2"]);
    expect(res.body.message).toBe("Cover: 1. Step 2: 2 photos. Gallery: none.");

    const after = await current(recipe);
    expect(after.version).toBe(2);
    expect(after.attachment_ids).toEqual(ids);
    expect(after.steps[1]!.attachment_ids).toEqual(ids.slice(1));
    expect(after.photos.map((photo) => photo.step)).toEqual([null, 2, 2]);
    for (const id of ids) expect(await readable(id), id).toBe(200);
  });

  it("a step photo shows on the recipe's page at once, though the edge kept the page", async () => {
    const recipe = await liveRecipe();
    const page = async () => {
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request(`${readHosts(env).site}/recipes/${recipe}`), env, ctx);
      await waitOnExecutionContext(ctx);
      return { res, markup: await res.text() };
    };
    await page();
    expect((await page()).res.headers.get("x-cache")).toBe("hit");

    const res = await addPhoto(token, { recipe_id: recipe, photos: [data], place: ["step:4"] });
    expect(res.status, res.text).toBe(201);
    const after = await page();

    expect(after.res.headers.get("x-cache")).toBeNull();
    expect(after.markup).toContain(`/attachments/${res.body.added[0].id}/content`);
    expect(after.res.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
  });

  it("cover and gallery only write no version", async () => {
    const old = await storedPhotos(1);
    const recipe = await liveRecipe(old);
    const res = await addPhoto(token, { recipe_id: recipe, photos: [data, { link: plate }], place: ["gallery", "cover"] });
    expect(res.status, res.text).toBe(201);
    const [gallery, cover] = res.body.added.map((photo: { id: string }) => photo.id);
    expect(res.body.message).toBe("Cover: 1. Gallery: 1 photo. Photo 1 is in the gallery, on no step.");
    expect(await current(recipe)).toMatchObject({ version: 1, attachment_ids: [cover, ...old, gallery] });
  });

  it("two covers: the first wins", async () => {
    const recipe = await liveRecipe();
    const res = await addPhoto(token, { recipe_id: recipe, photos: [data, data], place: ["cover", "cover"] });
    expect(res.status, res.text).toBe(201);
    const [first, second] = res.body.added.map((photo: { id: string }) => photo.id);
    expect(res.body.added.map((photo: { place: string }) => photo.place)).toEqual(["cover", "gallery"]);
    expect(res.body.message).toBe("Cover: 1. Gallery: 1 photo. Photo 2 was a second cover, so it is in the gallery, on no step.");
    expect((await current(recipe)).attachment_ids).toEqual([first, second]);
  });

  it("adding keeps every photo already there", async () => {
    const gallery = await storedPhotos(8);
    const recipe = await liveRecipe(gallery);
    const res = await addPhoto(token, { recipe_id: recipe, photos: [data], place: ["cover"] });
    expect(res.status, res.text).toBe(201);
    const [cover] = res.body.added.map((photo: { id: string }) => photo.id);
    expect((await current(recipe)).attachment_ids).toEqual([cover, ...gallery]);
    for (const id of [cover, ...gallery]) expect(await readable(id), id).toBe(200);
  });

  it("three calls at once keep every photo", async () => {
    const recipe = await liveRecipe();
    const places = ["gallery", "cover", "step:2"];
    const answers = await Promise.all(places.map((place) => addPhoto(token, { recipe_id: recipe, photos: [data], place: [place] })));
    for (const res of answers) expect(res.status, res.text).toBe(201);
    const [gallery, cover, step] = answers.map((res) => res.body.added[0].id as string);
    const after = await current(recipe);
    expect(after.attachment_ids[0]).toBe(cover);
    expect([...after.attachment_ids].sort()).toEqual([gallery, cover, step].sort());
    expect(after.steps[1]!.attachment_ids).toEqual([step]);
  });

  // A cook writes 10 drafts a day at level 0, and each change here is one: two authors share the rounds.
  // The list's change and the new version took the row and the author's write-limit lock in opposite orders.
  it("update_recipe's photo list and a new version at once do not deadlock", async () => {
    for (const author of [keeper, cooker]) {
      const held = await storedPhotos(2, author);
      const id = `selfpub-add-photo-${Math.random().toString(16).slice(2, 10)}`;
      await serviceCall("/recipes", { method: "POST", body: JSON.stringify({ id, title: id, author_id: decodeJwt(author).sub, attachment_ids: held }) });
      const carbonara = (await (await exports.default.fetch(new Request(`${api}/recipes/carbonara/versions/1`))).json()) as { body: object };
      await serviceCall("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: id, version: 1, body: { ...carbonara.body, title: id, total_minutes: 70 } }) });
      const send = async (method: string, path: string, body: unknown) => {
        const res = await exports.default.fetch(
          new Request(`${api}${path}`, { method, headers: { authorization: `Bearer ${author}`, "content-type": "application/json" }, body: JSON.stringify(body) }),
        );
        return { status: res.status, text: await res.text() };
      };
      const published = await send("POST", `/recipes/${id}/publication`, { confirm: true });
      expect(published.status, published.text).toBe(200);
      for (let round = 0; round < 4; round++) {
        const [photos, version] = await Promise.all([
          send("PATCH", `/recipes/${id}`, { attachment_ids: round % 2 === 0 ? [...held].reverse() : held }),
          send("PATCH", `/recipes/${id}`, { title: `${id} ${round}` }),
        ]);
        // A deadlock answers 503. The title's publish may still meet the list's change and answer 409,
        // which publish_own_recipe's unlocked read allows: a conflict to retry, not this test's.
        expect(photos.status, photos.text).toBe(200);
        expect([200, 409], version.text).toContain(version.status);
      }
    }
  });

  it("at the cap: refused before anything is fetched or stored", async () => {
    const held = Array.from({ length: 49 }, () => crypto.randomUUID());
    const recipe = await liveRecipe(held);
    const [rows, fetched] = [(await rowsOf(token)).length, asked.length];
    const res = await addPhoto(token, { recipe_id: recipe, photos: [{ link: plate }, data], place: ["gallery", "gallery"] });
    expect(res.status, res.text).toBe(422);
    expect(res.body).toMatchObject({ detail: "This recipe holds 50 photos." });
    expect((await rowsOf(token)).length).toBe(rows);
    expect(asked.length).toBe(fetched);
  });
});

describe("add_photo on a full step", () => {
  it("a full step says so before anything is fetched or stored", async () => {
    const id = await liveRecipe();
    const photos = await (await fetch(`${fixture.setupUrl}/attachments/${caller.userId}/10`, { method: "POST" })).json();
    const { steps } = await current(id);
    const change = new Request(`${api}/recipes/${id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ steps: steps.map((step, n) => (n === 3 ? { ...step, attachment_ids: photos } : step)) }),
    });
    const changed = await exports.default.fetch(change);
    expect(changed.status, await changed.clone().text()).toBe(200);
    const before = (await rowsOf(token)).length;
    asked.length = 0;
    for (const place of [["step:4"], ["cover", "step:4"]]) {
      const res = await addPhoto(token, { recipe_id: id, photos: place.map(() => ({ link: plate })), place });
      expect(res.status, res.text).toBe(422);
      expect(res.body.detail).toBe("Step 4 holds 10 photos already. Remove one first.");
    }
    expect(asked).toEqual([]);
    expect(await rowsOf(token)).toHaveLength(before);
  });
});

describe("add_photo on a cook", () => {
  const cookerId = decodeJwt(cooker).sub!;
  afterAll(() => serviceCall(`/cooks?user_id=eq.${cookerId}`, { method: "DELETE" }));

  async function asCooker(method: string, path: string, body?: unknown) {
    const res = await exports.default.fetch(
      new Request(`${api}${path}`, { method, headers: { authorization: `Bearer ${cooker}`, "content-type": "application/json" }, body: JSON.stringify(body) }),
    );
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) };
  }

  // A cook of carbonara's 8 steps.
  async function started(): Promise<string> {
    const id = crypto.randomUUID();
    const res = await asCooker("PUT", `/cooks/${id}`, { recipe_id: "carbonara", servings: 2 });
    expect(res.status, res.text).toBe(201);
    return id;
  }

  const observation = async (cook: string, id: string) => ((await serviceCall(`/observations?cook_id=eq.${cook}&id=eq.${id}&select=*`)) as object[])[0];
  const photosOfCook = async (cook: string) => ((await serviceCall(`/cooks?id=eq.${cook}&select=attachment_ids`)) as { attachment_ids: string[] }[])[0]!.attachment_ids;

  it("another cook's cook is refused", async () => {
    const cook = await started();
    const before = asked.length;
    const res = await addPhoto(stranger, { cook_id: cook, photos: [{ link: plate }, data], place: ["cook", "step:3"] });
    expect(res.status, res.text).toBe(404);
    expect(res.body).toMatchObject({ detail: `No cook '${cook}'.` });
    expect(await rowsOf(stranger)).toEqual([]);
    expect(asked.length).toBe(before);
    expect(await photosOfCook(cook)).toEqual([]);
  });

  it("one target only, and a recipe's places are refused on a cook", async () => {
    const cook = await started();
    const rows = (await rowsOf(cooker)).length;
    for (const body of [{ photos: [data], place: ["cook"] }, { recipe_id: await liveRecipe(), cook_id: cook, photos: [data], place: ["cook"] }]) {
      const res = await addPhoto(cooker, body);
      expect(res.status, res.text).toBe(400);
      expect(res.body.detail).toContain("Send recipe_id or cook_id, one of them.");
    }
    const cover = await addPhoto(cooker, { cook_id: cook, photos: [data], place: ["cover"] });
    expect(cover.status, cover.text).toBe(400);
    expect(cover.body).toMatchObject({ detail: "Each place is cook or step:N, such as step:2." });
    const past = await addPhoto(cooker, { cook_id: cook, photos: [data], place: ["step:99"] });
    expect(past.status, past.text).toBe(400);
    expect(past.body).toMatchObject({ detail: "Step 99 does not exist. This cook has 8 steps." });
    expect((await rowsOf(cooker)).length).toBe(rows);
  });

  it("an abandoned cook is refused", async () => {
    const cook = await started();
    expect((await asCooker("PATCH", `/cooks/${cook}`, { status: "abandoned" })).status).toBe(200);
    const rows = (await rowsOf(cooker)).length;
    const res = await addPhoto(cooker, { cook_id: cook, photos: [data], place: ["cook"] });
    expect(res.status, res.text).toBe(409);
    expect(res.body).toMatchObject({ detail: "An abandoned cook takes no photo." });
    expect((await rowsOf(cooker)).length).toBe(rows);
  });

  it("without place: the cook's choices, nothing stored", async () => {
    const cook = await started();
    const rows = (await rowsOf(cooker)).length;
    const res = await addPhoto(cooker, { cook_id: cook, photos: [data, data] });
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ confirm_needed: true, place: ["cook", "cook"], message: "Ask the cook where each photo goes, then call add_photo again with place." });
    expect(res.body.choices.map((choice: { place: string }) => choice.place)).toEqual(["cook", ...Array.from({ length: 8 }, (_, i) => `step:${i + 1}`)]);
    expect(res.body.choices[0]).toMatchObject({ label: "The cook", shows: photoPlaces.cook });
    expect(res.body.choices[3].label).toMatch(/^Step 3 — ./);
    expect(res.body.choices[3].shows).toBe(photoPlaces.observation);
    expect((await rowsOf(cooker)).length).toBe(rows);
  });

  it("a step photo is a new observation on that step, the checkpoint's untouched", async () => {
    const cook = await started();
    expect((await asCooker("PUT", `/cooks/${cook}/observations/checkpoint-3`, { step: 3, answer: "yes" })).status).toBe(201);
    const checkpoint = await observation(cook, "checkpoint-3");

    const res = await addPhoto(cooker, { cook_id: cook, photos: [data], place: ["step:3"] });
    expect(res.status, res.text).toBe(201);
    const [{ id }] = res.body.added;
    expect(res.body.added).toEqual([{ id, place: "step:3" }]);
    expect(res.body.message).toBe("The cook: none. Step 3: 1 observation photo.");

    expect(await observation(cook, `photo-${id}`)).toMatchObject({ step: 3, attachment_ids: [id], answer: null, note: null });
    expect(await observation(cook, "checkpoint-3")).toEqual(checkpoint);
    expect(await photosOfCook(cook)).toEqual([]);
  });

  it("the same photo twice is one observation", async () => {
    const cook = await started();
    const res = await addPhoto(cooker, { cook_id: cook, photos: [data], place: ["step:2"] });
    expect(res.status, res.text).toBe(201);
    const [{ id }] = res.body.added;
    const again = await asCooker("PUT", `/cooks/${cook}/observations/photo-${id}`, { step: 2, attachment_ids: [id] });
    expect(again.status, again.text).toBe(200);
    expect(again.body).toEqual(await observation(cook, `photo-${id}`));
    expect(await serviceCall(`/observations?cook_id=eq.${cook}&select=id`)).toEqual([{ id: `photo-${id}` }]);
  });

  it("cook: the photo joins the cook's own, and those there stay", async () => {
    const cook = await started();
    const [old] = await storedPhotos(1, cooker);
    expect((await asCooker("PATCH", `/cooks/${cook}`, { attachment_ids: [old] })).status).toBe(200);

    const res = await addPhoto(cooker, { cook_id: cook, photos: [data, data], place: ["cook", "step:2"] });
    expect(res.status, res.text).toBe(201);
    const [onCook, onStep] = res.body.added.map((photo: { id: string }) => photo.id);
    expect(res.body.message).toBe("The cook: 1 photo. Step 2: 1 observation photo.");
    expect(await photosOfCook(cook)).toEqual([old, onCook]);
    expect(await observation(cook, `photo-${onStep}`)).toMatchObject({ step: 2, attachment_ids: [onStep] });
  });

  it("three calls at once keep every photo", async () => {
    const cook = await started();
    const answers = await Promise.all([1, 2, 3].map(() => addPhoto(cooker, { cook_id: cook, photos: [data], place: ["cook"] })));
    for (const res of answers) expect(res.status, res.text).toBe(201);
    const ids = answers.map((res) => res.body.added[0].id as string);
    expect([...(await photosOfCook(cook))].sort()).toEqual(ids.sort());
  });

  it("at 50: refused before anything is fetched or stored", async () => {
    const cook = await started();
    const [old] = await storedPhotos(1, cooker);
    await serviceCall(`/cooks?id=eq.${cook}`, { method: "PATCH", body: JSON.stringify({ attachment_ids: Array.from({ length: 50 }, () => old) }) });
    const [rows, fetched] = [(await rowsOf(cooker)).length, asked.length];
    const res = await addPhoto(cooker, { cook_id: cook, photos: [{ link: plate }], place: ["cook"] });
    expect(res.status, res.text).toBe(422);
    expect(res.body).toMatchObject({ detail: "This cook holds 50 photos already." });
    expect((await rowsOf(cooker)).length).toBe(rows);
    expect(asked.length).toBe(fetched);
  });
});

// Surface: uploads; authentication. A technique takes photos on the terms update_technique's
// attachment_ids takes them: the author's own draft only. Each change of a draft counts against the
// author's 10 a day, so the author is the account no other case here writes with.
describe("add_photo on a technique", () => {
  const author = stranger;
  afterAll(() => serviceCall(`/techniques?author_id=eq.${decodeJwt(author).sub}`, { method: "DELETE" }));
  const pngData = { data: btoa(String.fromCharCode(...png)), content_type: "image/png" };
  let shared: { id: string; uuid: string };

  async function asCook(cook: string, method: string, path: string, body?: unknown) {
    const res = await exports.default.fetch(
      new Request(`${api}${path}`, { method, headers: { authorization: `Bearer ${cook}`, "content-type": "application/json" }, body: JSON.stringify(body) }),
    );
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) };
  }

  async function draft(): Promise<{ id: string; uuid: string }> {
    const res = await asCook(author, "POST", "/techniques", { name: `Photo sear ${crypto.randomUUID()}`, principle: "A dry surface browns.", heats: true });
    expect(res.status, res.text).toBe(201);
    return res.body;
  }

  beforeAll(async () => {
    shared = await draft();
  });

  const photosOfTechnique = async (id: string) => ((await serviceCall(`/techniques?id=eq.${id}&select=attachment_ids`)) as { attachment_ids: string[] }[])[0]!.attachment_ids;

  it("another cook's draft, or a published technique, is refused as update_technique refuses it, and nothing is stored", async () => {
    for (const [cook, technique] of [[token, shared.id], [token, shared.uuid], [author, "sear"]] as const) {
      const [rows, fetched] = [(await rowsOf(cook)).length, asked.length];
      const changed = await asCook(cook, "PATCH", `/techniques/${technique}`, { attachment_ids: [] });
      const res = await addPhoto(cook, { technique_id: technique, photos: [{ link: plate }, pngData], place: ["technique", "technique"] });
      expect(changed.status, changed.text).toBeGreaterThanOrEqual(400);
      expect([res.status, res.body.detail], res.text).toEqual([changed.status, changed.body.detail]);
      expect((await rowsOf(cook)).length).toBe(rows);
      expect(asked.length).toBe(fetched);
    }
    expect(await photosOfTechnique(shared.id)).toEqual([]);
  });

  it("one target only, named among the three", async () => {
    const rows = (await rowsOf(author)).length;
    for (const other of [{ recipe_id: "carbonara" }, { cook_id: crypto.randomUUID() }]) {
      const res = await addPhoto(author, { technique_id: shared.id, ...other, photos: [pngData], place: ["technique"] });
      expect(res.status, res.text).toBe(400);
      for (const name of ["recipe_id", "cook_id", "technique_id"]) expect(res.body.detail).toContain(name);
    }
    expect((await rowsOf(author)).length).toBe(rows);
    expect(await photosOfTechnique(shared.id)).toEqual([]);
  });

  it("offers only the technique as a place, and refuses a recipe's or a cook's", async () => {
    const rows = (await rowsOf(author)).length;
    const res = await addPhoto(author, { technique_id: shared.id, photos: [pngData] });
    expect(res.status, res.text).toBe(200);
    expect(res.body).toEqual({
      confirm_needed: true,
      message: "Ask the cook where each photo goes, then call add_photo again with place.",
      choices: [{ place: "technique", label: "The technique", shows: photoPlaces.technique }],
      place: ["technique"],
    });
    for (const place of ["cover", "gallery", "cook", "step:1"]) {
      const refused = await addPhoto(author, { technique_id: shared.id, photos: [pngData], place: [place] });
      expect(refused.status, refused.text).toBe(400);
      expect(refused.body).toMatchObject({ detail: "Each place is technique." });
    }
    expect((await rowsOf(author)).length).toBe(rows);
  });

  it("upload_link is refused: the upload page places photos on a recipe or a cook", async () => {
    const res = await addPhoto(author, { technique_id: shared.id, upload_link: true });
    expect(res.status, res.text).toBe(400);
    expect(res.body).toMatchObject({ detail: "upload_link is for a recipe or a cook. Send a technique's photos as link or data." });
  });

  it("the author's photo joins the draft's, those there stay, and the technique shows it", async () => {
    const { id } = await draft();
    const [old] = await storedPhotos(1, author);
    expect((await asCook(author, "PATCH", `/techniques/${id}`, { attachment_ids: [old] })).status).toBe(200);

    const res = await addPhoto(author, { technique_id: id, photos: [pngData, { link: plate }], place: ["technique", "technique"] });
    expect(res.status, res.text).toBe(201);
    const added = res.body.added.map((photo: { id: string }) => photo.id);
    expect(res.body).toEqual({ added: added.map((each: string) => ({ id: each, place: "technique" })), message: "The technique: 2 photos." });
    expect(await photosOfTechnique(id)).toEqual([old, ...added]);
    const shown = await asCook(author, "GET", `/techniques/${id}?expand=attachments`);
    expect(shown.body.attachments.map((each: { id: string }) => each.id)).toEqual([old, ...added]);
    const [stored] = (await serviceCall(`/attachments?id=eq.${added[0]}&select=status,content_type`)) as object[];
    expect(stored).toEqual({ status: "uploaded", content_type: "image/png" });
  });

  it("three calls at once keep every photo", async () => {
    const { id } = await draft();
    const answers = await Promise.all([1, 2, 3].map(() => addPhoto(author, { technique_id: id, photos: [pngData], place: ["technique"] })));
    for (const res of answers) expect(res.status, res.text).toBe(201);
    expect([...(await photosOfTechnique(id))].sort()).toEqual(answers.map((res) => res.body.added[0].id as string).sort());
  });

  it("at 50: refused before anything is fetched or stored", async () => {
    const [old] = await storedPhotos(1, author);
    await serviceCall(`/techniques?id=eq.${shared.id}`, { method: "PATCH", body: JSON.stringify({ attachment_ids: Array.from({ length: 50 }, () => old) }) });
    const [rows, fetched] = [(await rowsOf(author)).length, asked.length];
    const res = await addPhoto(author, { technique_id: shared.id, photos: [{ link: plate }], place: ["technique"] });
    expect(res.status, res.text).toBe(422);
    expect(res.body).toMatchObject({ detail: "This technique holds 50 photos." });
    expect((await rowsOf(author)).length).toBe(rows);
    expect(asked.length).toBe(fetched);
  });
});
