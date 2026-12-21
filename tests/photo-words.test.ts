import { env, exports } from "cloudflare:workers";
import { decodeJwt } from "jose";
import { afterAll, expect, inject, it } from "vitest";
import { listRule, photoPlaces } from "../src/photos/places.ts";
import { jpeg } from "./fixtures/images.ts";

const fixture = inject("auth");
const [author, cook] = fixture.photoPlaceCooks as [string, string];
const api = "http://api.localhost:8787";

async function send(token: string | undefined, method: string, path: string, body?: unknown) {
  const res = await exports.default.fetch(
    new Request(`${api}${path}`, {
      method,
      headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as any };
}

async function uploaded(token: string): Promise<string> {
  const prepared = await send(token, "POST", "/attachments", { content_type: "image/jpeg", bytes: jpeg.length });
  expect(prepared.status, prepared.text).toBe(201);
  expect((await fetch(prepared.body.upload_url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: jpeg })).status).toBe(200);
  const confirmed = await send(token, "PATCH", `/attachments/${prepared.body.id}`, { status: "uploaded" });
  expect(confirmed.status, confirmed.text).toBe(200);
  return prepared.body.id;
}

afterAll(async () => {
  const service = { apikey: env.SUPABASE_SECRET_KEY, authorization: `Bearer ${env.SUPABASE_SECRET_KEY}` };
  for (const table of ["cooks", "attachments"]) {
    for (const token of [author, cook]) await fetch(`${env.SUPABASE_URL}/rest/v1/${table}?user_id=eq.${decodeJwt(token).sub}`, { method: "DELETE", headers: service });
  }
});

// A cook-written recipe under selfpub-, which the setup's teardown removes, with a cover and a photo on step 2.
it("cook steps carry the recipe's step photos", async () => {
  const [cover, photo] = [await uploaded(author), await uploaded(author)];
  const carbonara = (await send(undefined, "GET", "/recipes/carbonara/versions/1")).body.body;
  const steps = carbonara.steps.map((step: object, n: number) => (n === 1 ? { ...step, attachment_ids: [photo] } : step));
  const made = await send(author, "POST", "/recipes", { ...carbonara, title: "Step photo place", total_minutes: 70, steps, attachment_ids: [cover] });
  expect(made.status, made.text).toBe(201);
  const slug = `selfpub-photo-place-${Math.random().toString(16).slice(2, 8)}`;
  const published = await send(author, "POST", `/recipes/${made.body.recipe_id}/publication`, { slug, confirm: true });
  expect(published.status, published.text).toBe(200);

  const id = crypto.randomUUID();
  expect((await send(cook, "PUT", `/cooks/${id}`, { recipe_id: slug, servings: 2 })).status).toBe(201);
  const listed = await send(cook, "GET", `/cooks/${id}/steps`);
  expect(listed.body.items.map((step: { attachment_ids?: string[] }) => step.attachment_ids)).toEqual([undefined, [photo], ...Array(steps.length - 2).fill(undefined)]);
  const read = await send(cook, "GET", `/cooks/${id}?expand=attachments`);
  expect(read.body.body.steps[1].attachment_ids).toEqual([photo]);
  expect(read.body).toMatchObject({ attachment_ids: [], attachments: [] });
  expect(read.text).not.toContain(cover);

  expect((await send(cook, "GET", `/attachments/${photo}`)).body.download_url).toBe(`${api}/attachments/${photo}/content`);
  const content = await exports.default.fetch(new Request(`${api}/attachments/${photo}/content`, { headers: { authorization: `Bearer ${cook}` } }));
  expect(content.status).toBe(200);
  await content.body?.cancel();
});

it("photo-words: each sentence names its place", () => {
  for (const place of ["cover", "step", "gallery"] as const) {
    expect(photoPlaces[place], place).toContain("recipe page");
    expect(photoPlaces[place], place).toMatch(/while cooking/);
  }
  expect(photoPlaces.cover).toContain("does not show while cooking");
  expect(photoPlaces.gallery).toContain("does not show while cooking");
  expect(photoPlaces.step).toMatch(/while cooking.*list_cook_steps.*get_cook/);
  for (const place of ["cook", "observation"] as const) expect(photoPlaces[place], place).toMatch(/on the cook|of the cook/);
  expect(photoPlaces.technique).toMatch(/on the technique.*get_technique.*expand=attachments/);
  expect(photoPlaces.technique).toContain("not on a recipe or a cook");
  expect(listRule).toContain("replaces the whole list");
  expect(listRule).toContain("add_photo");
});

type Schema = { $ref?: string; properties?: Record<string, Schema>; items?: Schema; anyOf?: Schema[]; oneOf?: Schema[]; allOf?: Schema[]; additionalProperties?: Schema | boolean };
type Operation = { operationId: string; description?: string; requestBody?: { content: Record<string, { schema?: Schema }> } };

const longWay = "The long way: add_photo does all three steps and asks where each photo goes.";
const named = ["prepare_attachment_upload", "confirm_attachment_upload", "get_photo_link", "add_photo", "save_cook_as_recipe"];
const words: Record<string, string[]> = {
  create_recipe: [photoPlaces.cover, photoPlaces.step, photoPlaces.gallery],
  save_cook_as_recipe: [photoPlaces.cover, photoPlaces.step, photoPlaces.gallery],
  update_recipe: [photoPlaces.cover, photoPlaces.step, photoPlaces.gallery, listRule],
  update_cook: [photoPlaces.cook, photoPlaces.observation],
  put_observation: [photoPlaces.cook, photoPlaces.observation],
  create_technique: [photoPlaces.technique],
  update_technique: [photoPlaces.technique],
  add_photo: [photoPlaces.cover, photoPlaces.step, photoPlaces.gallery, photoPlaces.cook, photoPlaces.observation],
  prepare_attachment_upload: [longWay],
  confirm_attachment_upload: [longWay],
  get_photo_link: [longWay],
};

async function photoTools(): Promise<Operation[]> {
  const doc = (await send(undefined, "GET", "/openapi.json")).body;
  const resolve = (schema: Schema) => (schema.$ref ? doc.components.schemas[schema.$ref.split("/").pop()!] : schema);
  const holdsIds = (schema: Schema | undefined, seen = new Set<Schema>()): boolean => {
    if (!schema) return false;
    const resolved = resolve(schema);
    if (seen.has(resolved)) return false;
    seen.add(resolved);
    if (resolved.properties && "attachment_ids" in resolved.properties) return true;
    const inner = [...Object.values(resolved.properties ?? {}), resolved.items, ...(resolved.anyOf ?? []), ...(resolved.oneOf ?? []), ...(resolved.allOf ?? [])];
    if (typeof resolved.additionalProperties === "object") inner.push(resolved.additionalProperties);
    return inner.some((child) => holdsIds(child, seen));
  };
  const ops = Object.values(doc.paths as Record<string, Record<string, Operation>>).flatMap((path) => Object.values(path));
  return ops.filter((op) => named.includes(op.operationId) || Object.values(op.requestBody?.content ?? {}).some((media) => holdsIds(media.schema)));
}

it("every photo tool states its places", async () => {
  const tools = await photoTools();
  expect(tools.map((op) => op.operationId)).toEqual(expect.arrayContaining(Object.keys(words).filter((name) => name !== "add_photo")));
  const unnamed = tools.filter((op) => !(op.operationId in words)).map((op) => `Add ${op.operationId} to the photo words table.`);
  expect(unnamed).toEqual([]);
  for (const op of tools) for (const sentence of words[op.operationId]!) expect(op.description, op.operationId).toContain(sentence);
});

it("the long way points at add_photo", async () => {
  const tools = await photoTools();
  for (const name of ["prepare_attachment_upload", "confirm_attachment_upload", "get_photo_link"]) {
    expect(tools.find((op) => op.operationId === name)?.description, name).toContain(longWay);
  }
});
