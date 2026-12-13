import { env, exports } from "cloudflare:workers";
import { decodeJwt } from "jose";
import { afterAll, afterEach, describe, expect, inject, it, vi } from "vitest";
import standards from "../data/standards.json";
import units from "../data/units.json";
import { problem } from "./problem.ts";

const fixture = inject("auth");
const cookH = decodeJwt(fixture.cookH).sub!;

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await exports.default.fetch(new URL(path, "http://localhost"), {
    method,
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && { "content-type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, body: json };
}

const get = (path: string, token?: string) => call("GET", path, token);
const conversion = (from: string, ingredient?: string) =>
  get(`http://api.localhost:8787/conversions?from=${encodeURIComponent(from)}${ingredient === undefined ? "" : `&ingredient=${encodeURIComponent(ingredient)}`}`);

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await fetch(`${env.SUPABASE_URL}/rest/v1/cooks?user_id=eq.${cookH}`, { method: "DELETE", headers: { apikey: fixture.secretKey } });
});

describe("list_failure_modes", () => {
  const modes = (id: string, query = "", token?: string) => get(`http://api.localhost:8787/recipes/${id}/failure-modes${query}`, token);

  it("lists the mode of the porchetta's technique that names the symptom, with its fix", async () => {
    const { status, body } = await modes("porchetta", "?filter=symptom:chewy");
    expect(status).toBe(200);
    expect(body).toEqual({
      items: [
        {
          n: expect.any(Number),
          step: 3,
          step_label: "Dry-salt the skin",
          technique_id: "dry-salt",
          id: "wet-skin",
          symptoms: ["chewy", "leathery", "soft"],
          cause: expect.stringContaining("still wet"),
          fix: expect.stringContaining("24 to 48 hours"),
          verify: expect.any(Boolean),
          draft: false,
          observed: expect.any(Number),
        },
      ],
      next: "",
    });
  });

  it("lists every step's modes in step order, under the list contract", async () => {
    const all = (await modes("porchetta", "?limit=100")).body.items;
    expect(all.map((mode: any) => mode.step)).toEqual([...all.map((mode: any) => mode.step)].sort((a: number, b: number) => a - b));
    expect(all.map((mode: any) => mode.n)).toEqual(all.map((_: unknown, at: number) => at + 1));
    expect(all.find((mode: any) => mode.id === "flare-up")).toMatchObject({ step: 6, technique_id: "crackle" });

    const first = await modes("porchetta", "?limit=2");
    expect(first.body.items).toEqual(all.slice(0, 2));
    expect((await modes("porchetta", `?limit=100&next=${first.body.next}`)).body.items).toEqual(all.slice(2));
    expect((await modes("porchetta", "?filter=step:7")).body.items.map((mode: any) => mode.id)).toEqual(["overcooked"]);
  });

  it("counts the observations that name a mode, from done and public cooks only", async () => {
    const observedAs = async (token?: string, limit = "") =>
      (await modes("porchetta", `?filter=id:wet-skin${limit}`, token)).body.items[0].observed as number;
    // The edge caches an anonymous read by its URL, so each anonymous read asks with another limit.
    let reads = 0;
    const observed = async () => {
      const own = await observedAs(fixture.cookH);
      expect(await observedAs(undefined, `&limit=${10 + reads++}`), "an anonymous read counts the same").toBe(own);
      return own;
    };
    const before = await observed();
    const cookWith = async (status?: "done" | "abandoned") => {
      const cook = await call("PUT", `http://api.localhost:8787/cooks/${crypto.randomUUID()}`, fixture.cookH, { recipe_id: "porchetta", servings: 4 });
      expect(cook.status).toBe(201);
      const seen = await call("PUT", `http://api.localhost:8787/cooks/${cook.body.id}/observations/obs-1`, fixture.cookH, { step: 3, failure_mode_id: "wet-skin" });
      expect(seen.status).toBe(201);
      if (status) expect((await call("PATCH", `http://api.localhost:8787/cooks/${cook.body.id}`, fixture.cookH, { status, rating: 3 })).status).toBe(200);
      return cook.body.id as string;
    };

    await cookWith();
    expect(await observed(), "a cook still cooking").toBe(before);
    await cookWith("abandoned");
    expect(await observed(), "an abandoned cook").toBe(before);
    const done = await cookWith("done");
    expect(await observed(), "a done cook").toBe(before + 1);

    const hide = await fetch(`${env.SUPABASE_URL}/rest/v1/cooks?id=eq.${done}`, {
      method: "PATCH",
      headers: { apikey: fixture.secretKey, "content-type": "application/json" },
      body: JSON.stringify({ hidden: true }),
    });
    expect(hide.status).toBe(204);
    expect(await observed(), "a hidden cook").toBe(before);
  });

  it("asks the database for slug technique ids only, whatever a draft's body holds", async () => {
    const real = globalThis.fetch;
    const hostile = ["a#b", "a&id=not.is.null", "T)&x=(", "T,poach", "dry-salt"];
    const asked: URL[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      asked.push(url);
      if (url.pathname.endsWith("/recipe_versions")) {
        const [row] = (await (await real(input, init)).json()) as { version: number; body: any }[];
        const steps = hostile.map((technique, at) => ({ ...row!.body.steps[0], label: `Step ${at + 1}`, technique }));
        return Response.json([{ ...row, body: { ...row!.body, steps } }]);
      }
      return real(input, init);
    });

    const { status, body } = await modes("smash-burger", "?limit=100", fixture.cookH);
    expect(status).toBe(200);
    expect(body.items.map((mode: any) => mode.technique_id)).toEqual(expect.arrayContaining(["dry-salt"]));
    const techniques = asked.filter((url) => url.pathname.endsWith("/techniques"));
    expect(techniques).toHaveLength(1);
    expect([...techniques[0]!.searchParams.keys()]).toEqual(["select", "id", "status"]);
    expect(techniques[0]!.searchParams.get("id")).toBe("in.(dry-salt)");
  });

  it("refuses a field it does not have, and answers an unknown recipe with the recipe 404", async () => {
    expect(await modes("porchetta", "?filter=secret:x")).toMatchObject({ status: 400, body: { type: "https://sudo.food/problems/invalid-filter" } });
    expect(await modes("porchetto")).toEqual({ status: 404, body: problem(404, "not-found", "No recipe 'porchetto'. Did you mean 'porchetta'?") });
  });
});

