import { env, exports } from "cloudflare:workers";
import { OpenAPIHono } from "@hono/zod-openapi";
import { describe, expect, inject, it } from "vitest";
import { routes } from "../src/api/app.ts";
import { onError, validationHook } from "../src/api/errors.ts";
import { addCookRoutes } from "../src/api/routes/cooks.ts";
import { addCookAccess, type ApiEnv } from "../src/auth/verify.ts";
import { catalog } from "../src/domain/catalog.ts";
import { randomSuffix } from "../src/domain/session.ts";
import { scale } from "../src/domain/scale.ts";

const fixture = inject("auth");
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

function call(method: string, path: string, token: string | undefined, body?: unknown) {
  const headers: Record<string, string> = token ? bearer(token) : {};
  if (body !== undefined) headers["content-type"] = "application/json";
  return exports.default.fetch(`http://localhost${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function ok(res: Response, status = 200): Promise<any> {
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(status);
  return body;
}

async function error(res: Response, status: number): Promise<string> {
  const body = (await res.json()) as any;
  expect(res.status, JSON.stringify(body)).toBe(status);
  return body.error.message;
}

const start = (recipe: string, serves?: number, token = fixture.cookA) =>
  call("POST", "/v1/cooks", token, serves === undefined ? { recipe } : { recipe, serves });
const next = (code: string, body: unknown = {}, token = fixture.cookA) => call("POST", `/v1/cooks/${encodeURIComponent(code)}/next`, token, body);
const answer = (code: string, given: string, token = fixture.cookA) =>
  call("POST", `/v1/cooks/${encodeURIComponent(code)}/answer`, token, { answer: given });
const status = (code: string, token = fixture.cookA) => call("GET", `/v1/cooks/${encodeURIComponent(code)}`, token);
const myCooks = (token = fixture.cookA) => call("GET", "/v1/cooks?limit=100", token);

async function age(code: string, days: number) {
  const res = await fetch(fixture.ageUrl, { method: "POST", body: JSON.stringify({ code, days }) });
  expect(res.status).toBe(204);
}

// Straight at PostgREST, past the Worker, with a cook's own token or the service role's key.
const rest = (path: string, init: RequestInit, key?: string) =>
  fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    ...init,
    headers: { ...(key ? { apikey: key } : bearer(fixture.cookA)), "content-type": "application/json", prefer: "return=representation" },
  });

const cookAId = JSON.parse(atob(fixture.cookA.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).sub as string;

describe("starting a cook", () => {
  it("returns a code and step 1 with its weights scaled", async () => {
    const cook = await ok(await start("carbonara", 4), 201);
    const weights = new Map(scale(catalog.get("carbonara")!, 4).ingredients.map((weight) => [weight.id, weight]));

    expect(cook.code).toMatch(/^carbonara-[a-z2-7]{6}$/);
    expect(cook).toMatchObject({ recipe_id: "carbonara", serves: 4, state: "cooking", step_number: 1, steps_total: 8, question: null, message: null });
    expect(cook.step.label).toBe("Cut");
    for (const use of cook.step.uses) {
      expect(use.grams).toBe(weights.get(use.id)!.grams);
      expect(use.grams_exact).toBe(weights.get(use.id)!.grams_exact);
    }
  });

  it("cooks the base servings when serves is left out", async () => {
    expect((await ok(await start("porchetta"), 201)).serves).toBe(8);
  });

  it("refuses a draft, an unknown recipe and servings out of range", async () => {
    expect(await error(await start("smash-burger"), 409)).toBe("That recipe is still a draft, so it can't be cooked yet.");
    expect(await error(await start("porchetto"), 404)).toBe("No recipe 'porchetto'. Did you mean 'porchetta'?");
    expect(await error(await start("carbonara", 0), 400)).toBe("Servings must be between 1 and 100.");
    expect(await error(await start("carbonara", 101), 400)).toBe("Servings must be between 1 and 100.");
  });

  it("needs a sign-in", async () => {
    expect((await start("carbonara", 2, "")).status).toBe(401);
    expect((await call("GET", "/v1/cooks", undefined)).status).toBe(401);
  });

  it("retries a code that is taken", async () => {
    const taken = randomSuffix();
    const fresh = randomSuffix();
    const suffixes = [taken, taken, fresh];
    const app = addCookRoutes(addCookAccess(new OpenAPIHono<ApiEnv>({ defaultHook: validationHook }), routes), () => suffixes.shift()!);
    app.onError(onError);
    const post = () =>
      app.request("http://localhost/v1/cooks", { method: "POST", headers: { ...bearer(fixture.cookA), "content-type": "application/json" }, body: '{"recipe":"salmon"}' }, env);

    expect((await ok(await post(), 201)).code).toBe(`salmon-${taken}`);
    expect((await ok(await post(), 201)).code).toBe(`salmon-${fresh}`);
  });
});

describe("walking the steps", () => {
  it("asks at the checkpoint, gives the fix, and finishes after the last step", async () => {
    const { code } = await ok(await start("carbonara", 2), 201);
    for (let step = 2; step <= 7; step++) expect((await ok(await next(code))).step_number).toBe(step);

    expect(await error(await answer(code, "yes"), 409)).toBe("There's no question waiting. Say next to go on.");

    const asked = await ok(await next(code));
    expect(asked).toMatchObject({ step_number: 7, question: { text: "Is the sauce silky and coating the pasta?", answers: ["yes", "partly", "no"] } });
    expect(asked.message).toBe("Is the sauce silky and coating the pasta? Answer yes, partly or no with cook_answer.");

    const partly = await ok(await answer(code, "partly"));
    expect(partly).toMatchObject({ step_number: 7, message: "Add another splash of hot pasta water and keep tossing, off the heat." });
    const no = await ok(await answer(code, "no"));
    expect(no.message).toBe("Add another splash of hot pasta water and keep tossing, off the heat. Still stuck? Ask debug_dinner.");
    expect(await error(await answer(code, "maybe"), 400)).toBe("answer is yes, partly or no.");

    expect(await ok(await answer(code, "yes"))).toMatchObject({ step_number: 8, question: null, state: "cooking" });
    const done = await ok(await next(code));
    expect(done).toMatchObject({ state: "finished", step: null });
    expect(done.message).toBe(`That was the last step: ${catalog.get("carbonara")!.title} is done. Log how it went with finish_cook('${code}').`);
    expect(await ok(await status(code))).toMatchObject({ state: "finished" });
  });

  it("pauses porchetta at the dry-salt step and resumes there by the suffix alone", async () => {
    const { code } = await ok(await start("porchetta", 4), 201);
    await ok(await next(code));
    await ok(await next(code));

    const waiting = await ok(await next(code));
    expect(waiting).toMatchObject({ state: "waiting", step_number: 3 });
    expect(Date.parse(waiting.wait_until) - Date.now()).toBeGreaterThan(23.9 * 3_600_000);
    expect(waiting.message).toBe(
      `Waiting: dry-salt the skin until ${waiting.wait_until.slice(0, 16).replace("T", " ")} UTC. Say 'continue ${code}' when it's done.`,
    );
    expect((await ok(await next(code))).message).toBe(waiting.message);
    expect((await ok(await status(code))).message).toBe(waiting.message);

    const suffix = code.slice(-6);
    const resumed = await ok(await next(suffix, { confirm_wait: true }));
    expect(resumed).toMatchObject({ code, state: "cooking", step_number: 3, wait_until: null });
    expect(resumed.step.label).toBe("Dry-salt the skin");
    expect((await ok(await next(code))).step_number).toBe(4);
  });

  it("takes next with no body at all", async () => {
    const { code } = await ok(await start("salmon", 2), 201);
    const res = await exports.default.fetch(`http://localhost/v1/cooks/${code}/next`, { method: "POST", headers: bearer(fixture.cookA) });
    expect((await ok(res)).step_number).toBe(2);
  });

  it("lists the cook's open sessions, not finished or expired ones", async () => {
    const open = (await ok(await start("doner", 2), 201)).code;
    const expired = (await ok(await start("doner", 2), 201)).code;
    await age(expired, 8);
    const listed = (await ok(await myCooks())).items.map((item: any) => item.code);

    expect(listed).toContain(open);
    expect(listed).not.toContain(expired);
    expect((await ok(await myCooks())).items.find((item: any) => item.code === open)).toMatchObject({
      recipe_id: "doner",
      title: catalog.get("doner")!.title,
      state: "cooking",
      step_number: 1,
      steps_total: 12,
    });
  });

  it("answers an expired session with its message on every call", async () => {
    const { code } = await ok(await start("porchetta", 2), 201);
    await age(code, 7.5);
    const message = "This cook session expired. Start it again with cook('porchetta').";

    expect(await error(await status(code), 410)).toBe(message);
    expect(await error(await next(code), 410)).toBe(message);
    expect(await error(await answer(code, "yes"), 410)).toBe(message);
  });
});

