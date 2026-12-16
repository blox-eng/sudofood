import { env, exports } from "cloudflare:workers";
import { decodeJwt } from "jose";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { problem } from "./problem.ts";

const fixture = inject("auth");
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
// Cook B's kitchen: tests/api-recipes.test.ts writes cook A's.
const cookA = decodeJwt(fixture.cookA).sub!;
const cookB = decodeJwt(fixture.cookB).sub!;

async function call(method: string, path: string, headers: Record<string, string> = {}, body?: unknown) {
  const res = await exports.default.fetch(new URL(path, "http://localhost"), {
    method,
    headers: { ...(body !== undefined && { "content-type": "application/json" }), ...headers },
    ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  return { status: res.status, headers: res.headers, body: (await res.json()) as any };
}

const asB = (method: string, body?: unknown, headers: Record<string, string> = {}) =>
  call(method, "http://api.localhost:8787/kitchens/me", { ...bearer(fixture.cookB), ...headers }, body);

async function kitchenRows(query: string): Promise<{ user_id: string; equipment_ids: string[] }[]> {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/kitchens?select=user_id,equipment_ids&${query}`, {
    headers: { apikey: fixture.secretKey, authorization: `Bearer ${fixture.secretKey}` },
  });
  expect(res.ok, await res.clone().text()).toBe(true);
  return (await res.json()) as { user_id: string; equipment_ids: string[] }[];
}

async function forgetB() {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/kitchens?user_id=eq.${cookB}`, {
    method: "DELETE",
    headers: { apikey: fixture.secretKey, authorization: `Bearer ${fixture.secretKey}` },
  });
  expect(res.ok, await res.clone().text()).toBe(true);
}

beforeAll(forgetB);
afterAll(forgetB);

describe("a kitchen is its cook's alone", () => {
  it.each(["GET", "PUT", "PATCH"])("answers %s without a token with the sign-in challenge", async (method) => {
    const res = await call(method, "http://api.localhost:8787/kitchens/me", {}, method === "GET" ? undefined : { equipment_ids: ["oven"] });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/^Bearer resource_metadata=/);
    expect(res.body).toEqual(problem(401, "sign-in-required", "This needs a sudo.food sign-in."));
  });

  it("refuses an equipment id it does not know, and names it", async () => {
    expect(await asB("PUT", { equipment_ids: ["oven", "grll"] })).toMatchObject({
      status: 400,
      body: problem(400, "bad-request", "No equipment 'grll'. Did you mean 'grill' or 'bowl'?"),
    });
    expect(await asB("PUT", { avoided_technique_ids: ["deep-fy"] })).toMatchObject({
      status: 400,
      body: { detail: expect.stringMatching(/^No technique 'deep-fy'\. Did you mean 'deep-fry'/) },
    });
    expect(await kitchenRows(`user_id=eq.${cookB}`)).toEqual([]);
  });

  it("offers no operation on another cook's kitchen", async () => {
    const spec = (await call("GET", "http://api.localhost:8787/openapi.json")).body;
    expect(Object.keys(spec.paths).filter((path) => path.includes("kitchen"))).toEqual(["/kitchens/me"]);
    expect((await call("GET", `http://api.localhost:8787/kitchens/${cookA}`, bearer(fixture.cookB))).status).toBe(404);

    expect(await asB("PUT", { user_id: cookA, equipment_ids: ["mandoline"] })).toMatchObject({ status: 400 });
    expect((await asB("PUT", { equipment_ids: ["mandoline"] })).status).toBe(200);
    expect((await asB("PATCH", { user_id: cookA, equipment_ids: ["mandoline", "sieve"] })).status).toBe(400);
    expect(await kitchenRows(`user_id=in.(${cookA},${cookB})&equipment_ids=cs.{mandoline}`)).toEqual([{ user_id: cookB, equipment_ids: ["mandoline"] }]);
    await forgetB();
  });
});

