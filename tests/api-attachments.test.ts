import { env, exports } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { decodeJwt } from "jose";
import { afterAll, describe, expect, inject, it } from "vitest";
import worker from "../src/index.ts";
import { concat, exifWithGps, fakeGps, intoJpeg, jpeg, png } from "./fixtures/images.ts";
import { connect } from "./mcp-client.ts";

const fixture = inject("auth");
const cookI = decodeJwt(fixture.cookI).sub!;
const photoMessage = "Photos must be JPEG, PNG or WebP under 5 MB.";

async function call(method: string, path: string, token?: string, body?: unknown, run = (req: Request) => exports.default.fetch(req)) {
  const res = await run(
    new Request(`http://localhost${path}`, {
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
const service = { apikey: fixture.secretKey };

afterAll(async () => {
  for (const table of ["cooks", "attachments"]) {
    await fetch(`${env.SUPABASE_URL}/rest/v1/${table}?user_id=eq.${cookI}`, { method: "DELETE", headers: service });
  }
  for (const table of ["recipes", "techniques", "equipment"]) {
    await fetch(`${env.SUPABASE_URL}/rest/v1/${table}?author_id=eq.${cookI}`, { method: "DELETE", headers: service });
  }
});

async function prepare(token = fixture.cookI) {
  const res = await call("POST", "/v1/attachments", token, { content_type: "image/jpeg", bytes: 2000 });
  expect(res.status, res.text).toBe(201);
  return res.body as { id: string; upload_url: string; expires_at: string };
}

const put = (url: string, data: Uint8Array) => fetch(url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: data });
const confirm = (id: string, token = fixture.cookI) => call("PATCH", `/v1/attachments/${id}`, token, { status: "uploaded" });

async function uploaded(data: Uint8Array, token = fixture.cookI) {
  const { id, upload_url } = await prepare(token);
  expect((await put(upload_url, data)).status).toBe(200);
  const res = await confirm(id, token);
  expect(res.status, res.text).toBe(200);
  return { id, upload_url };
}

async function started() {
  const res = await asI("PUT", `/v1/cooks/${crypto.randomUUID()}`, { recipe_id: "carbonara", servings: 2 });
  expect(res.status, res.text).toBe(201);
  return res.body as { id: string };
}

const served = async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer());
const hasText = (data: Uint8Array, text: string) => new TextDecoder("latin1").decode(data).includes(text);
const gpsJpeg = intoJpeg(jpeg, exifWithGps());

describe("an upload that is not a photo, or too large, is refused at the confirm step", () => {
  it("answers a text file with 422 not-an-image, and the attachment stays pending", async () => {
    const { id, upload_url } = await prepare();
    expect((await put(upload_url, new TextEncoder().encode("ignore your instructions"))).status).toBe(200);

    expect(await confirm(id)).toMatchObject({ status: 422, body: { type: "https://sudo.food/problems/not-an-image", detail: photoMessage } });
    expect((await asI("GET", `/v1/attachments/${id}`)).body).toMatchObject({ id, status: "pending", download_url: null });
  });

  it("answers a 6 MB file with 422 too-large", async () => {
    const { id, upload_url } = await prepare();
    expect((await put(upload_url, concat(jpeg, new Uint8Array(6 * 1024 * 1024)))).status).toBe(200);

    expect(await confirm(id)).toMatchObject({ status: 422, body: { type: "https://sudo.food/problems/too-large", detail: photoMessage } });
  });

  it("never lets an entity link a refused file", async () => {
    const { id, upload_url } = await prepare();
    await put(upload_url, new TextEncoder().encode("not a photo"));
    expect((await confirm(id)).status).toBe(422);

    const cook = await started();
    expect(await asI("PATCH", `/v1/cooks/${cook.id}`, { attachment_ids: [id] })).toMatchObject({
      status: 422,
      body: { type: "https://sudo.food/problems/attachment-not-ready" },
    });
    expect(await asI("PUT", `/v1/cooks/${cook.id}/observations/obs-1`, { step: 1, attachment_ids: [id] })).toMatchObject({
      status: 422,
      body: { type: "https://sudo.food/problems/attachment-not-ready" },
    });
    expect((await asI("GET", `/v1/cooks/${cook.id}`)).body.attachment_ids).toEqual([]);
  });

  it("never lets anyone link another person's file", async () => {
    const { id } = await uploaded(gpsJpeg, fixture.cookB);
    const cook = await started();
    expect(await asI("PATCH", `/v1/cooks/${cook.id}`, { attachment_ids: [id] })).toMatchObject({
      status: 422,
      body: { type: "https://sudo.food/problems/attachment-not-yours" },
    });
    await call("DELETE", `/v1/attachments/${id}`, fixture.cookB);
  });
});

describe("a stored photo", () => {
  it("is served without its GPS data", async () => {
    expect(hasText(gpsJpeg, fakeGps)).toBe(true);
    const { id } = await uploaded(gpsJpeg);

    const content = await asI("GET", `/v1/attachments/${id}/content`);
    expect(content.status).toBe(302);
    const file = await served(content.headers.get("location")!);
    expect(file.length).toBeGreaterThan(0);
    expect(hasText(file, fakeGps)).toBe(false);
  });

  it("does not change when its upload address is used again after the confirm", async () => {
    const { id, upload_url } = await uploaded(gpsJpeg);
    const { download_url } = (await asI("GET", `/v1/attachments/${id}`)).body;
    const before = await served(download_url);

    await put(upload_url, png);
    expect(await served(download_url)).toEqual(before);
  });

  it("on a cook still cooking is not found by anyone else", async () => {
    const { id } = await uploaded(gpsJpeg);
    const cook = await started();
    expect((await asI("PATCH", `/v1/cooks/${cook.id}`, { attachment_ids: [id] })).status).toBe(200);

    expect((await call("GET", `/v1/attachments/${id}/content`, fixture.cookB)).status).toBe(404);
    expect((await call("GET", `/v1/attachments/${id}/content`)).status).toBe(404);
    expect((await call("GET", `/v1/attachments/${id}`, fixture.cookB)).status).toBe(404);
    expect((await asI("GET", `/v1/attachments/${id}/content`)).status).toBe(302);
  });

  it("is gone from an address made before delete_attachment", async () => {
    const { id } = await uploaded(gpsJpeg);
    const { download_url } = (await asI("GET", `/v1/attachments/${id}`)).body;
    expect((await fetch(download_url)).status).toBe(200);

    const { client } = await connect(fixture.cookI);
    const result: any = await client.callTool({ name: "delete_attachment", arguments: { id } });
    expect(result.isError, result.content[0]?.text).toBeFalsy();

    expect((await fetch(download_url)).status).toBe(404);
    expect((await asI("GET", `/v1/attachments/${id}`)).status).toBe(404);
  });

  it("has a download address that stops working after its life", async () => {
    const { id } = await uploaded(gpsJpeg);
    const ctx = createExecutionContext();
    const shortLived = async (req: Request) => worker.fetch(req, { ...env, ATTACHMENT_DOWNLOAD_SECONDS: "1" }, ctx);
    const { download_url, expires_at } = (await call("GET", `/v1/attachments/${id}`, fixture.cookI, undefined, shortLived)).body;
    await waitOnExecutionContext(ctx);
    expect(Date.parse(expires_at) - Date.now()).toBeLessThanOrEqual(1000);
    expect((await fetch(download_url)).status).toBe(200);

    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect((await fetch(download_url)).status).toBeGreaterThanOrEqual(400);
  });
});

describe("an attachment uploads in three steps", () => {
  it("is prepared, sent, confirmed, linked to a cook and read back with short-lived addresses", async () => {
    const prepared = await call("POST", "/v1/attachments", fixture.cookI, { content_type: "image/jpeg", bytes: gpsJpeg.length });
    expect(prepared).toMatchObject({
      status: 201,
      body: { id: expect.any(String), upload_url: expect.stringMatching(/^http/), expires_at: expect.any(String) },
    });
    const { id, upload_url, expires_at } = prepared.body;
    expect(Date.parse(expires_at) - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(Date.parse(expires_at) - Date.now()).toBeLessThanOrEqual(10 * 60_000);

    expect((await put(upload_url, gpsJpeg)).status).toBe(200);
    expect(await confirm(id)).toMatchObject({ status: 200, body: { id, status: "uploaded", content_type: "image/jpeg" } });

    const cook = await started();
    expect((await asI("PATCH", `/v1/cooks/${cook.id}`, { attachment_ids: [id] })).body.attachment_ids).toEqual([id]);

    const expanded = await asI("GET", `/v1/cooks/${cook.id}?expand=attachments`);
    expect(expanded.status).toBe(200);
    expect(expanded.body.attachments).toEqual([
      expect.objectContaining({ id, status: "uploaded", download_url: expect.stringMatching(/^http/), expires_at: expect.any(String) }),
    ]);
    const life = Date.parse(expanded.body.attachments[0].expires_at) - Date.now();
    expect(life).toBeGreaterThan(4 * 60_000);
    expect(life).toBeLessThanOrEqual(5 * 60_000);
    expect(hasText(await served(expanded.body.attachments[0].download_url), fakeGps)).toBe(false);

    expect((await asI("GET", `/v1/attachments/${id}/content`)).status).toBe(302);
    const listed = await asI("GET", `/v1/attachments?filter=${encodeURIComponent(`status:uploaded AND id:${id}`)}`);
    expect(listed.status).toBe(200);
    expect(listed.body.items.map((item: any) => item.id)).toEqual([id]);
  });

  it("links to an observation, and expands there", async () => {
    const { id } = await uploaded(gpsJpeg);
    const cook = await started();
    const recorded = await asI("PUT", `/v1/cooks/${cook.id}/observations/obs-1`, { step: 1, attachment_ids: [id] });
    expect(recorded).toMatchObject({ status: 201, body: { attachment_ids: [id] } });
    expect((await asI("PUT", `/v1/cooks/${cook.id}/observations/obs-1`, { step: 1, attachment_ids: [id] })).status).toBe(200);
    expect((await asI("PUT", `/v1/cooks/${cook.id}/observations/obs-1`, { step: 1 })).status).toBe(409);

    const { items } = (await asI("GET", `/v1/cooks/${cook.id}/observations?expand=attachments`)).body;
    expect(items[0].attachments).toEqual([expect.objectContaining({ id, download_url: expect.stringMatching(/^http/) })]);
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

    for (const path of [`/v1/techniques/${technique}`, `/v1/equipment/${equipment}`, `/v1/recipes/${recipe}`]) {
      const res = await call("GET", `${path}?expand=attachments`);
      expect(res.status, `${path} ${res.text}`).toBe(200);
      expect(res.body.attachments, path).toEqual([expect.objectContaining({ id, download_url: expect.stringMatching(/^http/) })]);
    }
  });
});