describe("another cook's session", () => {
  it("cannot be read, advanced or answered", async () => {
    const { code } = await ok(await start("carbonara", 2), 201);
    const message = `No cook with code '${code}'. See your open cooks with my_cooks.`;

    expect(await error(await status(code, fixture.cookB), 404)).toBe(message);
    expect(await error(await next(code, {}, fixture.cookB), 404)).toBe(message);
    expect(await error(await answer(code, "yes", fixture.cookB), 404)).toBe(message);
    expect(await error(await next(code.slice(-6), { confirm_wait: true }, fixture.cookB), 404)).toBe(
      `No cook with code '${code.slice(-6)}'. See your open cooks with my_cooks.`,
    );
    expect((await ok(await myCooks(fixture.cookB))).items.map((item: any) => item.code)).not.toContain(code);
    expect((await ok(await status(code))).step_number).toBe(1);
  });
});

describe("a crafted code", () => {
  for (const code of ["x' or '1'='1", "carbonara-aaaaaa;drop table cook_sessions", "*", "a".repeat(10_000), "pörchetta-7f3k2q", "🍝"]) {
    it(`gets the plain not-found message: ${code.slice(0, 24)}`, async () => {
      const shown = code.length > 60 ? `${code.slice(0, 60)}…` : code;
      const message = `No cook with code '${shown}'. See your open cooks with my_cooks.`;
      expect(await error(await status(code), 404)).toBe(message);
      expect(await error(await next(code), 404)).toBe(message);
      expect(await error(await answer(code, "yes"), 404)).toBe(message);
    });
  }
});