describe("the cook saves and edits their kitchen", () => {
  const tag = /^W\/"[0-9a-f]{16}"$/;

  it("answers 404 before a kitchen is saved", async () => {
    expect(await asB("GET")).toMatchObject({ status: 404, body: { type: "https://sudo.food/problems/not-found" } });
  });

  it("saves it with PUT, edits it with PATCH under If-Match, and refuses an old ETag", async () => {
    const saved = await asB("PUT", { equipment_ids: ["oven", "cast-iron-pan"], pantry: [{ ingredient_id: "egg", grade: "supermarket" }] });
    expect(saved).toMatchObject({ status: 200, body: { equipment_ids: ["oven", "cast-iron-pan"], avoided_technique_ids: [] } });

    const read = await asB("GET");
    expect(read.status).toBe(200);
    expect(read.body).toEqual(saved.body);
    const first = read.headers.get("etag")!;
    expect(first).toMatch(tag);
    expect(saved.headers.get("etag")).toBe(first);

    const patched = await asB("PATCH", { equipment_ids: ["oven", "cast-iron-pan", "meat-thermometer"] }, { "if-match": first });
    expect(patched).toMatchObject({
      status: 200,
      body: { equipment_ids: ["oven", "cast-iron-pan", "meat-thermometer"], pantry: [{ ingredient_id: "egg", grade: "supermarket" }] },
    });
    const second = patched.headers.get("etag")!;
    expect(second).toMatch(tag);
    expect(second).not.toBe(first);

    expect(await asB("PATCH", { avoided_technique_ids: ["deep-fry"] }, { "if-match": first })).toMatchObject({
      status: 412,
      body: { type: "https://sudo.food/problems/precondition-failed" },
    });
    expect((await asB("GET")).body.avoided_technique_ids).toEqual([]);

    const blind = await asB("PATCH", { avoided_technique_ids: ["deep-fry"] });
    expect(blind).toMatchObject({ status: 200, body: { avoided_technique_ids: ["deep-fry"], equipment_ids: ["oven", "cast-iron-pan", "meat-thermometer"] } });
  });

  it("saves each id once, however often it is sent", async () => {
    const twice = { equipment_ids: ["oven", "oven", "pot", "oven"], avoided_technique_ids: ["sear", "sear"] };
    expect(await asB("PUT", twice)).toMatchObject({ status: 200, body: { equipment_ids: ["oven", "pot"], avoided_technique_ids: ["sear"] } });
    expect(await asB("PATCH", twice)).toMatchObject({ status: 200, body: { equipment_ids: ["oven", "pot"], avoided_technique_ids: ["sear"] } });
    await forgetB();
  });

  it("refuses a pantry grade its ingredient does not have, and a body that is not JSON", async () => {
    expect(await asB("PUT", { pantry: [{ ingredient_id: "egg", grade: "golden" }] })).toMatchObject({
      status: 400,
      body: { detail: expect.stringContaining("'golden'") },
    });
    expect(await asB("PATCH", "equipment_ids=oven", { "content-type": "text/plain" })).toMatchObject({
      status: 415,
      body: { type: "https://sudo.food/problems/unsupported-media-type" },
    });
  });

  it("sends an ETag with every single-resource read", async () => {
    for (const path of ["http://api.localhost:8787/recipes/carbonara", "http://api.localhost:8787/recipes/carbonara/versions/1", "http://api.localhost:8787/techniques/sear", "http://api.localhost:8787/equipment/oven"]) {
      expect((await call("GET", path)).headers.get("etag"), path).toMatch(tag);
    }
  });
});

describe("a pantry item keeps its Open Food Facts codes", () => {
  const barcode = "3017620422003";
  const codeMessage = "A code is an Open Food Facts code, such as en:eggs or a barcode of 8 to 14 digits.";

  it("refuses a code that is not an Open Food Facts code, and changes nothing", async () => {
    expect((await asB("PUT", { pantry: [{ ingredient_id: "egg" }] })).status).toBe(200);
    const before = await asB("GET");
    const res = await asB("PATCH", { pantry: [{ ingredient_id: "egg", codes: ["en:eggs'); drop table links;--"] }] });
    expect(res.status).toBe(400);
    expect(res.body.detail).toBe(codeMessage);
    expect((await asB("GET")).body).toEqual(before.body);
  });

  it("saves egg, free-range and the barcode, with the credit", async () => {
    const res = await asB("PATCH", { pantry: [{ ingredient_id: "egg", grade: "free-range", codes: [barcode] }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const { body } = await asB("GET");
    expect(body.pantry).toEqual([{ ingredient_id: "egg", grade: "free-range", codes: [barcode] }]);
    expect(body.credit).toBe("Open Food Facts codes © Open Food Facts contributors, ODbL");
    expect(JSON.stringify(body)).not.toContain("link_ids");
  });

  it("another cook never reads my pantry's codes", async () => {
    const other = await call("GET", "http://api.localhost:8787/kitchens/me", bearer(fixture.cookA));
    expect(JSON.stringify(other.body)).not.toContain(barcode);
  });

  it("a pantry with no code answers no credit", async () => {
    expect((await asB("PUT", { pantry: [{ ingredient_id: "egg" }] })).body).not.toHaveProperty("credit");
  });
});

describe("pantry codes are bounded", () => {
  it("refuses a code over 100 characters, and more than 50 codes in one pantry", async () => {
    const long = await asB("PUT", { pantry: [{ ingredient_id: "egg", codes: [`en:${"a".repeat(98)}`] }] });
    expect(long.status).toBe(400);
    expect(long.body.detail).toBe("A code is at most 100 characters.");
    const pantry = Array.from({ length: 6 }, () => ({ ingredient_id: "egg", codes: Array.from({ length: 9 }, (_, n) => `${10000000 + n}`) }));
    const many = await asB("PUT", { pantry });
    expect(many.status).toBe(400);
    expect(many.body.detail).toBe("A pantry holds at most 50 codes.");
  });
});

describe("a cook makes few new links a day", () => {
  it("answers 429 past the cap, makes no link, and still takes codes sudo.food holds", async () => {
    expect((await fetch(`${fixture.setupUrl}/ledger/link/${cookB}`, { method: "POST" })).status).toBe(204);
    const probe = `en:probe-${crypto.randomUUID().slice(0, 8)}`;
    const refused = await asB("PUT", { pantry: [{ ingredient_id: "egg", codes: [probe] }] });
    expect(refused.status).toBe(429);
    expect(refused.body.detail).toBe("You've added 200 new Open Food Facts codes today. Try again tomorrow.");
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/links?select=id&code=eq.${probe}`, { headers: { apikey: fixture.secretKey } });
    expect(await res.json()).toEqual([]);
    expect((await asB("PUT", { pantry: [{ ingredient_id: "egg", codes: ["en:eggs"] }] })).status).toBe(200);
  });
});
