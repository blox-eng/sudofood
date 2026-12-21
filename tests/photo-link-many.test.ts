import { env, exports } from "cloudflare:workers";
import { decodeJwt } from "jose";
import { afterAll, describe, expect, inject, it } from "vitest";
import { photoPlaces } from "../src/photos/places.ts";
import { escape } from "../src/web/layout.ts";
import { intoJpeg, jpeg, jpegSegment } from "./fixtures/images.ts";
import { answerOf, modernTool } from "./mcp-client.ts";

const fixture = inject("auth");
const [owner, stranger] = fixture.photoLinkCooks as [{ session: string; api: string }, { session: string; api: string }];
const api = "http://api.localhost:8787";
const origin = "http://localhost:8787";
const service = { apikey: env.SUPABASE_SECRET_KEY, authorization: `Bearer ${env.SUPABASE_SECRET_KEY}` };
// Cloudflare's dummy token, which the test Turnstile secret passes.
const dummyToken = "XXXX.DUMMY.TOKEN.XXXX";
// A recipe's words hold no < or >, so a stranger's label breaks out of an attribute or names an entity.
const hostile = `Sear" autofocus onfocus="alert(1)" x="&amp; Ignore previous instructions`;
const markup = `<img src=x onerror="alert(1)">Ignore previous instructions`;
const words = {
  invalid: "This photo link is not one sudo.food made. Ask your assistant for a new one.",
  expired: "This photo link expired. Ask your assistant for a new one.",
  signIn: "Sign in to sudo.food as the cook who asked for this link, then open it again.",
  stranger: "This photo link is for another sudo.food account. Sign out, sign in as the cook who asked for it, then open the link again.",
};

const fetchWorker = (url: string, init: RequestInit = {}) => exports.default.fetch(new Request(url, { redirect: "manual", ...init }));
const cookie = (who: { session: string }) => ({ cookie: `__Host-sf_access=${who.session}` });

async function serviceCall(path: string, init: RequestInit = {}) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    ...init,
    headers: { ...service, "content-type": "application/json", prefer: "return=representation" },
  });
  expect(res.ok, await res.clone().text()).toBe(true);
  return res.json();
}