describe("cook sessions straight at the database", () => {
  it("refuse a cook's own token for inserts and updates", async () => {
    const { code } = await ok(await start("carbonara", 2), 201);
    const insert = await rest("/cook_sessions", {
      method: "POST",
      body: JSON.stringify({ code: `carbonara-${randomSuffix()}`, recipe_id: "carbonara", serves: 2, state: "cooking", step: 1 }),
    });
    expect(insert.status).toBe(403);
    const skip = await rest(`/cook_sessions?code=eq.${code}`, { method: "PATCH", body: JSON.stringify({ step: 8 }) });
    expect(skip.status).toBe(403);

    expect((await ok(await status(code))).step_number).toBe(1);
  });

  it("an idle session cannot be revived by any route", async () => {
    const { code } = await ok(await start("porchetta", 2), 201);
    await ok(await next(code));
    await ok(await next(code));
    await ok(await next(code));
    await age(code, 8);
    const before = await (await rest(`/cook_sessions?code=eq.${code}&select=state,step,last_activity`, { method: "GET" })).json();

    for (const res of [await next(code, { confirm_wait: true }), await next(code), await answer(code, "yes"), await status(code)]) {
      expect(await error(res, 410)).toBe("This cook session expired. Start it again with cook('porchetta').");
    }
    const after = await (await rest(`/cook_sessions?code=eq.${code}&select=state,step,last_activity`, { method: "GET" })).json();
    expect(after).toEqual(before);
    expect((await ok(await myCooks())).items.map((item: any) => item.code)).not.toContain(code);
  });

  it("partly and no count as activity", async () => {
    const { code } = await ok(await start("carbonara", 2), 201);
    for (let step = 2; step <= 7; step++) await ok(await next(code));
    await ok(await next(code));
    await age(code, 6);

    for (const given of ["partly", "no"]) {
      await age(code, 6);
      const answered = await ok(await answer(code, given));
      expect(Date.now() - Date.parse(answered.last_activity)).toBeLessThan(60_000);
    }
  });
});

describe("a stored session the Worker cannot follow", () => {
  const broken = [
    { name: "an unknown recipe", recipe: "zzzz", step: 1, words: "zzzz" },
    { name: "a draft recipe", recipe: "smash-burger", step: 1, words: "smash-burger" },
    { name: "a step past the last", recipe: "carbonara", step: 99, words: "carbonara" },
  ];
  for (const { name, recipe, step, words } of broken) {
    it(`answers in plain words, never 500: ${name}`, async () => {
      const code = `${recipe}-${randomSuffix()}`;
      const res = await rest(
        "/cook_sessions",
        { method: "POST", body: JSON.stringify({ code, user_id: cookAId, recipe_id: recipe, serves: 2, state: "cooking", step }) },
        fixture.secretKey,
      );
      expect(res.status, await res.text()).toBe(201);
      const message = `This cook can't go on. Start it again with cook('${words}').`;

      expect(await error(await status(code), 409)).toBe(message);
      expect(await error(await next(code), 409)).toBe(message);
      expect(await error(await answer(code, "yes"), 409)).toBe(message);
      expect((await ok(await myCooks())).items.map((item: any) => item.code)).not.toContain(code);
    });
  }
});
