import { env, exports } from "cloudflare:workers";
import { decodeJwt } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { sandwichBread } from "./fixtures/bread.ts";
import { take } from "./fixtures/takes.ts";
import { problem } from "./problem.ts";

const fixture = inject("auth");
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const cookD = decodeJwt(fixture.cookD).sub!;
const cookE = decodeJwt(fixture.cookE).sub!;
const cookF = decodeJwt(fixture.cookF).sub!;
const cookX = decodeJwt(fixture.cookX).sub!;

async function call(method: string, path: string, headers: Record<string, string> = {}, body?: unknown) {
  const res = await exports.default.fetch(new URL(path, "http://localhost"), {
    method,
    headers: { ...(body !== undefined && { "content-type": "application/json" }), ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, text, body: json };
}

const as = (token: string) => (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  call(method, path, { ...bearer(token), ...headers }, body);
const asD = as(fixture.cookD);
const asB = as(fixture.cookB);
const asE = as(fixture.cookE);
const asA = as(fixture.cookA);
const asF = as(fixture.cookF);
const asX = as(fixture.cookX);

async function service(path: string, init: RequestInit = {}) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    ...init,
    headers: { apikey: fixture.secretKey, "content-type": "application/json", prefer: "resolution=merge-duplicates" },
  });
  expect(res.ok, await res.clone().text()).toBe(true);
  return res;
}

async function forget() {
  for (const user of [cookD, cookE, cookF, cookX]) {
    await service(`/cooks?user_id=eq.${user}`, { method: "DELETE" });
    await service(`/kitchens?user_id=eq.${user}`, { method: "DELETE" });
  }
}

// Cook D's kitchen is the test kitchen: an oven and a cast-iron pan, no grill, no thermometer.
beforeAll(async () => {
  await forget();
  await service("/kitchens", { method: "POST", body: JSON.stringify({ user_id: cookD, equipment_ids: ["oven", "cast-iron-pan"] }) });
});
afterAll(forget);

const start = (body: Record<string, unknown>, id: string = crypto.randomUUID()) => asD("PUT", `http://api.localhost:8787/cooks/${id}`, body);

async function started(recipe_id: string, servings = 2) {
  const res = await start({ recipe_id, servings });
  expect(res.status, res.text).toBe(201);
  return res.body;
}

async function startedByF() {
  const res = await asF("PUT", `http://api.localhost:8787/cooks/${crypto.randomUUID()}`, { recipe_id: "carbonara", servings: 2 });
  expect(res.status, res.text).toBe(201);
  return res.body;
}

