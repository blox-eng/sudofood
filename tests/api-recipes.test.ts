import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { catalog } from "../src/domain/catalog.ts";
import { scale } from "../src/domain/scale.ts";
import { unknownRecipe } from "../src/api/routes/recipes.ts";
import worker from "../src/index.ts";

async function get(path: string) {
  const res = await exports.default.fetch(`http://localhost${path}`);
  return { status: res.status, body: (await res.json()) as any };
}

async function ids(query: string): Promise<string[]> {
  const { status, body } = await get(`/v1/recipes?${query}`);
  expect(status).toBe(200);
  return body.items.map((item: { id: string }) => item.id);
}

function recipe(id: string) {
  const found = catalog.get(id);
  if (!found) throw new Error(`no recipe '${id}'`);
  return found;
}

describe("find_recipes", () => {
  it("finds the carbonara in 40 minutes with pasta and eggs", async () => {
    const { body } = await get("/v1/recipes?max_total=40&ingredients=pasta,eggs");
    expect(body.items.map((item: { id: string }) => item.id)).toEqual(["carbonara"]);
    expect(body.items[0]).toMatchObject({ title: recipe("carbonara").title, total_minutes: 35, level: expect.any(String) });
    expect(body.next_cursor).toBeNull();
  });

  it("returns nothing over the total time and never a draft", async () => {
    expect(await ids("max_total=50")).toEqual(["carbonara"]);
    const all = await ids("");
    expect(all).toHaveLength(5);
    expect(all).not.toContain("smash-burger");
  });

  it("matches ingredient ids, name words and tags, singular or plural", async () => {
    expect(await ids("ingredients=tagliatelle")).toEqual(["carbonara"]);
    expect(await ids("ingredients=sirloin")).toEqual(["carbonara"]);
    expect(await ids("ingredients=squid")).toEqual(["calamari"]);
    expect(await ids("ingredients=egg")).toEqual(["carbonara"]);
    expect(await ids("ingredients=Eggs")).toEqual(["carbonara"]);
    expect(await ids("ingredients=potato")).toEqual(await ids("ingredients=potatoes"));
    expect(await ids("ingredients=potatoes")).toEqual(expect.arrayContaining(["calamari", "porchetta"]));
    expect((await get("/v1/recipes?ingredients=pasta,unobtainium")).body).toMatchObject({
      items: [expect.objectContaining({ id: "carbonara" })],
      match: "partial",
      unmatched_terms: ["unobtainium"],
    });
    expect((await get("/v1/recipes?ingredients=unobtainium")).body).toMatchObject({ items: [], match: "partial" });
  });

  it("matches a plural only through its singular", async () => {
    expect(await ids("ingredients=tomatoes")).toEqual(["doner"]);
  });

  it("includes a recipe whose total time equals max_total", async () => {
    expect(await ids("max_total=35")).toEqual(["carbonara"]);
    expect(await ids("max_total=34")).toEqual([]);
  });

  it("says a full match matched all terms", async () => {
    const { body } = await get("/v1/recipes?ingredients=pasta,eggs");
    expect(body).toMatchObject({ match: "all", unmatched_terms: [] });
  });

  it("falls back to recipes ranked by matched terms when none has them all", async () => {
    const { body } = await get("/v1/recipes?ingredients=garlic,pasta");
    expect(body.items.map((item: { id: string }) => item.id)).toEqual(["carbonara", "salmon"]);
    expect(body).toMatchObject({ match: "partial", unmatched_terms: [] });

    const pecorino = await get("/v1/recipes?ingredients=pecorino,pasta");
    expect(pecorino.body.items.map((item: { id: string }) => item.id)).toEqual(["carbonara"]);
    expect(pecorino.body).toMatchObject({ match: "partial", unmatched_terms: ["pecorino"] });
  });

  it("ranks a recipe that matches more terms first", async () => {
    const { body } = await get("/v1/recipes?ingredients=garlic,pasta,eggs");
    expect(body.items.map((item: { id: string }) => item.id)).toEqual(["carbonara", "salmon"]);
    expect(body.match).toBe("partial");
  });

  it("gives covers as absolute links, and null when there is none", async () => {
    const all = (await get("/v1/recipes")).body.items as { id: string; cover: string | null }[];
    expect(all.find((item) => item.id === "porchetta")!.cover).toBe(
      "http://localhost:8787/photos/recipes/porchetta/cover.jpg",
    );
    expect(all.find((item) => item.id === "carbonara")!.cover).toBeNull();
  });

  it("refuses a repeated query key in plain words", async () => {
    expect(await get("/v1/recipes?ingredients=pasta&ingredients=eggs")).toEqual({
      status: 400,
      body: { error: { code: "bad_request", message: "Give 'ingredients' once, as a comma-separated list." } },
    });
  });

  it("pages with an opaque cursor", async () => {
    const first = await get("/v1/recipes?limit=2");
    expect(first.body.items).toHaveLength(2);
    expect(typeof first.body.next_cursor).toBe("string");
    const second = await get(`/v1/recipes?limit=2&cursor=${first.body.next_cursor}`);
    const third = await get(`/v1/recipes?limit=2&cursor=${second.body.next_cursor}`);
    expect(third.body.items).toHaveLength(1);
    expect(third.body.next_cursor).toBeNull();
    expect([...first.body.items, ...second.body.items, ...third.body.items].map((item) => item.id)).toEqual(
      await ids(""),
    );
  });

  it("refuses a limit above 100, a bad cursor and an unknown query key", async () => {
    expect(await get("/v1/recipes?limit=101")).toEqual({
      status: 400,
      body: { error: { code: "bad_request", message: "limit must be a whole number from 1 to 100." } },
    });
    expect(await get("/v1/recipes?cursor=nonsense")).toEqual({
      status: 400,
      body: { error: { code: "bad_request", message: "That cursor is not valid. Leave it out to start from the first page." } },
    });
    expect(await get("/v1/recipes?colour=red")).toEqual({
      status: 400,
      body: {
        error: {
          code: "bad_request",
          message: "Unknown query parameter 'colour'. This operation takes: max_total, ingredients, limit, cursor.",
        },
      },
    });
  });
});