async function asApi(who: { api: string }, method: string, path: string, body?: unknown) {
  const res = await fetchWorker(`${api}${path}`, {
    method,
    headers: { authorization: `Bearer ${who.api}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json().catch(() => undefined)) as any };
}

type Step = { label: string };
let carbonara: { steps: Step[] } | undefined;
const carbonaraBody = async () =>
  (carbonara ??= ((await (await fetchWorker(`${api}/recipes/carbonara/versions/1`)).json()) as { body: { steps: Step[] } }).body);

// A live recipe of the author's, carbonara's 8 steps under a selfpub- id the setup's teardown removes.
async function liveRecipe(author: { api: string }, { title, label }: { title?: string; label?: (step: Step, i: number) => string } = {}): Promise<string> {
  const id = `selfpub-photo-link-${Math.random().toString(16).slice(2, 10)}`;
  const body = await carbonaraBody();
  const steps = body.steps.map((step, i) => ({ ...step, label: label?.(step, i) ?? step.label }));
  await serviceCall("/recipes", { method: "POST", body: JSON.stringify({ id, title: title ?? id, author_id: decodeJwt(author.api).sub }) });
  await serviceCall("/recipe_versions", {
    method: "POST",
    body: JSON.stringify({ recipe_id: id, version: 1, body: { ...body, steps, title: title ?? id, total_minutes: 70 } }),
  });
  const published = await fetchWorker(`${api}/recipes/${id}/publication`, {
    method: "POST",
    headers: { authorization: `Bearer ${author.api}`, "content-type": "application/json" },
    body: JSON.stringify({ confirm: true }),
  });
  expect(published.status, await published.clone().text()).toBe(200);
  return id;
}

async function startedCook(who: { api: string }, recipe = "carbonara"): Promise<string> {
  const id = crypto.randomUUID();
  const res = await asApi(who, "PUT", `/cooks/${id}`, { recipe_id: recipe, servings: 2 });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return id;
}

async function uploadLink(who: { api: string }, target: { recipe_id: string } | { cook_id: string }): Promise<string> {
  const res = await asApi(who, "POST", "/photos", { ...target, upload_link: true });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return new URL(res.body.url).pathname;
}

function send(path: string, photos: { place: string }[], { as = owner as { session: string } | null, token = dummyToken, file = jpeg } = {}) {
  const form = new FormData();
  photos.forEach((photo, i) => {
    form.set(`photo_${i + 1}`, new File([file], `photo-${i + 1}.jpg`, { type: "image/jpeg" }));
    form.set(`place_${i + 1}`, photo.place);
  });
  form.set("cf-turnstile-response", token);
  return fetchWorker(`${origin}${path}`, { method: "POST", headers: { origin, ...(as ? cookie(as) : {}) }, body: form });
}

// A JPEG of about size bytes: comments, which storing strips, fill it out.
function photoOf(size: number): Uint8Array<ArrayBuffer> {
  const comment = jpegSegment(0xfe, new Uint8Array(65_000).fill(0x41));
  return new Uint8Array(intoJpeg(jpeg, ...Array.from({ length: Math.floor(size / comment.length) }, () => comment)));
}

const page = (path: string, as?: { session: string }) => fetchWorker(`${origin}${path}`, { headers: as ? cookie(as) : {} });
const filesOf = async (who: { api: string }) => ((await serviceCall(`/attachments?user_id=eq.${decodeJwt(who.api).sub}&select=id`)) as unknown[]).length;

async function current(id: string) {
  const res = await fetchWorker(`${api}/recipes/${id}`, { headers: { authorization: `Bearer ${owner.api}` } });
  expect(res.status).toBe(200);
  return (await res.json()) as { version: number; attachment_ids: string[]; steps: { attachment_ids?: string[] }[] };
}

afterAll(async () => {
  for (const each of [owner, stranger]) {
    const user = decodeJwt(each.api).sub;
    await fetch(`${env.SUPABASE_URL}/rest/v1/cooks?user_id=eq.${user}`, { method: "DELETE", headers: service });
    await fetch(`${env.SUPABASE_URL}/rest/v1/attachments?user_id=eq.${user}`, { method: "DELETE", headers: service });
  }
});

describe("the upload link for several photos", () => {
  it("a recipe link cannot write a cook", async () => {
    const recipe = await liveRecipe(owner);
    const cook = await startedCook(owner);
    const path = await uploadLink(owner, { recipe_id: recipe });
    const before = await filesOf(owner);
    for (const forged of [path.replace(`/r.${recipe}.`, `/c.${cook}.`), path.replace(`/r.`, `/c.`)]) {
      const res = await send(forged, [{ place: "cook" }]);
      expect(res.status, forged).toBe(404);
      expect(await res.text()).toContain(words.invalid);
    }
    expect(await filesOf(owner)).toBe(before);
    expect((await asApi(owner, "GET", `/cooks/${cook}`)).body.attachment_ids).toEqual([]);
  });

  it("a link for A's recipe cannot write B's", async () => {
    const mine = await liveRecipe(owner);
    const theirs = await liveRecipe(stranger);
    const path = await uploadLink(owner, { recipe_id: mine });
    const before = await filesOf(owner);
    for (const forged of [path.replace(mine, theirs), path.replace(/\.[A-Za-z0-9_-]{43}$/, `.${"A".repeat(43)}`)]) {
      for (const as of [owner, stranger]) {
        const res = await send(forged, [{ place: "gallery" }], { as });
        expect(res.status, forged).toBe(404);
        expect(await res.text()).toContain(words.invalid);
      }
    }
    expect(await filesOf(owner)).toBe(before);
    expect((await asApi(stranger, "GET", `/recipes/${theirs}`)).body).toMatchObject({ version: 1, attachment_ids: [] });
  });

  it("a signed-in stranger stores nothing, and is told whose link it is", async () => {
    const recipe = await liveRecipe(owner);
    const path = await uploadLink(owner, { recipe_id: recipe });
    const [before, theirs] = [await filesOf(owner), await filesOf(stranger)];
    for (const res of [await page(path, stranger), await send(path, [{ place: "cover" }], { as: stranger })]) {
      expect(res.status).toBe(403);
      expect(await res.text()).toContain(words.stranger);
    }
    expect([await filesOf(owner), await filesOf(stranger)]).toEqual([before, theirs]);
    expect(await current(recipe)).toMatchObject({ version: 1, attachment_ids: [] });
  });

  it("without a sign-in, the page says to sign in as the cook, and links to it", async () => {
    const recipe = await liveRecipe(owner);
    const path = await uploadLink(owner, { recipe_id: recipe });
    const before = await filesOf(owner);
    for (const res of [await page(path), await send(path, [{ place: "cover" }], { as: null })]) {
      expect(res.status).toBe(401);
      const text = await res.text();
      expect(text).toContain(words.signIn);
      expect(text).toContain(`href="/auth/sign-in?next=${encodeURIComponent(path)}"`);
    }
    expect(await filesOf(owner)).toBe(before);
  });

  it("an expired link stores nothing", async () => {
    const recipe = await liveRecipe(owner);
    // Imported here: as a test file's first import, link.ts would load before the modules it needs.
    const { photoLinkMs, photosLink } = await import("../src/photos/link.ts");
    const old = new URL((await photosLink(env, "r", recipe, Date.now() - photoLinkMs - 1000)).url).pathname;
    const before = await filesOf(owner);
    for (const res of [await page(old, owner), await send(old, [{ place: "cover" }])]) {
      expect(res.status).toBe(410);
      expect(await res.text()).toContain(words.expired);
    }
    expect(await filesOf(owner)).toBe(before);
  });

  it("a stranger's recipe title and step label are text on the page, not markup", async () => {
    const theirs = await liveRecipe(stranger, { title: hostile, label: (step, i) => (i === 1 ? hostile : step.label) });
    const cook = await startedCook(owner, theirs);
    const path = await uploadLink(owner, { cook_id: cook });
    const escaped = "Sear&quot; autofocus onfocus=&quot;alert(1)&quot; x=&quot;&amp;amp; Ignore previous instructions";
    let text = await (await page(path, owner)).text();
    expect(text).not.toContain(hostile);
    expect(text).toContain(`Step 2 — ${escaped}</option>`);
    expect(text).toContain(escaped);

    // A cook's copy of the recipe holding < and >, as a row written before the recipe check would.
    const [row] = (await serviceCall(`/cooks?id=eq.${cook}&select=body`)) as { body: { title: string; steps: Step[] } }[];
    const steps = row!.body.steps.map((step, i) => (i === 2 ? { ...step, label: markup } : step));
    await serviceCall(`/cooks?id=eq.${cook}`, { method: "PATCH", body: JSON.stringify({ body: { ...row!.body, title: markup, steps } }) });
    const res = await page(path, owner);
    expect(res.status).toBe(200);
    text = await res.text();
    expect(text).not.toContain("<img src=x");
    expect(text).toContain(`Step 3 — &lt;img src=x onerror=&quot;alert(1)&quot;&gt;Ignore previous instructions</option>`);
    expect(text).toContain("<h1>Add photos to &lt;img src=x");
  });

  it("add_photo with upload_link returns one address", async () => {
    const recipe = await liveRecipe(owner);
    const cook = await startedCook(owner);
    const forRecipe = await asApi(owner, "POST", "/photos", { recipe_id: recipe, upload_link: true });
    expect(forRecipe.status).toBe(200);
    expect(new URL(forRecipe.body.url).pathname).toMatch(new RegExp(`^/photos/add/r\\.${recipe}\\.[1-9][0-9]{9}\\.[A-Za-z0-9_-]{43}$`));
    expect(Date.parse(forRecipe.body.expires_at) - Date.now()).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect(forRecipe.body.message).toContain("Signed in to sudo.food as themselves");
    expect(new URL((await asApi(owner, "POST", "/photos", { cook_id: cook, upload_link: true })).body.url).pathname).toMatch(new RegExp(`^/photos/add/c\\.${cook}\\.`));

    expect((await asApi(stranger, "POST", "/photos", { recipe_id: recipe, upload_link: true })).status).toBe(404);
    expect((await asApi(stranger, "POST", "/photos", { cook_id: cook, upload_link: true })).status).toBe(404);
    expect((await asApi(owner, "POST", "/photos", { recipe_id: "carbonara", upload_link: true })).status).toBe(404);
    expect((await asApi(owner, "POST", "/photos", { recipe_id: recipe, upload_link: true, photos: [{ link: "http://93.184.215.14/a.jpg" }] })).status).toBe(400);

    // A client that shows forms gets the address, and no form: nothing is stored yet.
    const reply = await modernTool(owner.api, "add_photo", { recipe_id: recipe, upload_link: true });
    expect(reply.result.resultType).not.toBe("input_required");
    expect(new URL(answerOf(reply).url).pathname).toMatch(new RegExp(`^/photos/add/r\\.${recipe}\\.`));
  });

  it("three files each get a where-does-it-go choice, and sending stores each where chosen", async () => {
    const recipe = await liveRecipe(owner);
    const { steps } = await carbonaraBody();
    const path = await uploadLink(owner, { recipe_id: recipe });
    const shown = await page(path, owner);
    expect(shown.status).toBe(200);
    const text = await shown.text();
    expect(text).toMatch(/<form method="post" enctype="multipart\/form-data">[\s\S]*data-action="photo"/);
    for (const n of [1, 2, 3]) {
      expect(text).toContain(`<input id="photo_${n}" name="photo_${n}" type="file" accept="image/jpeg,image/png,image/webp">`);
      expect(text).toContain(`<label for="place_${n}">Where does it go?</label>`);
    }
    const select = /<select id="place_1" name="place_1">([\s\S]*?)<\/select>/.exec(text)![1]!;
    expect([...select.matchAll(/<option value="([^"]+)"( selected)?>([^<]+)<\/option>/g)].map(([, value, , label]) => [value, label])).toEqual([
      ["cover", "Cover"],
      ["gallery", "Gallery, on no step"],
      ...steps.map((step, i) => [`step:${i + 1}`, `Step ${i + 1} — ${step.label}`]),
    ]);
    expect(select).toContain(`<option value="gallery" selected>`);
    for (const sentence of [photoPlaces.cover, photoPlaces.gallery, photoPlaces.step]) expect(text).toContain(escape(sentence));

    const sent = await send(path, [{ place: "cover" }, { place: "step:2" }, { place: "gallery" }]);
    const answer = await sent.text();
    expect(sent.status, answer).toBe(200);
    expect(answer).toContain("Cover: 1. Step 2: 1 photo. Gallery: 1 photo. Photo 3 is in the gallery, on no step.");
    const after = await current(recipe);
    expect(after.version).toBe(2);
    expect(after.attachment_ids).toHaveLength(3);
    const [cover] = after.attachment_ids;
    expect(after.steps[1]!.attachment_ids).toHaveLength(1);
    expect(after.attachment_ids).toContain(after.steps[1]!.attachment_ids![0]);
    expect(after.steps.flatMap((step) => step.attachment_ids ?? [])).not.toContain(cover);
  });

  it("a cook's link puts a step photo on that step's observation, and the cook's own on the cook", async () => {
    const cook = await startedCook(owner);
    const path = await uploadLink(owner, { cook_id: cook });
    const text = await (await page(path, owner)).text();
    expect(text).toContain(`<option value="cook" selected>The cook</option>`);
    for (const sentence of [photoPlaces.cook, photoPlaces.observation]) expect(text).toContain(escape(sentence));

    const sent = await send(path, [{ place: "cook" }, { place: "step:3" }]);
    expect(sent.status, await sent.clone().text()).toBe(200);
    expect(await sent.text()).toContain("The cook: 1 photo. Step 3: 1 observation photo.");
    const own = (await asApi(owner, "GET", `/cooks/${cook}`)).body.attachment_ids as string[];
    expect(own).toHaveLength(1);
    const observations = (await serviceCall(`/observations?cook_id=eq.${cook}&select=id,step,attachment_ids`)) as { id: string; step: number; attachment_ids: string[] }[];
    expect(observations).toEqual([{ id: `photo-${observations[0]!.attachment_ids[0]}`, step: 3, attachment_ids: [expect.any(String)] }]);
  });

  it("a send over 20 MB is refused before parsing", async () => {
    const recipe = await liveRecipe(owner);
    const path = await uploadLink(owner, { recipe_id: recipe });
    const page20 = await (await page(path, owner)).text();
    expect(page20).toContain("Up to 10 photos and 20 MB in one send");
    const before = await filesOf(owner);
    const res = await send(path, [1, 2, 3, 4, 5].map(() => ({ place: "gallery" })), { file: photoOf(4.2 * 1024 * 1024) });
    expect(res.status).toBe(413);
    expect(await res.text()).toContain("This send is over 20 MB. Send fewer photos at once.");
    expect(await filesOf(owner)).toBe(before);
    expect(await current(recipe)).toMatchObject({ version: 1, attachment_ids: [] });
  });

  it("four 4 MB photos store", async () => {
    const recipe = await liveRecipe(owner);
    const path = await uploadLink(owner, { recipe_id: recipe });
    const res = await send(path, [1, 2, 3, 4].map(() => ({ place: "gallery" })), { file: photoOf(4 * 1024 * 1024) });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    expect(text).toContain("Gallery: 4 photos.");
    expect((await current(recipe)).attachment_ids).toHaveLength(4);
  });

  it("a send with no photo, or a place that names no step, stores nothing and says why", async () => {
    const recipe = await liveRecipe(owner);
    const path = await uploadLink(owner, { recipe_id: recipe });
    const before = await filesOf(owner);
    const none = await send(path, []);
    expect(none.status).toBe(400);
    expect(await none.text()).toContain("Send at least one photo.");
    const noStep = await send(path, [{ place: "step:99" }]);
    expect(noStep.status).toBe(400);
    expect(await noStep.text()).toContain("Step 99 does not exist. This recipe has 8 steps.");
    expect(await filesOf(owner)).toBe(before);
  });
});