describe("list_standards", () => {
  it("lists the pork standard in °C with its source", async () => {
    const { status, body } = await get("http://api.localhost:8787/standards?filter=kind:pork");
    expect(status).toBe(200);
    expect(body.items).toEqual([
      expect.objectContaining({
        id: "whole-cuts",
        core_c: 63,
        rest_minutes: 3,
        authority: "USDA",
        verify: false,
        source: expect.objectContaining({ url: expect.stringMatching(/^https:\/\//) }),
      }),
    ]);
    expect(body.items[0]).not.toHaveProperty("core_f");
    expect(body.next).toBe("");
  });

  it("tells whole pork from ground meat, and sorts the hottest first when asked", async () => {
    expect((await get("http://api.localhost:8787/standards?filter=kind:%22ground%20beef%22")).body.items).toEqual([expect.objectContaining({ id: "ground-meat", core_c: 72 })]);
    expect((await get("http://api.localhost:8787/standards?filter=kind:chicken")).body.items).toEqual([expect.objectContaining({ id: "poultry", core_c: 74 })]);
    const ids = async (query: string) => (await get(`http://api.localhost:8787/standards?${query}`)).body.items.map((s: any) => s.id);
    expect(await ids("filter=kind:ham&sort=-core_c")).toEqual(["ham-fresh", "ham-precooked"]);
    expect(await ids("filter=core_c:>=72&sort=-core_c")).toEqual(["leftovers", "poultry", "eggs", "ground-meat"]);
  });

  it("lists every standard with the verify flag the data holds", async () => {
    const items = (await get("http://api.localhost:8787/standards?limit=100")).body.items;
    expect(items).toHaveLength(standards.standards.length);
    const verified = Object.fromEntries(items.map((s: any) => [s.id, s.verify]));
    expect(verified).toEqual(Object.fromEntries(standards.standards.map((s) => [s.id, s.verify])));
    const core = Object.fromEntries(items.map((s: any) => [s.id, [s.core_c, s.rest_minutes]]));
    expect(core).toMatchObject({ eggs: [72, 0], "ham-fresh": [63, 3], "ham-precooked": [60, 0], leftovers: [74, 0] });
    expect(items.find((s: any) => s.id === "ham-precooked").note).toContain("74 °C");
  });

  it("answers a food it does not know with an empty list", async () => {
    expect((await get("http://api.localhost:8787/standards?filter=kind:tofu")).body).toEqual({ items: [], next: "" });
  });
});

describe("get_conversion", () => {
  it("weighs 2 cups of flour at 125 g a cup", async () => {
    expect(await conversion("2 cups", "flour")).toMatchObject({
      status: 200,
      body: { amount: 250, unit: "g", ingredient: "flour", source: expect.stringContaining("FoodData Central"), verify: false },
    });
    expect((await conversion("2 cups flour")).body).toMatchObject({ amount: 250, unit: "g", ingredient: "flour" });
  });

  it("reads fractions, tablespoons and weights", async () => {
    expect((await conversion("1/2 cup sugar")).body).toMatchObject({ amount: 100, unit: "g" });
    expect((await conversion("1 1/2 cups of rice")).body).toMatchObject({ amount: 278, unit: "g" });
    expect((await conversion("1 tbsp", "butter")).body).toMatchObject({ amount: 14, unit: "g" });
    expect((await conversion("8 oz pasta")).body).toMatchObject({ amount: 227, unit: "g", source: expect.stringContaining("NIST") });
    expect((await conversion("1 lb")).body).toMatchObject({ amount: 454, unit: "g", ingredient: null, verify: false });
    expect((await conversion("2 tsp sugar")).body).toMatchObject({ amount: 8.3, unit: "g" });
    expect((await conversion("100 ml milk")).body).toMatchObject({ amount: 103, unit: "g" });
    expect((await conversion("1 l water")).body).toMatchObject({ amount: 1000, unit: "g" });
    expect((await conversion("1.5 kg")).body).toMatchObject({ amount: 1500, unit: "g" });
    expect((await conversion("2 cups flours")).body).toMatchObject({ amount: 250, ingredient: "flours" });
  });

  it("turns °F into °C and °C into °F", async () => {
    for (const from of ["350 F", "350°F", "350 °F", "350 fahrenheit", "350 degrees F"]) {
      expect((await conversion(from)).body, from).toMatchObject({ amount: 177, unit: "°C" });
    }
    expect((await conversion("-4 F")).body).toMatchObject({ amount: -20, unit: "°C" });
    expect((await conversion("0 °F")).body).toMatchObject({ amount: -18, unit: "°C" });
    for (const from of ["180 C", "180°C", "180 celsius", "180 degrees C"]) {
      expect((await conversion(from)).body, from).toMatchObject({ amount: 356, unit: "°F", verify: false });
    }
  });

  it("says what it cannot convert, in plain words", async () => {
    expect(await conversion("0 cups flour")).toEqual({ status: 422, body: problem(422, "cannot-convert", "The amount must be more than 0.") });
    expect(await conversion("2 cups", "unobtainium")).toEqual({
      status: 422,
      body: problem(422, "cannot-convert", "I don't know the density of 'unobtainium'. Weigh it, or give grams."),
    });
    expect((await conversion("2 cups")).body.detail).toBe("Say what it is, like '2 cups flour', so I can weigh it.");
    expect((await conversion("2 handfuls flour")).body.detail).toBe(
      "I don't know the unit 'handfuls'. Use cup, tbsp, tsp, ml, l, g, kg, oz, lb, °F or °C.",
    );
    expect((await conversion("some flour")).body.detail).toBe("I can't read 'some flour'. Write it like '2 cups flour' or '350 F'.");
  });

  it("asks for from, and refuses one that is too long or broken", async () => {
    expect(await get("http://api.localhost:8787/conversions")).toMatchObject({ status: 400, body: { type: "https://sudo.food/problems/bad-request" } });
    expect((await conversion("x".repeat(201))).status).toBe(400);
    expect((await conversion("2 cups", "y".repeat(101))).status).toBe(400);
  });
});

describe("the verbs leave", () => {
  it("answers /convert and /recipes/porchetta/debug with 404", async () => {
    expect((await call("POST", "http://api.localhost:8787/convert", undefined, { text: "2 cups flour" })).status).toBe(404);
    expect((await call("POST", "http://api.localhost:8787/recipes/porchetta/debug", undefined, { symptom: "skin went chewy" })).status).toBe(404);
  });
});

describe("data files", () => {
  it("name a source and a licence for every figure", () => {
    const sources = [units.units_source, ...units.densities.map((d) => d.source), ...standards.standards.map((s) => s.source)];
    for (const source of sources) {
      expect(source.name).toEqual(expect.stringMatching(/\w+/));
      expect(source.url).toMatch(/^https:\/\//);
      expect(source.licence).toEqual(expect.stringMatching(/\w+/));
    }
  });

  it("hold the checked densities", () => {
    const density = Object.fromEntries(units.densities.map((d) => [d.id, { ...d }]));
    expect(density).toMatchObject({
      flour: { g_per_cup: 125, verify: false },
      sugar: { g_per_cup: 200, verify: false },
      butter: { g_per_cup: 227, verify: false },
      rice: { g_per_cup: 185, verify: false },
      water: { g_per_ml: 1, verify: false },
      milk: { g_per_cup: 244, verify: false },
      oil: { g_per_cup: 218, verify: false },
      "olive-oil": { g_per_cup: 216, verify: false },
    });
    expect(units.densities).toHaveLength(8);
    expect(units.units_source.verify).toBe(false);
  });
});