describe("get_recipe", () => {
  it("returns the whole porchetta scaled to 4", async () => {
    const porchetta = recipe("porchetta");
    const scaled = scale(porchetta, 4);
    const { status, body } = await get("/v1/recipes/porchetta?serves=4");

    expect(status).toBe(200);
    expect(body).toMatchObject({ id: "porchetta", title: porchetta.title, serves: 4, status: "published" });
    expect(
      body.ingredients.map((item: any) => ({
        id: item.id,
        grams_exact: item.grams_exact,
        grams: item.grams,
        pct: item.pct,
        swaps: item.swaps.map((swap: any) => ({ id: swap.id, grams_exact: swap.grams_exact, grams: swap.grams })),
      })),
    ).toEqual(scaled.ingredients);
    expect(body.ingredients[0]).toMatchObject({ name: porchetta.ingredients[0]!.name, verify: true });
    expect(body.equipment).toEqual(porchetta.equipment);
    expect(body.failure_modes).toEqual(porchetta.failure_modes);
    expect(body.steps).toHaveLength(porchetta.steps.length);

    const weights = new Map(scaled.ingredients.map((item) => [item.id, item]));
    porchetta.steps.forEach((step, i) => {
      expect(body.steps[i].uses).toEqual(
        step.uses.map((id) => ({
          id,
          name: porchetta.ingredients.find((item) => item.id === id)!.name,
          grams_exact: weights.get(id)!.grams_exact,
          grams: weights.get(id)!.grams,
        })),
      );
    });
  });

  it("uses the base servings when serves is left out", async () => {
    const { body } = await get("/v1/recipes/porchetta");
    expect(body.serves).toBe(recipe("porchetta").base_servings);
  });

  it("returns a draft marked as a draft", async () => {
    const { status, body } = await get("/v1/recipes/smash-burger");
    expect(status).toBe(200);
    expect(body.status).toBe("draft");
  });

  it("suggests the closest recipe for an unknown id", async () => {
    expect(await get("/v1/recipes/porchetto")).toEqual({
      status: 404,
      body: { error: { code: "not_found", message: "No recipe 'porchetto'. Did you mean 'porchetta'?" } },
    });
  });

  it.each(["karbonera", "karbonero"])("suggests the carbonara for %s, two or three edits away", async (id) => {
    expect((await get(`/v1/recipes/${id}`)).body.error.message).toBe(`No recipe '${id}'. Did you mean 'carbonara'?`);
  });

  it("lists several close ids as 'a', 'b' or 'c'", () => {
    expect(unknownRecipe("x", ["a", "b", "c"], "https://sudo.food")).toBe("No recipe 'x'. Did you mean 'a', 'b' or 'c'?");
    expect(unknownRecipe("x", ["a", "b"], "https://sudo.food")).toBe("No recipe 'x'. Did you mean 'a' or 'b'?");
  });

  it("echoes at most 60 characters of an unknown id", async () => {
    const id = "z".repeat(200);
    const { status, body } = await get(`/v1/recipes/${id}`);
    expect(status).toBe(404);
    expect(body.error.message).toBe(`No recipe '${"z".repeat(60)}…'. See all recipes at http://localhost:8787/cookbook/.`);
  });

  it("gives photos as absolute links, and null when a step has none", async () => {
    const { body } = await get("/v1/recipes/porchetta");
    expect(body.cover).toBe("http://localhost:8787/photos/recipes/porchetta/cover.jpg");
    expect(body.steps[0].photo).toBe("http://localhost:8787/photos/recipes/porchetta/1.jpg");
    expect(body.steps[2].photo).toBeNull();
    expect((await get("/v1/recipes/salmon")).body.cover).toBeNull();
  });

  it("points at the cookbook when nothing is close", async () => {
    expect(await get("/v1/recipes/zzzz")).toEqual({
      status: 404,
      body: {
        error: { code: "not_found", message: "No recipe 'zzzz'. See all recipes at http://localhost:8787/cookbook/." },
      },
    });
  });

  it.each(["0", "101", "2.5", "abc"])("refuses serves=%s", async (serves) => {
    expect(await get(`/v1/recipes/porchetta?serves=${serves}`)).toEqual({
      status: 400,
      body: { error: { code: "bad_request", message: "Servings must be between 1 and 100." } },
    });
  });
});