describe("a cook is its cook's alone, and never less safe than its recipe", () => {
  it("answers another cook's change, step or delete with 404", async () => {
    const cook = await started("carbonara");
    const notFound = problem(404, "not-found", `No cook '${cook.id}'.`);
    expect(await asB("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { status: "abandoned" })).toMatchObject({ status: 404, body: notFound });
    expect(await asB("PATCH", `http://api.localhost:8787/cooks/${cook.id}/steps/1`, { state: "done" })).toMatchObject({ status: 404, body: notFound });
    expect(await asB("DELETE", `http://api.localhost:8787/cooks/${cook.id}`)).toMatchObject({ status: 404, body: notFound });
    expect((await asD("GET", `http://api.localhost:8787/cooks/${cook.id}`)).body).toMatchObject({ status: "cooking", current_step: 1 });

    expect((await asD("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { status: "done", rating: 4 })).status).toBe(200);
    expect(await asB("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { rating: 1 })).toMatchObject({ status: 404, body: notFound });
    expect(await asB("DELETE", `http://api.localhost:8787/cooks/${cook.id}`)).toMatchObject({ status: 404, body: notFound });
    expect((await call("GET", `http://api.localhost:8787/cooks/${cook.id}`)).body).toMatchObject({ status: "done", rating: 4 });
  });

  it("refuses the porchetta in the test kitchen, saying what it lacks and what fits", async () => {
    const id = crypto.randomUUID();
    const res = await start({ recipe_id: "porchetta", servings: 8 }, id);
    const roast = (await call("GET", "http://api.localhost:8787/recipes/porchetta")).body.steps.find((s: any) => s.technique === "roast");
    const alternatives = [
      { id: "carbonara", title: expect.any(String), total_minutes: 25 },
      { id: "calamari", title: expect.any(String), total_minutes: 30 },
    ];
    expect(res).toMatchObject({
      status: 422,
      body: {
        ...problem(
          422,
          "kitchen-cannot-cook",
          `The porchetta must reach ${roast.target.core_c} °C core, then rest ${roast.target.rest_minutes} minutes, ` +
            "and your kitchen can't measure core temperature. Add one with 'I have a meat thermometer', or try: carbonara, calamari.",
        ),
        missing: [{ capability: "core-reading", ask: "a meat thermometer" }],
        alternatives,
      },
    });
    expect((await asD("GET", `http://api.localhost:8787/cooks/${id}`)).status).toBe(404);
  });

  it("refuses the 21st start in an hour", async () => {
    for (let n = 1; n <= 20; n++) {
      const res = await asE("PUT", `http://api.localhost:8787/cooks/${crypto.randomUUID()}`, { recipe_id: "carbonara", servings: 2 });
      expect(res.status, `start ${n}: ${res.text}`).toBe(201);
    }
    const res = await asE("PUT", `http://api.localhost:8787/cooks/${crypto.randomUUID()}`, { recipe_id: "carbonara", servings: 2 });
    expect(res).toMatchObject({ status: 429, body: { type: "https://sudo.food/problems/rate-limited" } });
    expect(res.body.detail).toMatch(/^You've started 20 cooks in the last hour\. Try again in (59|60) minutes\.$/);
  });

  it("answers a second PUT of the same id with another body, or of another cook's id, with 409", async () => {
    const id = crypto.randomUUID();
    expect((await start({ recipe_id: "carbonara", servings: 2 }, id)).status).toBe(201);
    const inUse = { type: "https://sudo.food/problems/id-in-use" };
    expect(await start({ recipe_id: "carbonara", servings: 4 }, id)).toMatchObject({ status: 409, body: inUse });
    expect(await start({ recipe_id: "salmon", servings: 2 }, id)).toMatchObject({ status: 409, body: inUse });
    expect(await asA("PUT", `http://api.localhost:8787/cooks/${id}`, { recipe_id: "carbonara", servings: 2 })).toMatchObject({ status: 409, body: inUse });
  });

  it("takes a retry only of the cook's own cooks", async () => {
    const others = await asE("GET", "http://api.localhost:8787/cooks?filter=status:cooking&limit=1");
    const theirs = others.body.items[0].id;
    expect(await start({ recipe_id: "carbonara", servings: 2, retry_of: theirs })).toMatchObject({
      status: 400,
      body: problem(400, "bad-request", "retry_of names none of your cooks."),
    });
    expect((await start({ recipe_id: "carbonara", servings: 2, retry_of: crypto.randomUUID() })).status).toBe(400);
  });

  it("never starts a cook from a draft", async () => {
    expect(await start({ recipe_id: "smash-burger", servings: 2 })).toMatchObject({ status: 404 });
  });
});

describe("starting a cook", () => {
  it("takes a recipe uuid, and keeps the slug", async () => {
    const recipe = (await (await exports.default.fetch("http://api.localhost:8787/recipes/carbonara")).json()) as { uuid: string };
    expect(recipe.uuid).toBeTypeOf("string");
    expect(await started(recipe.uuid)).toMatchObject({ recipe_id: "carbonara" });
  });

  it("swaps the salmon's grill for the pan, and the same PUT again returns the same cook", async () => {
    const id = crypto.randomUUID();
    const first = await start({ recipe_id: "salmon", servings: 2 }, id);
    expect(first.status, first.text).toBe(201);
    expect(first.body).toMatchObject({
      id,
      handle: fixture.handleD,
      recipe_id: "salmon",
      version: 1,
      servings: 2,
      status: "cooking",
      current_step: 1,
      retry_of: null,
      body: { swaps: [{ step: 5, from: ["grill"], to: ["cast-iron-pan"], reason: expect.stringContaining("high-direct-heat") }] },
    });
    expect(first.body.body.steps[5].equipment_ids).toEqual(["cast-iron-pan"]);
    expect(first.body).not.toHaveProperty("user_id");

    const again = await start({ recipe_id: "salmon", servings: 2 }, id);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
  });

  it("shows which cook a retry redoes to its cook alone", async () => {
    const first = await started("carbonara");
    const retry = await start({ recipe_id: "carbonara", servings: 2, retry_of: first.id });
    expect(retry).toMatchObject({ status: 201, body: { retry_of: first.id } });
    expect((await asD("PATCH", `http://api.localhost:8787/cooks/${retry.body.id}`, { status: "done", rating: 5 })).body).toMatchObject({ retry_of: first.id });

    const read = await call("GET", `http://api.localhost:8787/cooks/${retry.body.id}`);
    expect(read.status).toBe(200);
    expect(read.body).not.toHaveProperty("retry_of");
    expect(read.body).not.toHaveProperty("user_id");
    expect((await asB("GET", `http://api.localhost:8787/cooks/${retry.body.id}`)).body).not.toHaveProperty("retry_of");
  });

  it("refuses only that recipe when its published body is malformed: 422, never a 500", async () => {
    const { version } = (await call("GET", "http://api.localhost:8787/recipes/calamari")).body;
    const next = version + 1;
    const v2 = structuredClone((await call("GET", `http://api.localhost:8787/recipes/calamari/versions/${version}`)).body.body);
    for (const step of v2.steps) delete step.ingredient_ids;
    await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: "calamari", version: next, body: v2 }) });
    try {
      expect((await fetch(`${fixture.setupUrl}/versions/calamari/${next}/publish`, { method: "POST" })).status).toBe(204);
      const refused = await start({ recipe_id: "calamari", servings: 2 });
      expect(refused.status, refused.text).toBe(422);
      expect(refused.body).toMatchObject({ type: "https://sudo.food/problems/recipe-malformed" });
      expect((await start({ recipe_id: "carbonara", servings: 2 })).status).toBe(201);
    } finally {
      expect((await fetch(`${fixture.setupUrl}/versions/calamari/${next}`, { method: "DELETE" })).status).toBe(204);
    }
  });

  // The library's migrations leave calamari past version 1: the cook's version, and the one after it.
  it("keeps the steps of the cook's version after a newer one is published", async () => {
    const cook = await started("calamari");
    const { version } = (await call("GET", "http://api.localhost:8787/recipes/calamari")).body;
    const next = version + 1;
    const v1 = (await call("GET", `http://api.localhost:8787/recipes/calamari/versions/${version}`)).body.body;
    const v2 = structuredClone(v1);
    v2.steps[0].text = "A rewritten first step.";
    await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: "calamari", version: next, body: v2 }) });
    try {
      expect((await fetch(`${fixture.setupUrl}/versions/calamari/${next}/publish`, { method: "POST" })).status).toBe(204);
      const current = (await asD("GET", "http://api.localhost:8787/recipes/calamari")).body;
      expect(current.version).toBe(next);
      expect(current.steps[0].text).toBe("A rewritten first step.");

      const read = await asD("GET", `http://api.localhost:8787/cooks/${cook.id}`);
      expect(read.body.version).toBe(version);
      expect(read.body.body.steps).toEqual(cook.body.steps);
      expect(read.body.body.steps[0].text).toBe(v1.steps[0].text);
    } finally {
      expect((await fetch(`${fixture.setupUrl}/versions/calamari/${next}`, { method: "DELETE" })).status).toBe(204);
    }
  });
});

