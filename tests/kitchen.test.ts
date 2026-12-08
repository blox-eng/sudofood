import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import standards from "../data/standards.json";
import units from "../data/units.json";

async function get(path: string) {
  const res = await exports.default.fetch(`http://localhost${path}`);
  return { status: res.status, body: (await res.json()) as any };
}

async function post(path: string, body: unknown) {
  const res = await exports.default.fetch(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const convert = (body: unknown) => post("/v1/convert", body);

describe("convert", () => {
  it("weighs 2 cups of flour at 125 g a cup", async () => {
    expect(await convert({ text: "2 cups flour" })).toMatchObject({
      status: 200,
      body: { amount: 250, unit: "g", ingredient: "flour", source: expect.stringContaining("FoodData Central"), verify: false },
    });
  });

  it("takes the same conversion as amount, unit and ingredient", async () => {
    expect((await convert({ amount: 2, unit: "cups", ingredient: "flour" })).body).toMatchObject({ amount: 250, unit: "g" });
  });

  it("reads fractions, tablespoons and weights", async () => {
    expect((await convert({ text: "1/2 cup sugar" })).body).toMatchObject({ amount: 100, unit: "g" });
    expect((await convert({ text: "1 1/2 cups of rice" })).body).toMatchObject({ amount: 278, unit: "g" });
    expect((await convert({ text: "1 tbsp butter" })).body).toMatchObject({ amount: 14, unit: "g" });
    expect((await convert({ text: "8 oz pasta" })).body).toMatchObject({ amount: 227, unit: "g", source: expect.stringContaining("NIST") });
    expect((await convert({ text: "1 lb" })).body).toMatchObject({ amount: 454, unit: "g", ingredient: null, verify: false });
    expect((await convert({ text: "2 tsp sugar" })).body).toMatchObject({ amount: 8.3, unit: "g" });
    expect((await convert({ text: "100 ml milk" })).body).toMatchObject({ amount: 103, unit: "g" });
    expect((await convert({ text: "1 l water" })).body).toMatchObject({ amount: 1000, unit: "g" });
    expect((await convert({ text: "1 cup water" })).body).toMatchObject({ amount: 237, unit: "g" });
    expect((await convert({ text: "1.5 kg" })).body).toMatchObject({ amount: 1500, unit: "g" });
  });

  it("reads a plural ingredient through its singular", async () => {
    expect((await convert({ text: "2 cups flours" })).body).toMatchObject({ amount: 250, ingredient: "flours" });
  });

  it("turns 350 F into 177 °C", async () => {
    for (const text of ["350 F", "350°F", "350 °F", "350 fahrenheit", "350 Fahrenheit"]) {
      expect((await convert({ text })).body, text).toMatchObject({ amount: 177, unit: "°C" });
    }
    expect((await convert({ amount: 350, unit: "F" })).body).toMatchObject({ amount: 177, unit: "°C" });
    expect((await convert({ text: "350 degrees F" })).body).toMatchObject({ amount: 177, unit: "°C" });
  });

  it("turns freezing °F into negative °C, and °C into °F", async () => {
    expect((await convert({ text: "-4 F" })).body).toMatchObject({ amount: -20, unit: "°C" });
    expect((await convert({ text: "0 °F" })).body).toMatchObject({ amount: -18, unit: "°C" });
    expect((await convert({ amount: -4, unit: "fahrenheit" })).body).toMatchObject({ amount: -20, unit: "°C" });
    for (const text of ["180 C", "180°C", "180 °C", "180 celsius", "180 degrees C"]) {
      expect((await convert({ text })).body, text).toMatchObject({ amount: 356, unit: "°F", verify: false });
    }
  });

  it("refuses an amount of 0 or less for weights and volumes", async () => {
    for (const body of [{ text: "0 cups flour" }, { text: "-2 cups flour" }, { amount: -1, unit: "g" }]) {
      expect(await convert(body)).toEqual({
        status: 422,
        body: { error: { code: "cannot_convert", message: "The amount must be more than 0." } },
      });
    }
  });

  it("asks for grams when it doesn't know the density", async () => {
    expect(await convert({ text: "2 cups unobtainium" })).toEqual({
      status: 422,
      body: { error: { code: "cannot_convert", message: "I don't know the density of 'unobtainium'. Weigh it, or give grams." } },
    });
  });

  it("asks what a volume is before weighing it", async () => {
    expect((await convert({ text: "2 cups" })).body.error.message).toBe(
      "Say what it is, like '2 cups flour', so I can weigh it.",
    );
  });

  it("names the units it knows when it gets another", async () => {
    expect((await convert({ text: "2 handfuls flour" })).body).toEqual({
      error: {
        code: "cannot_convert",
        message: "I don't know the unit 'handfuls'. Use cup, tbsp, tsp, ml, l, g, kg, oz, lb, °F or °C.",
      },
    });
  });

  it("refuses text it can't read, an empty body and bad JSON in plain words", async () => {
    expect((await convert({ text: "some flour" })).body.error.message).toBe(
      "I can't read 'some flour'. Write it like '2 cups flour' or '350 F'.",
    );
    expect(await convert({})).toEqual({
      status: 400,
      body: { error: { code: "bad_request", message: "Give text, like '2 cups flour', or an amount and a unit." } },
    });
    expect(await convert("{not json")).toEqual({
      status: 400,
      body: { error: { code: "bad_request", message: "The request body is not valid JSON." } },
    });
    expect((await convert({ amount: "two", unit: "cups" })).body.error.message).toBe("amount must be a number.");
  });
});

describe("get_standards", () => {
  it("gives chicken 74 °C with its source", async () => {
    const { status, body } = await get("/v1/standards?food=chicken");
    expect(status).toBe(200);
    expect(body.items).toEqual([
      expect.objectContaining({
        id: "poultry",
        core_c: 74,
        core_f: 165,
        rest_minutes: 0,
        verify: false,
        source: expect.objectContaining({ url: expect.stringMatching(/^https:\/\//) }),
      }),
    ]);
    expect(body.next_cursor).toBeNull();
  });

  it("tells whole pork from ground meat", async () => {
    expect((await get("/v1/standards?food=pork")).body.items).toEqual([
      expect.objectContaining({ id: "whole-cuts", core_c: 63, rest_minutes: 3 }),
    ]);
    expect((await get("/v1/standards?food=ground%20beef")).body.items).toEqual([
      expect.objectContaining({ id: "ground-meat", core_c: 71 }),
    ]);
    expect((await get("/v1/standards?food=salmon")).body.items).toEqual([expect.objectContaining({ id: "fish", core_c: 63 })]);
    expect((await get("/v1/standards?food=Chicken%20Thighs")).body.items).toEqual([expect.objectContaining({ id: "poultry" })]);
  });

  it("lists every standard when no food is named", async () => {
    expect((await get("/v1/standards?limit=100")).body.items).toHaveLength(standards.standards.length);
    expect((await get("/v1/standards?food=&limit=100")).body.items).toHaveLength(standards.standards.length);
  });

  it("puts the hottest first when a food matches two standards", async () => {
    const ids = async (food: string) => (await get(`/v1/standards?food=${encodeURIComponent(food)}`)).body.items.map((s: any) => s.id);
    expect(await ids("turkey burger")).toEqual(["poultry", "ground-meat"]);
    expect(await ids("beef mince")).toEqual(["ground-meat", "whole-cuts"]);
    expect(await ids("ham")).toEqual(["ham-fresh", "ham-precooked"]);
    expect(await ids("salmon quiche")).toEqual(["eggs", "fish"]);
  });

  it("returns the verify flag the data holds", async () => {
    const items = (await get("/v1/standards?limit=100")).body.items;
    const verified = Object.fromEntries(items.map((s: any) => [s.id, s.verify]));
    expect(verified).toEqual(Object.fromEntries(standards.standards.map((s) => [s.id, s.verify])));
    expect(verified).toMatchObject({ poultry: false, "ground-meat": false, "whole-cuts": false, fish: false });
  });

  it("carries the chart's other rows", async () => {
    const items = (await get("/v1/standards?limit=100")).body.items;
    const core = Object.fromEntries(items.map((s: any) => [s.id, [s.core_f, s.core_c, s.rest_minutes]]));
    expect(core).toMatchObject({
      eggs: [160, 71, 0],
      "ham-fresh": [145, 63, 3],
      "ham-precooked": [140, 60, 0],
      leftovers: [165, 74, 0],
    });
    expect(items.find((s: any) => s.id === "ham-precooked").note).toContain("165 °F");
  });

  it("names the foods it knows for one it doesn't", async () => {
    const { status, body } = await get("/v1/standards?food=tofu");
    expect(status).toBe(404);
    expect(body.error.message).toMatch(/^No safe core temperature for 'tofu'\. Ask for one of: .*chicken/);
  });
});

describe("debug_dinner", () => {
  const debug = (id: string, symptom: unknown) => post(`/v1/recipes/${id}/debug`, { symptom });

  it("finds why the porchetta skin went chewy", async () => {
    const { status, body } = await debug("porchetta", "skin went chewy");
    expect(status).toBe(200);
    expect(body.causes).toEqual([
      {
        cause: expect.stringContaining("still wet"),
        fix: expect.stringContaining("24–48 hours"),
        step: 3,
        step_label: "Dry-salt the skin",
        verify: true,
        note: "not yet verified",
      },
    ]);
    expect(body.message).toBeNull();
  });

  it("matches word stems in any case", async () => {
    expect((await debug("porchetta", "The SKINS were Chewing gum")).body.causes[0].step).toBe(3);
  });

  it("says nobody knows yet when nothing matches", async () => {
    expect((await debug("porchetta", "the mash went gluey")).body).toEqual({
      recipe: "porchetta",
      symptom: "the mash went gluey",
      causes: [],
      message: "No known cause for that on porchetta yet. Log your cook so the next person knows.",
    });
  });

  it("matches irregular and past-tense forms", async () => {
    const skin = (await debug("porchetta", "skin burned")).body.causes;
    expect(skin[0]).toMatchObject({ step: 6, step_label: expect.any(String) });
    expect((await debug("porchetta", "the skin blackened")).body.causes[0].step).toBe(6);
    expect((await debug("porchetta", "skin burnt")).body.causes[0].step).toBe(6);
    expect((await debug("porchetta", "meat dried out")).body.causes).toEqual([expect.objectContaining({ step: 7 })]);
  });

  it("answers an unknown recipe with the recipe 404", async () => {
    expect(await debug("porchetto", "skin went chewy")).toEqual({
      status: 404,
      body: { error: { code: "not_found", message: "No recipe 'porchetto'. Did you mean 'porchetta'?" } },
    });
  });

  it("asks what went wrong when the symptom is missing", async () => {
    for (const symptom of [undefined, "", "   ", 7]) {
      expect((await debug("porchetta", symptom)).body.error.message).toBe("Say what went wrong, like 'skin went chewy'.");
    }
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