describe("errors", () => {
  it.each(["/v1/nothing", "/v1/recipes/carbonara/", "/v1"])("answers an unknown API path %s with JSON", async (path) => {
    const res = await exports.default.fetch(`http://localhost${path}`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ error: { code: "not_found", message: expect.stringContaining("openapi.json") } });
  });

  it("never sends a raw validation message", async () => {
    const bad = [
      "/v1/recipes?ingredients=pasta&ingredients=eggs",
      "/v1/recipes?cursor=a&cursor=b",
      "/v1/recipes?limit=1&limit=2",
      "/v1/recipes?max_total=1&max_total=2",
      "/v1/recipes?max_total=abc",
      "/v1/recipes?max_total=0",
      "/v1/recipes?limit=0",
      "/v1/recipes?limit=x",
      "/v1/recipes?a=1&b=2",
      "/v1/recipes/carbonara?serves=1&serves=2",
      "/v1/recipes/carbonara?serves=",
    ];
    for (const path of bad) {
      const { status, body } = await get(path);
      expect(status, path).toBe(400);
      expect(body.error.message, path).not.toMatch(/Invalid input|expected/);
    }
  });

  it("caps an echoed query key at 60 characters", async () => {
    const { body } = await get(`/v1/recipes?${"k".repeat(100)}=1`);
    expect(body.error.message).toContain(`'${"k".repeat(60)}…'`);
    expect(body.error.message).not.toContain("k".repeat(61));
  });
});

describe("/v1/openapi.json", () => {
  it("documents the error codes and a 500", async () => {
    const { body } = await get("/v1/openapi.json");
    expect(body.components.schemas.Error.properties.error.properties.code.enum).toEqual([
      "bad_request",
      "not_found",
      "cannot_convert",
      "conflict",
      "session_expired",
      "rate_limited",
      "daily_limit",
      "sign_in_required",
      "sign_in_unavailable",
      "unavailable",
      "internal",
    ]);
    for (const path of Object.values(body.paths) as any[]) {
      for (const op of Object.values(path) as any[]) expect(op.responses["500"], op.operationId).toBeDefined();
    }
  });

  it("describes every route with an operationId, a description, an example and its access", async () => {
    const { status, body } = await get("/v1/openapi.json");
    expect(status).toBe(200);

    const operations = Object.values(body.paths).flatMap((path: any) => Object.values(path)) as any[];
    expect(operations.map((op) => op.operationId).sort()).toEqual([
      "convert",
      "cook",
      "cook_answer",
      "cook_next",
      "cook_status",
      "debug_dinner",
      "find_recipes",
      "finish_cook",
      "get_recipe",
      "get_standards",
      "latest_cooks",
      "list_cook_logs",
      "log_cook",
      "me",
      "my_cooks",
      "suggest_recipe",
    ]);
    const cookOperations = ["me", "cook", "cook_next", "cook_answer", "cook_status", "my_cooks", "finish_cook", "log_cook", "suggest_recipe"];
    for (const op of operations) {
      expect(op.description, op.operationId).toEqual(expect.stringMatching(/\w+ \w+/));
      expect(op["x-access"], op.operationId).toBe(cookOperations.includes(op.operationId) ? "cook" : "public");
      expect((op.responses["200"] ?? op.responses["201"]).content["application/json"].example, op.operationId).toBeDefined();
      for (const param of op.parameters ?? []) expect(param.example ?? param.schema.example, param.name).toBeDefined();
      const body = op.requestBody?.content["application/json"];
      if (body) expect(body.example ?? body.schema.example, op.operationId).toBeDefined();
    }
  });
});

it("reads recipes while Supabase does not answer", async () => {
  const down = { ...env, SUPABASE_URL: "http://127.0.0.1:9", AUTH_JWKS_URL: "http://127.0.0.1:9/auth/v1/.well-known/jwks.json" };
  const read = (path: string) => worker.fetch(new Request(`http://localhost${path}`), down);

  expect((await read("/v1/recipes/carbonara")).status).toBe(200);
  expect((await read("/v1/recipes")).status).toBe(200);
});