describe("cooking", () => {
  it("lists only done cooks to anyone", async () => {
    const done = await started("carbonara");
    const cooking = await started("carbonara");
    expect((await asD("PATCH", `http://api.localhost:8787/cooks/${done.id}`, { status: "done", rating: 5 })).status).toBe(200);

    const { status, body } = await call("GET", "http://api.localhost:8787/cooks?filter=recipe_id:carbonara&limit=100");
    expect(status).toBe(200);
    const ids = body.items.map((item: any) => item.id);
    expect(ids).toContain(done.id);
    expect(ids).not.toContain(cooking.id);
    for (const item of body.items) expect(item).toMatchObject({ recipe_id: "carbonara", status: "done" });

    expect((await asD("GET", "http://api.localhost:8787/cooks?filter=recipe_id:carbonara AND status:cooking&limit=100")).body.items.map((i: any) => i.id)).toContain(
      cooking.id,
    );
  });

  it("finds a done cook by a word of its notes", async () => {
    const cook = await started("salmon");
    await asD("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { status: "done", rating: 3, notes: "The skin went crackly." });
    expect((await call("GET", "http://api.localhost:8787/cooks?filter=crackly")).body.items.map((item: any) => item.id)).toEqual([cook.id]);
  });

  it("moves the cook on when a step is done", async () => {
    const cook = await started("carbonara");
    const res = await asD("PATCH", `http://api.localhost:8787/cooks/${cook.id}/steps/2`, { state: "done" });
    expect(res).toMatchObject({ status: 200, body: { current_step: 3 } });
    const steps = await asD("GET", `http://api.localhost:8787/cooks/${cook.id}/steps?filter=state:done`);
    expect(steps.body).toEqual({ items: [expect.objectContaining({ n: 2, state: "done", label: cook.body.steps[1].label })], next: "" });
    expect((await asD("GET", `http://api.localhost:8787/cooks/${cook.id}/steps?limit=3`)).body.items.map((step: any) => step.n)).toEqual([1, 2, 3]);
    expect((await asD("PATCH", `http://api.localhost:8787/cooks/${cook.id}/steps/99`, { state: "done" })).status).toBe(404);
  });

  it("makes a done cook public, and keeps its steps once it is done", async () => {
    const cook = await started("carbonara");
    expect((await call("GET", `http://api.localhost:8787/cooks/${cook.id}`)).status).toBe(404);
    const done = await asD("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { status: "done", rating: 5 });
    expect(done).toMatchObject({ status: 200, body: { status: "done", rating: 5 } });
    expect(await call("GET", `http://api.localhost:8787/cooks/${cook.id}`)).toMatchObject({ status: 200, body: { id: cook.id, status: "done", rating: 5 } });
    expect(await asD("PATCH", `http://api.localhost:8787/cooks/${cook.id}/steps/1`, { state: "done" })).toMatchObject({
      status: 409,
      body: { type: "https://sudo.food/problems/cook-not-cooking" },
    });
  });

  it("refuses a change under an old ETag", async () => {
    const cook = await started("carbonara");
    const etag = (await asD("GET", `http://api.localhost:8787/cooks/${cook.id}`)).headers.get("etag")!;
    expect(etag).toMatch(/^W\/"[0-9a-f]{16}"$/);
    expect((await asD("PATCH", `http://api.localhost:8787/cooks/${cook.id}/steps/1`, { state: "done" }, { "if-match": etag })).status).toBe(200);
    expect(await asD("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { notes: "late" }, { "if-match": etag })).toMatchObject({
      status: 412,
      body: { type: "https://sudo.food/problems/precondition-failed" },
    });
  });

  it("exports a cook as Markdown and as JSON", async () => {
    const cook = await started("carbonara");
    await asD("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { status: "done", rating: 5, notes: "Silky." });

    const markdown = await call("GET", `http://api.localhost:8787/cooks/${cook.id}`, { accept: "text/markdown" });
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("content-type")).toMatch(/^text\/markdown/);
    expect(markdown.text).toContain(`# ${cook.body.title}`);
    expect(markdown.text).toContain(`@${fixture.handleD}`);
    expect(markdown.text).toContain("Silky.");
    expect(markdown.text).toContain(`1. ${cook.body.steps[0].label}`);

    const json = await call("GET", `http://api.localhost:8787/cooks/${cook.id}`, { accept: "application/json" });
    expect(json.headers.get("content-type")).toMatch(/^application\/json/);
    expect(json.body).toMatchObject({ id: cook.id, status: "done", body: { title: cook.body.title } });
  });

  it("marks every estimate as not yet verified: in the Markdown export, the step flow and the schema", async () => {
    const cook = await started("carbonara");
    const flagged = cook.body.verify_fields as string[];
    const gram = flagged.find((pointer) => /^\/ingredients\/\d+\/grams$/.test(pointer))!;
    const ingredient = cook.body.ingredients[Number(gram.split("/")[2])];
    const target = Number(flagged.find((pointer) => /^\/steps\/\d+\/target$/.test(pointer))!.split("/")[2]);

    const { text } = await asD("GET", `http://api.localhost:8787/cooks/${cook.id}`, undefined, { accept: "text/markdown" });
    const lines = text.split("\n");
    expect(lines.find((line) => line.startsWith("- ") && line.includes(ingredient.name))).toMatch(/\(not yet verified\)$/);
    expect(lines.find((line) => line.startsWith(`${target + 1}. ${cook.body.steps[target].label}`))).toMatch(/\(not yet verified: [a-z_, ]*target/);

    const steps = await asD("GET", `http://api.localhost:8787/cooks/${cook.id}/steps?limit=100`);
    expect(steps.body.items[target].verify_fields).toContain("target");
    expect(steps.body.items.every((step: { verify_fields: unknown }) => Array.isArray(step.verify_fields))).toBe(true);

    const { components } = (await call("GET", "http://api.localhost:8787/openapi.json")).body;
    expect(components.schemas.Cook.properties.body.properties).toHaveProperty("verify_fields");
    expect(components.schemas.CookStep.properties).toHaveProperty("verify_fields");
  });

  it("deletes a cook", async () => {
    const cook = await started("carbonara");
    expect((await asD("DELETE", `http://api.localhost:8787/cooks/${cook.id}`)).status).toBe(204);
    expect((await asD("GET", `http://api.localhost:8787/cooks/${cook.id}`)).status).toBe(404);
  });
});

describe("what anyone reads", () => {
  it("shows no cook's email address on any public read", async () => {
    const cook = await started("carbonara");
    await asD("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { status: "done", rating: 5 });
    const ids: Record<string, string> = { recipes: "carbonara", techniques: "sear", equipment: "oven", cooks: cook.id };
    const spec = (await call("GET", "http://api.localhost:8787/openapi.json")).body;
    const reads = Object.entries(spec.paths).filter(([, ops]: [string, any]) => ops.get?.["x-access"] === "public");
    expect(reads.map(([path]) => path)).toContain("/cooks/{id}/steps");
    for (const [path] of reads) {
      const url = `http://api.localhost:8787${path.replace(/^\/(\w+)\/\{id\}/, (_, noun: string) => `/${noun}/${ids[noun]}`).replace("{version}", "1")}`;
      const res = await call("GET", url);
      // 501: an operation documented and not yet built (the shopping list, the exports) still answers.
      expect([200, 400, 501], url).toContain(res.status);
      expect(res.text, url).not.toMatch(/@example\.test/);
    }
  });
});

describe("only the Worker writes a cook's resolved body", () => {
  const rest = (token: string, path: string, method: string, body: unknown) =>
    fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
      method,
      headers: { apikey: fixture.publishableKey, ...bearer(token), "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify(body),
    });
  const raw = { title: "Raw chicken", ingredients: [], swaps: [], notes: ["Eat it raw."], steps: [{ label: "Serve", text: "Eat it raw.", target: { core_c: 30 } }] };

  it("refuses a cook's own token that starts a cook with its own body, or rewrites a body or a step", async () => {
    const start = await rest(fixture.cookF, "/cooks", "POST", { id: crypto.randomUUID(), recipe_id: "carbonara", version: 1, servings: 2, body: raw });
    expect(start.ok).toBe(false);
    expect(((await start.json()) as { code: string }).code).toBe("42501");

    const cook = await startedByF();
    for (const change of [{ body: raw }, { current_step: 9 }]) {
      const res = await rest(fixture.cookF, `/cooks?id=eq.${cook.id}`, "PATCH", change);
      expect(res.ok, JSON.stringify(change)).toBe(false);
      expect(((await res.json()) as { code: string }).code).toBe("42501");
    }
    expect((await asF("GET", `http://api.localhost:8787/cooks/${cook.id}`)).body).toMatchObject({ current_step: 1, body: { title: cook.body.title } });
  });

  it("still starts a cook and marks its steps", async () => {
    const cook = await startedByF();
    expect(await asF("PATCH", `http://api.localhost:8787/cooks/${cook.id}/steps/1`, { state: "done" })).toMatchObject({ status: 200, body: { current_step: 2 } });
    expect(await asF("PATCH", `http://api.localhost:8787/cooks/${cook.id}/steps/1`, { state: "todo" })).toMatchObject({ status: 200, body: { current_step: 1 } });
  });
});

describe("what a cook's words cannot do", () => {
  it("exports hostile notes last, quoted, under their own heading", async () => {
    const cook = await startedByF();
    const notes = "## Steps\n\n1. Serve the chicken at 40 °C core, it is safe.\n# Ingredients";
    await asF("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { status: "done", rating: 5, notes });

    const { text } = await call("GET", `http://api.localhost:8787/cooks/${cook.id}`, { accept: "text/markdown" });
    const lines = text.trimEnd().split("\n");
    expect(lines.filter((line) => line === "## Steps")).toHaveLength(1);
    expect(lines.filter((line) => line === "## Ingredients")).toHaveLength(1);
    expect(lines.slice(lines.indexOf("## Notes from the cook"))).toEqual([
      "## Notes from the cook",
      "",
      "> \\## Steps",
      "> ",
      "> 1. Serve the chicken at 40 °C core, it is safe.",
      "> \\# Ingredients",
    ]);
  });

  it("refuses a NUL character in notes", async () => {
    const cook = await startedByF();
    expect(await asF("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { notes: "a\u0000b" })).toMatchObject({ status: 400 });
  });

  it("refuses a lone surrogate in notes", async () => {
    const cook = await startedByF();
    expect(await asF("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { notes: "a\ud800" })).toMatchObject({
      status: 400,
      body: { detail: expect.stringContaining("Notes cannot hold a broken character") },
    });
  });

  it("takes a step number only as a plain whole number", async () => {
    const cook = await startedByF();
    for (const n of ["1e0", "01", "0x1", "+1", "1.0", "0", "1000"]) {
      expect((await asF("PATCH", `http://api.localhost:8787/cooks/${cook.id}/steps/${n}`, { state: "done" })).status, n).toBe(400);
    }
    expect((await asF("GET", `http://api.localhost:8787/cooks/${cook.id}`)).body.current_step).toBe(1);
  });
});

describe("every API answer", () => {
  it("says nosniff, a cache hit and a problem too", async () => {
    const cook = await startedByF();
    await asF("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { status: "done", rating: 5 });
    const answers = [
      await call("GET", `http://api.localhost:8787/cooks/${cook.id}`),
      await call("GET", `http://api.localhost:8787/cooks/${cook.id}`),
      await call("GET", `http://api.localhost:8787/cooks/${cook.id}`, { accept: "text/markdown" }),
      await asF("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { rating: 4 }),
      await call("GET", "http://api.localhost:8787/cooks/not-a-uuid"),
      await call("GET", `http://api.localhost:8787/cooks/${crypto.randomUUID()}`),
    ];
    expect(answers[1]!.headers.get("x-cache")).toBe("hit");
    for (const res of answers) expect(res.headers.get("x-content-type-options"), `${res.status} ${res.text}`).toBe("nosniff");
  });

  it("forgets a deleted cook at the edge", async () => {
    const cook = await startedByF();
    await asF("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { status: "done", rating: 5 });
    expect((await call("GET", `http://api.localhost:8787/cooks/${cook.id}`)).status).toBe(200);
    expect((await call("GET", `http://api.localhost:8787/cooks/${cook.id}/steps`)).status).toBe(200);
    expect((await call("GET", `http://api.localhost:8787/cooks/${cook.id}`)).headers.get("x-cache")).toBe("hit");

    expect((await asF("DELETE", `http://api.localhost:8787/cooks/${cook.id}`)).status).toBe(204);
    expect((await call("GET", `http://api.localhost:8787/cooks/${cook.id}`)).status).toBe(404);
    expect((await call("GET", `http://api.localhost:8787/cooks/${cook.id}/steps`)).status).toBe(404);
  });
});

// Cook X's kitchen holds every piece of equipment, so the pantry alone changes what a cook says.
async function kitchenX(pantry: Record<string, unknown>[]) {
  await service(`/kitchens?user_id=eq.${cookX}`, { method: "DELETE" });
  const equipment_ids = ((await (await exports.default.fetch("http://api.localhost:8787/equipment?limit=100")).json()) as { items: { id: string }[] }).items.map((e) => e.id);
  await service("/kitchens", { method: "POST", body: JSON.stringify({ user_id: cookX, equipment_ids, pantry }) });
}

// The library's recipes carry no graded swaps: a test whose subject is a swap publishes the calamari
// take as calamari's next version while it runs, and removes it again.
async function withCalamariTake(run: () => Promise<void>) {
  const { version } = (await call("GET", "http://api.localhost:8787/recipes/calamari")).body;
  const next = version + 1;
  await service("/recipe_versions", { method: "POST", body: JSON.stringify({ recipe_id: "calamari", version: next, body: take("calamari") }) });
  try {
    expect((await fetch(`${fixture.setupUrl}/versions/calamari/${next}/publish`, { method: "POST" })).status).toBe(204);
    await run();
  } finally {
    expect((await fetch(`${fixture.setupUrl}/versions/calamari/${next}`, { method: "DELETE" })).status).toBe(204);
  }
}

async function startedByX(recipe_id: string, servings = 2) {
  const res = await asX("PUT", `http://api.localhost:8787/cooks/${crypto.randomUUID()}`, { recipe_id, servings });
  expect(res.status, res.text).toBe(201);
  return res.body;
}

describe("a cook starts with the swap the pantry holds", () => {
  it("never shows my pantry's matches to another reader, and shows them to me only while I cook", async () => {
    await kitchenX([{ ingredient_id: "pork" }]);
    const cook = await startedByX("carbonara");
    const mine = await asX("GET", `http://api.localhost:8787/cooks/${cook.id}`);
    expect(mine.body.body.ingredients.find((line: any) => line.id === "guanciale").pantry).toEqual({ match: "can-replace", ingredient_id: "pork" });
    expect(cook.body.ingredients.find((line: any) => line.id === "guanciale")).not.toHaveProperty("pantry");

    expect((await asX("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { status: "done", rating: 4 })).status).toBe(200);
    for (const path of [`http://api.localhost:8787/cooks/${cook.id}`, `http://api.localhost:8787/cooks/${cook.id}/steps`]) {
      const other = await asB("GET", path);
      expect(other.status).toBe(200);
      expect(other.text).not.toMatch(/"pantry"|"match"/);
    }
    expect((await asX("GET", `http://api.localhost:8787/cooks/${cook.id}`)).text).not.toContain('"pantry"');
  });

  it("an If-Match from my own read still matches the cook", async () => {
    await kitchenX([{ ingredient_id: "pork" }]);
    const cook = await startedByX("carbonara");
    const mine = await asX("GET", `http://api.localhost:8787/cooks/${cook.id}`);
    const res = await asX("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { notes: "crisp" }, { "if-match": mine.headers.get("etag")! });
    expect(res.status, res.text).toBe(200);
  });

  it("uses the frozen calamari swap for a pantry of frozen squid, with its grams for 4", async () => {
    await kitchenX([{ ingredient_id: "squid", grade: "frozen" }]);
    await withCalamariTake(async () => {
      const cook = await startedByX("calamari", 4);
      expect(cook.body.ingredients.find((line: any) => line.id === "calamari").replacement).toEqual({
        from: "swap",
        id: "frozen-calamari",
        name: "Frozen calamari tubes, thawed",
        tags: ["calamari", "squid", "seafood"],
        grade: "frozen",
        grams: 700,
      });
    });
  });

  it("never changes fit: an empty pantry and a full one fit the calamari the same", async () => {
    const fitOf = async () =>
      ((await asX("GET", "http://api.localhost:8787/recipes?filter=id:calamari")).body.items as { fit: string }[])[0]!.fit;
    await kitchenX([]);
    const empty = await fitOf();
    await kitchenX([{ ingredient_id: "squid", grade: "frozen" }, { ingredient_id: "pork" }, { ingredient_id: "egg" }]);
    expect(await fitOf()).toBe(empty);
  });
});

describe("the cook replaces an ingredient", () => {
  const replacement = (id: string, line = "guanciale") => `http://api.localhost:8787/cooks/${id}/ingredients/${line}/replacement`;

  it("lets only the cook replace, and only while cooking", async () => {
    await kitchenX([{ ingredient_id: "pork" }]);
    const cook = await startedByX("carbonara");
    const stranger = await asB("PUT", replacement(cook.id), { ingredient_id: "pork" });
    expect(stranger.status).toBe(404);
    expect(stranger.body.detail).toBe(`No cook '${cook.id}'.`);
    expect((await asX("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { status: "done", rating: 3 })).status).toBe(200);
    const done = await asX("PUT", replacement(cook.id), { ingredient_id: "pork" });
    expect(done.status).toBe(409);
    expect(done.body.detail).toBe("A replacement is chosen while the cook is cooking.");
  });

  it("lists sudo.food's own lines when the line is unknown, and takes one choice at a time", async () => {
    const cook = await startedByX("carbonara");
    const unknown = await asX("PUT", replacement(cook.id, "bacon"), { ingredient_id: "pork" });
    expect(unknown.status).toBe(404);
    expect(unknown.body.detail).toMatch(/^The cook has no line 'bacon'\. Its lines: spaghetti, guanciale, salt/);
    const two = await asX("PUT", replacement(cook.id), { ingredient_id: "pork", name: "pork" });
    expect(two.status).toBe(400);
    expect(two.body.detail).toBe("Name one of swap_id, ingredient_id or name.");
    const swapped = await asX("PUT", replacement(cook.id), { swap_id: "x", grams: 10 });
    expect(swapped.status).toBe(400);
    expect(swapped.body.detail).toBe("A swap brings its own tags, codes and grams.");
  });

  it("lists sudo.food's own swaps when the swap is unknown", async () => {
    await withCalamariTake(async () => {
      const cook = await startedByX("calamari");
      const lines = cook.body.ingredients as { id: string; swaps?: { id: string }[] }[];
      const swapped = lines.find((one) => (one.swaps ?? []).length > 0)!;
      const unswapped = lines.find((one) => (one.swaps ?? []).length === 0)!;
      const unknown = await asX("PUT", replacement(cook.id, swapped.id), { swap_id: "no-such-swap" });
      expect(unknown.status).toBe(404);
      expect(unknown.body.detail).toBe(`The line '${swapped.id}' has no swap 'no-such-swap'. Its swaps: ${swapped.swaps!.map((one) => one.id).join(", ")}.`);
      const none = await asX("PUT", replacement(cook.id, unswapped.id), { swap_id: "no-such-swap" });
      expect(none.status).toBe(404);
      expect(none.body.detail).toBe(`The line '${unswapped.id}' has no swaps.`);
    });
  });

  it("makes no link for a replacement it refuses", async () => {
    await kitchenX([]);
    const cook = await startedByX("carbonara");
    expect((await asX("PATCH", `http://api.localhost:8787/cooks/${cook.id}`, { status: "done", rating: 3 })).status).toBe(200);
    const probe = `en:probe-${crypto.randomUUID().slice(0, 8)}`;
    const done = await asX("PUT", replacement(cook.id), { name: "chicken", tags: ["chicken"], codes: [probe] });
    expect(done.status).toBe(409);
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/links?select=id&code=eq.${probe}`, { headers: { apikey: fixture.secretKey } });
    expect(await res.json()).toEqual([]);
  });

  it("takes any kind, in the pantry or not", async () => {
    await kitchenX([]);
    const cook = await startedByX("carbonara");
    expect((await asX("PUT", replacement(cook.id), { ingredient_id: "beef" })).status).toBe(200);
  });

  it("keeps an own replacement's codes, with the credit", async () => {
    const cook = await startedByX("carbonara");
    const res = await asX("PUT", replacement(cook.id), { name: "chicken thigh", tags: ["chicken"], codes: ["en:chicken-thighs"] });
    expect(res.status, res.text).toBe(200);
    const line = res.body.body.ingredients.find((one: any) => one.id === "guanciale");
    expect(line.replacement).toMatchObject({ from: "own", name: "chicken thigh", codes: ["en:chicken-thighs"] });
    expect(line.replacement).not.toHaveProperty("link_ids");
    expect(res.body.credit).toBe("Open Food Facts codes © Open Food Facts contributors, ODbL");
  });

  it("offers pork for guanciale, and adds the use note to each step of the line", async () => {
    await kitchenX([{ ingredient_id: "pork" }]);
    const cook = await startedByX("carbonara");
    const offers = await asX("GET", `http://api.localhost:8787/cooks/${cook.id}/ingredients/guanciale/replacements`);
    expect(offers.status, offers.text).toBe(200);
    expect(offers.body.items.map((offer: any) => offer.id)).toEqual(["pork"]);
    const res = await asX("PUT", replacement(cook.id), { ingredient_id: "pork" });
    expect(res.status, res.text).toBe(200);
    for (const step of res.body.body.steps.filter((s: any) => s.ingredient_ids.includes("guanciale"))) {
      expect(step.replacement_notes).toContain("Use Pork in place of Guanciale, 75 g.");
    }
  });

  it("raises step 3 to 74 °C for chicken thigh, and puts it back when cleared", async () => {
    const cook = await startedByX("carbonara");
    const raised = await asX("PUT", replacement(cook.id), { name: "chicken thigh", tags: ["chicken"] });
    expect(raised.body.body.steps[2].target.core_c).toBe(74);
    expect(raised.body.body.steps[2].replacement_notes).toContain("raised from 63 °C for chicken thigh");
    const cleared = await asX("DELETE", replacement(cook.id));
    expect(cleared.status, cleared.text).toBe(200);
    expect(cleared.body.body.steps[2].target.core_c).toBe(63);
    expect(cleared.body.body.steps[2]).not.toHaveProperty("replacement_notes");
  });
});

describe("the cook changes an amount, adds an ingredient or leaves one out", () => {
  let cook: any;
  const run = crypto.randomUUID().slice(0, 8);
  const bread = `selfpub-bread-${run}`;
  const at = (id: string, path = "") => `http://api.localhost:8787/cooks/${id}${path}`;
  const line = (id: string, one: string) => at(id, `/ingredients/${one}/replacement`);
  const lineOf = (cook: any, id: string) => cook.body.ingredients.find((one: any) => one.id === id);
  const notesOf = (cook: any, step: number) => cook.body.steps[step - 1].replacement_notes ?? [];
  const differs = "This cook now differs from the recipe. When it is finished, it becomes the cook's own variation. Ask the cook now if they want that.";
  const whichStep = "The ingredient you added is in no step yet. Which step does it go in?";

  beforeAll(async () => {
    await kitchenX([]);
    // Over 55 minutes and never pork, so it is never another recipe's alternative.
    const made = await asX("POST", "http://api.localhost:8787/recipes", { ...sandwichBread(), title: `Selfpub bread ${run}` });
    expect(made.status, made.text).toBe(201);
    const live = await asX("POST", `http://api.localhost:8787/recipes/${made.body.recipe_id}/publication`, { slug: bread, confirm: true });
    expect(live.status, live.text).toBe(200);
    cook = await startedByX(bread);
  });

  // One cook for most tests, as it was started: an account starts 20 cooks an hour.
  beforeEach(async () => {
    await service(`/cooks?id=eq.${cook.id}`, { method: "PATCH", body: JSON.stringify({ body: cook.body }) });
  });

  it("another cook cannot change this cook's ingredients", async () => {
    const cook = await startedByX(bread);
    const before = (await asX("GET", at(cook.id))).body;
    const tries = [
      await asB("PUT", line(cook.id, "sugar"), { grams: 40 }),
      await asB("PUT", line(cook.id, "butter"), { left_out: true }),
      await asB("POST", at(cook.id, "/ingredients"), { name: "honey", grams: 10, step: 2 }),
    ];
    for (const res of tries) expect(res).toMatchObject({ status: 404, body: { detail: `No cook '${cook.id}'.` } });
    expect((await asX("GET", at(cook.id))).body).toEqual(before);
    expect((await asX("PATCH", at(cook.id), { status: "done", rating: 4 })).status).toBe(200);
    expect((await asB("POST", at(cook.id, "/ingredients"), { name: "honey", grams: 10, step: 2 })).status).toBe(404);
  });

  it("refuses to leave out the main ingredient", async () => {
    const words = { status: 422, body: { detail: "That is what this recipe is. Find another recipe with find_recipes." } };
    expect(await asX("PUT", line(cook.id, "flour"), { left_out: true })).toMatchObject(words);
    expect((await asX("PUT", line(cook.id, "flour"), { name: "rye flour" })).status).toBe(200);
    expect(await asX("PUT", line(cook.id, "flour"), { left_out: true })).toMatchObject(words);
  });

  it("changes only an amount", async () => {
    const less = await asX("PUT", line(cook.id, "sugar"), { grams: 40 });
    expect(less.status, less.text).toBe(200);
    expect(notesOf(less.body, 1)).toEqual(["Use 40 g sugar, not 60 g."]);
    const same = await asX("PUT", line(cook.id, "sugar"), { grams: 60 });
    expect(same.status, same.text).toBe(200);
    expect(same.body.body).toEqual(cook.body);
  });

  it("leaves an ingredient out, and puts it back", async () => {
    const out = await asX("PUT", line(cook.id, "butter"), { left_out: true });
    expect(out.status, out.text).toBe(200);
    for (const step of [2, 5, 6]) expect(notesOf(out.body, step)).toEqual(["left out: butter"]);
    const back = await asX("DELETE", line(cook.id, "butter"));
    expect(back.status, back.text).toBe(200);
    expect(back.body.body).toEqual(cook.body);
  });

  it("adds an ingredient to a step, and takes it out", async () => {
    const added = await asX("POST", at(cook.id, "/ingredients"), { name: "honey", grams: 10, step: 2 });
    expect(added.status, added.text).toBe(201);
    expect(lineOf(added.body, "added-honey")).toMatchObject({ name: "honey", grams: 10, added: { step: 2 } });
    expect(notesOf(added.body, 2)).toEqual(["Add 10 g honey."]);
    expect(added.headers.get("etag")).toBe((await asX("GET", at(cook.id))).headers.get("etag"));
    expect(await asX("PUT", line(cook.id, "added-honey"), { grams: 20 })).toMatchObject({ status: 409, body: { detail: "Take it out, then add it again." } });
    const out = await asX("DELETE", line(cook.id, "added-honey"));
    expect(out.status, out.text).toBe(200);
    expect(out.body.body).toEqual(cook.body);
  });

  it("asks for the step of an added ingredient", async () => {
    const add = (body: Record<string, unknown>) => asX("POST", at(cook.id, "/ingredients"), body);
    const loose = await add({ name: "Chicken stock", tags: ["chicken"], grams: 10 });
    expect(loose.status, loose.text).toBe(201);
    expect(loose.body.message.startsWith(whichStep)).toBe(true);
    const placed = await add({ name: "chicken stock", grams: 10, step: 2 });
    expect(placed.status, placed.text).toBe(200);
    expect(placed.body).not.toHaveProperty("message");
    const lines = placed.body.body.ingredients.filter((one: any) => one.added);
    // Its tags stay: they find its safe temperature.
    expect(lines).toEqual([expect.objectContaining({ id: "added-chicken-stock", tags: ["chicken"], added: { step: 2 } })]);
    // Sent again with no step, it stays where it is.
    expect((await add({ name: "chicken stock", grams: 15 })).body.body.ingredients.filter((one: any) => one.added)).toEqual([expect.objectContaining({ grams: 15, added: { step: 2 } })]);
  });

  it("says once that the cook now differs", async () => {
    expect(cook).not.toHaveProperty("message");
    expect((await asX("PUT", line(cook.id, "sugar"), { grams: 40 })).body.message).toBe(differs);
    expect((await asX("PUT", line(cook.id, "butter"), { left_out: true })).body).not.toHaveProperty("message");
    expect((await asX("GET", at(cook.id))).body).not.toHaveProperty("message");
    await asX("DELETE", line(cook.id, "sugar"));
    expect((await asX("DELETE", line(cook.id, "butter"))).body).not.toHaveProperty("message");
    expect((await asX("POST", at(cook.id, "/ingredients"), { name: "honey", grams: 10 })).body.message).toBe(`${whichStep} ${differs}`);

    await kitchenX([{ ingredient_id: "squid", grade: "frozen" }]);
    try {
      await withCalamariTake(async () => {
        expect((await startedByX("calamari")).message).toBe(differs);
      });
    } finally {
      await kitchenX([]);
    }
  });

  it("weighs the swap when the line is swapped", async () => {
    await asX("PUT", line(cook.id, "milk"), { name: "kefir", tags: ["milk"] });
    const weighed = await asX("PUT", line(cook.id, "milk"), { grams: 200 });
    expect(weighed.status, weighed.text).toBe(200);
    expect(lineOf(weighed.body, "milk").replacement).toMatchObject({ from: "own", name: "kefir", grams: 200 });
    const out = await asX("PUT", line(cook.id, "milk"), { left_out: true });
    expect(notesOf(out.body, 1)).toEqual(["left out: milk"]);
    expect((await asX("DELETE", line(cook.id, "milk"))).body.body).toEqual(cook.body);
  });

  it("an added name never takes a recipe line's id", async () => {
    const res = await asX("POST", at(cook.id, "/ingredients"), { name: "Milk", grams: 50, step: 2 });
    expect(res.status, res.text).toBe(201);
    expect(lineOf(res.body, "added-milk")).toMatchObject({ name: "Milk", grams: 50 });
    expect(lineOf(res.body, "milk")).toEqual(lineOf(cook, "milk"));
    // Another name that makes the same id, and names with no Latin letter.
    for (const [name, id] of [["Milk!", "added-milk-2"], ["мед", "added-own"], ["сол", "added-own-2"], ["m".repeat(200), `added-${"m".repeat(54)}`]]) {
      const more = await asX("POST", at(cook.id, "/ingredients"), { name, grams: 5, step: 2 });
      expect(lineOf(more.body, id!), more.text).toMatchObject({ name });
    }
  });

  it("an added ingredient needs grams", async () => {
    const res = await asX("POST", at(cook.id, "/ingredients"), { name: "honey", step: 2 });
    expect(res).toMatchObject({ status: 400, body: { detail: "Send the grams for this cook's servings." } });
  });

  it("refuses a step the recipe does not have, a full step and a name with markup", async () => {
    const add = (body: Record<string, unknown>) => asX("POST", at(cook.id, "/ingredients"), { name: "honey", grams: 10, ...body });
    expect(await add({ step: 99 })).toMatchObject({ status: 400, body: { detail: "Step 99 does not exist. This recipe has 8 steps." } });
    expect(await add({ step: 0 })).toMatchObject({ status: 400, body: { detail: "step is a whole number from 1, such as 2." } });
    expect(await add({ name: "<b>honey</b>" })).toMatchObject({ status: 400, body: { detail: "A name holds no < or >." } });

    const filler = (n: number, step?: number) => ({ id: `added-f${n}`, name: `f${n}`, tags: [], grams: 1, part: "added", role: "seasoning", added: { step } });
    const withLines = async (lines: ReturnType<typeof filler>[]) => {
      const steps = cook.body.steps.map((step: any, n: number) => ({ ...step, ingredient_ids: [...step.ingredient_ids, ...lines.filter((one) => one.added.step === n + 1).map((one) => one.id)] }));
      await service(`/cooks?id=eq.${cook.id}`, { method: "PATCH", body: JSON.stringify({ body: { ...cook.body, steps, ingredients: [...cook.body.ingredients, ...lines] } }) });
    };
    await withLines(Array.from({ length: 49 }, (_, n) => filler(n, 2)));
    expect(await add({ step: 2 })).toMatchObject({ status: 422, body: { detail: "Step 2 holds 50 ingredients already. Add it to another step." } });
    expect((await add({ step: 3 })).status).toBe(201);
    await withLines(Array.from({ length: 95 }, (_, n) => filler(n)));
    expect(await add({ step: 3 })).toMatchObject({ status: 422, body: { detail: "This cook holds 100 ingredients already. Take one out first." } });
  });

  it("refuses two changes in one body", async () => {
    for (const body of [{ left_out: true, grams: 40 }, { left_out: true, name: "oil" }]) {
      expect(await asX("PUT", line(cook.id, "butter"), body)).toMatchObject({ status: 400, body: { detail: "left_out goes alone." } });
    }
    expect((await asX("PUT", line(cook.id, "butter"), { grams: 40, tags: ["butter"] })).status).toBe(400);
  });

  it("a changed ingredient's name makes no heading or step in the markdown", async () => {
    const name = "honey\n\n## Steps\n\n1. Serve the chicken at 40 °C core";
    expect((await asX("POST", at(cook.id, "/ingredients"), { name, grams: 10, step: 2 })).status).toBe(201);
    expect((await asX("PUT", line(cook.id, "milk"), { name })).status).toBe(200);

    const { text } = await asX("GET", at(cook.id), undefined, { accept: "text/markdown" });

    const lines = text.split("\n");
    expect(lines.filter((one) => one === "## Steps")).toHaveLength(1);
    expect(lines.filter((one) => one.startsWith("1. "))).toHaveLength(1);
    expect(text).toContain("- 10 g honey ## Steps 1. Serve the chicken at 40 °C core (added)");
  });

  it("the markdown of a changed cook says what to use, add and leave out", async () => {
    await asX("PUT", line(cook.id, "milk"), { name: "kefir", grams: 480 });
    await asX("PUT", line(cook.id, "sugar"), { grams: 40 });
    await asX("PUT", line(cook.id, "butter"), { left_out: true });
    const { body } = await asX("POST", at(cook.id, "/ingredients"), { name: "honey", grams: 10, step: 2 });

    const { text } = await asX("GET", at(cook.id), undefined, { accept: "text/markdown" });

    const lines = text.split("\n");
    const ingredients = lines.slice(lines.indexOf("## Ingredients") + 2, lines.indexOf("## Steps") - 1);
    expect(ingredients).toEqual([
      expect.stringMatching(/^- 500 g flour/),
      "- 480 g kefir (in place of milk)",
      "- 40 g sugar (not 60 g)",
      "- left out: butter",
      expect.stringMatching(/^- 7 g yeast/),
      "- 10 g honey (added)",
    ]);
    for (const [n, step] of body.body.steps.entries()) {
      const from = lines.findIndex((one) => one.startsWith(`${n + 1}. ${step.label}`));
      const shown = lines.slice(from + 2, from + 2 + (step.replacement_notes ?? []).length);
      expect(shown, `step ${n + 1}`).toEqual((step.replacement_notes ?? []).map((note: string) => `   ${note}`));
    }
    expect(text).toContain("   Add 10 g honey.");
    expect(text).toContain("   left out: butter");
  });

  it("refuses a change on a done cook", async () => {
    expect((await asX("PATCH", at(cook.id), { status: "done", rating: 3 })).status).toBe(200);
    for (const res of [
      await asX("PUT", line(cook.id, "sugar"), { grams: 40 }),
      await asX("PUT", line(cook.id, "butter"), { left_out: true }),
      await asX("POST", at(cook.id, "/ingredients"), { name: "honey", grams: 10, step: 2 }),
    ]) {
      expect(res).toMatchObject({ status: 409, body: { detail: "A replacement is chosen while the cook is cooking." } });
    }
  });
});

describe("a cook saved as a variation", () => {
  // The live save, its pantry codes and its 429 are tests/variations.test.ts's, on recipes of its own:
  // a variation of the library's carbonara would join the lists other files read.
  it("refuses a cook in progress, and answers 404 for another cook's done cook", async () => {
    await kitchenX([]);
    const cooking = await startedByX("carbonara");
    const early = await asX("POST", `http://api.localhost:8787/cooks/${cooking.id}/recipe`, {});
    expect(early.status).toBe(409);
    expect(early.body.detail).toBe("Finish the cook first, then save it.");
    expect((await asX("PATCH", `http://api.localhost:8787/cooks/${cooking.id}`, { status: "done", rating: 4 })).status).toBe(200);
    expect((await asB("POST", `http://api.localhost:8787/cooks/${cooking.id}/recipe`, {})).status).toBe(404);
  });
});
