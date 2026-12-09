import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { githubErrorText, type Mode, type Recorded } from "./fake-github.ts";

const fixture = inject("auth");
const { github } = fixture;
const origin = "http://localhost:8787";

const words = {
  githubDown: "Couldn't send the suggestion right now. Try again in a few minutes.",
  unconfirmed: "Couldn't confirm that the suggestion was sent, so it counts toward your limits. Wait a few minutes before you send it again.",
  tooLong: "This recipe is too long to send. Shorten its notes or steps.",
  account: "You've reached today's limit for your account. Try again tomorrow.",
};
const perHour = fixture.limits.limit_suggestion_per_hour!;

// A small recipe a stranger might send. Its figures are theirs: nobody has checked them.
function recipe(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: "Toast with butter",
    status: "draft",
    base_servings: 1,
    main: "bread",
    level: "easy",
    total_minutes: 5,
    active_minutes: 5,
    ingredients: [
      { id: "bread", name: "Bread", grams: 40, part: "toast", verify: false },
      { id: "butter", name: "Butter", grams: 10, part: "toast", swaps: [{ id: "oil", name: "Olive oil", grams: 8 }] },
    ],
    equipment: [{ id: "toaster", name: "Toaster", icon: "toaster" }],
    steps: [{ group: "integration", label: "Toast", text: "Toast the bread, then butter it.", uses: ["bread", "butter"], minutes: 3 }],
    failure_modes: [{ symptoms: ["burnt"], step: 1, cause: "Too long in the toaster.", fix: "Toast it for less time." }],
    ...overrides,
  };
}

let nextId = 0;
const newId = () => `toast-${Date.now().toString(36)}-${++nextId}`;

const suggest = (token: string, sent: unknown) =>
  exports.default.fetch(
    new Request(`${origin}/v1/suggestions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ recipe: sent }),
    }),
  );
const asCook = (token: string) => ({ apikey: fixture.publishableKey, authorization: `Bearer ${token}`, "content-type": "application/json" });
// Straight at the database, as the cook: one claim; and the cook's suggestions in the write ledger.
async function claim(token: string) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/claim_suggestion`, { method: "POST", headers: asCook(token), body: "{}" });
  expect(res.ok).toBe(true);
  await res.body?.cancel();
}
async function count(token: string): Promise<number> {
  const { sub } = JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { sub: string };
  const res = await fetch(fixture.ledgerUrl, { method: "POST", body: JSON.stringify({ user_id: sub, kind: "suggestion" }) });
  return ((await res.json()) as { count: number }).count;
}
const errorOf = async (res: Response) => ((await res.json()) as { error: { code: string; message: string } }).error;

async function reset(mode: Mode = "ok") {
  const res = await fetch(`${github.controlUrl}/reset`, { method: "POST", body: JSON.stringify({ mode }) });
  expect(res.status).toBe(204);
}
const received = async () => (await (await fetch(`${github.controlUrl}/requests`)).json()) as Recorded[];
const issuesOpened = async () => (await received()).filter((request) => request.path === `/repos/${github.repository}/issues`);

// Every line the Worker writes to its log, as text.
let logged: string[] = [];
beforeEach(async () => {
  await reset();
  logged = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((arg) => (arg instanceof Error ? `${arg.message} ${arg.stack}` : typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
    });
  }
});
afterEach(() => vi.restoreAllMocks());

// The fenced recipe of an issue body: the only place the stranger's text may be.
function fenced(body: string): { before: string; json: string } {
  const match = /^([^`]*)```json\n([^`]*)\n```\n?$/.exec(body);
  if (!match) expect.fail(`The body is not text and one fenced block:\n${body}`);
  return { before: match[1]!, json: match[2]! };
}

describe("a stranger's suggestion (hostile)", () => {
  it("cannot mention anyone, add markup or close the fence in the owner's issue", async () => {
    // The schema refuses < and > in names and titles (the next test), so the markup here is Markdown.
    const hostileTitle = "@owner ![x](javascript:alert(1))\n```\n@everyone ~~~";
    const hostileName = "Bread\n```\n**bold** [link](javascript:alert(1))\n@owner\n````";
    const id = newId();
    const sent = recipe(id, {
      title: hostileTitle,
      ingredients: [
        { id: "bread", name: hostileName, grams: 40, part: "toast" },
        { id: "butter", name: "Butter `x` @team", grams: 10, part: "toast" },
      ],
    });
    const res = await suggest(fixture.suggestCook, sent);
    expect(res.status).toBe(201);

    const [issue, ...more] = await issuesOpened();
    expect(more).toEqual([]);
    const { title, body } = JSON.parse(issue!.body) as { title: string; body: string };
    expect(title).not.toContain("@");
    expect(title).not.toMatch(/[\n\r]/);
    expect(title).toBe(`Recipe suggestion: owner ![x](javascript:alert(1)) \`\`\` everyone ~~~ from ${fixture.suggestHandle}`);

    // Outside the fence: only sudo.food's own words. Inside: the recipe as data, with no backtick
    // that could close the fence, and the stranger's words kept exactly.
    const { before, json } = fenced(body);
    expect(before).not.toMatch(/[@<>]/);
    expect(before).not.toContain(hostileName);
    const inIssue = JSON.parse(json);
    expect(inIssue.title).toBe(hostileTitle);
    expect(inIssue.ingredients[0].name).toBe(hostileName);
    expect(inIssue.ingredients[1].name).toBe("Butter `x` @team");
  });

  it("refuses markup in the title and names before any issue opens", async () => {
    const sent = recipe(newId(), {
      title: "Toast <img src=x onerror=alert(1)>",
      ingredients: [
        { id: "bread", name: "</details><script>alert(1)</script>", grams: 40, part: "toast" },
        { id: "butter", name: "Butter", grams: 10, part: "toast" },
      ],
    });
    const res = await suggest(fixture.suggestCook, sent);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toEqual({
      code: "bad_request",
      message: "title must not contain < or >; ingredients[0].name must not contain < or >",
    });
    expect(await issuesOpened()).toEqual([]);
  });

  it("never shows the App key or a GitHub token in an answer or a log line, nor GitHub's error words", async () => {
    const answers: string[] = [];
    const ok = await suggest(fixture.suggestCook, recipe(newId()));
    expect(ok.status).toBe(201);
    answers.push(await ok.text());

    await reset("issue-5xx");
    const failed = await suggest(fixture.suggestCook, recipe(newId()));
    answers.push(await failed.text());
    expect(failed.status).toBe(503);
    const sentToGitHub = await received();

    await reset("token-5xx");
    const tokenFailed = await suggest(fixture.suggestCook, recipe(newId()));
    answers.push(await tokenFailed.text());
    expect(tokenFailed.status).toBe(503);

    // The App JWTs and installation tokens the Worker sent, and lines of the private key.
    const secrets = [
      ...sentToGitHub.map((request) => request.authorization.replace(/^(Bearer|token) /, "")).filter((value) => value.length > 0),
      ...fixture.github.privateKey.split("\n").filter((line) => line.length > 20),
    ];
    expect(secrets.length).toBeGreaterThan(4);
    for (const text of [...answers, ...logged]) {
      for (const secret of secrets) expect(text).not.toContain(secret);
    }
    for (const answer of answers) expect(answer).not.toContain(githubErrorText);
  });

  it("checks the cook's limits before it opens an issue: a cook at the day's share reaches GitHub not at all", async () => {
    const asFull = { apikey: fixture.publishableKey, authorization: `Bearer ${fixture.fullCook}`, "content-type": "application/json" };
    const perHourLogs = fixture.limits.limit_cook_log_per_hour!;
    const missing = fixture.limits.limit_account_writes_per_day! - perHourLogs;
    expect(missing).toBeGreaterThan(0);
    expect(missing).toBeLessThanOrEqual(fixture.limits.limit_suggestion_per_hour!);
    // The hour's logs, then suggestions claimed straight at the database, fill the cook's day.
    const logs = await fetch(`${env.SUPABASE_URL}/rest/v1/cook_logs`, {
      method: "POST",
      headers: asFull,
      body: JSON.stringify(Array.from({ length: perHourLogs }, () => ({ recipe_id: "carbonara", rating: 4 }))),
    });
    expect(logs.status).toBe(201);
    for (let i = 0; i < missing; i++) await claim(fixture.fullCook);

    const res = await suggest(fixture.fullCook, recipe(newId()));
    expect(res.status).toBe(429);
    expect(await errorOf(res)).toEqual({ code: "rate_limited", message: words.account });
    expect(await received()).toEqual([]);
  });
});

describe("a stranger's suggestion that GitHub cannot take (hostile)", () => {
  it("refuses a recipe whose issue would be too long before it claims anything or calls GitHub", async () => {
    // Small as compact JSON; each backtick becomes six characters in the issue, past GitHub's 65,536.
    const ticks = "`".repeat(12_000);
    const sent = recipe(newId(), {
      steps: [{ group: "integration", label: "Toast", text: ticks, uses: ["bread"] }],
    });
    expect(JSON.stringify(sent).length).toBeLessThan(20_000);
    const before = await count(fixture.suggestCook);
    const res = await suggest(fixture.suggestCook, sent);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toEqual({ code: "bad_request", message: words.tooLong });
    expect(await received()).toEqual([]);
    expect(await count(fixture.suggestCook)).toBe(before);
  });

  it("keeps the claim when GitHub refuses the issue, so trying again and again reaches the limit", async () => {
    const cook = fixture.spareCooks[0]!;
    for (let i = 0; i < perHour - 2; i++) await claim(cook);
    await reset("issue-422");
    for (const sent of [perHour - 1, perHour]) {
      const res = await suggest(cook, recipe(newId()));
      expect(res.status).toBe(503);
      expect(await errorOf(res)).toEqual({ code: "unavailable", message: words.unconfirmed });
      expect(await count(cook)).toBe(sent);
    }
    await reset();
    const res = await suggest(cook, recipe(newId()));
    expect(res.status).toBe(429);
    expect(await received()).toEqual([]);
  });

  it("keeps the claim when the issue request runs out of time: the issue may exist", async () => {
    const before = await count(fixture.suggestCook);
    await reset("issue-hang");
    const res = await suggest(fixture.suggestCook, recipe(newId()));
    expect(res.status).toBe(503);
    expect(await errorOf(res)).toEqual({ code: "unavailable", message: words.unconfirmed });
    expect(await count(fixture.suggestCook)).toBe(before + 1);
  });

  it("opens one issue for parallel suggestions from a cook one below the hour's limit", async () => {
    const cook = fixture.spareCooks[1]!;
    for (let i = 0; i < perHour - 1; i++) await claim(cook);
    const answers = await Promise.all(Array.from({ length: 5 }, () => suggest(cook, recipe(newId()))));
    expect(answers.map((res) => res.status).sort()).toEqual([201, 429, 429, 429, 429]);
    expect(await issuesOpened()).toHaveLength(1);
  });
});

describe("suggest_recipe", () => {
  it("opens one issue as the GitHub App, with the recipe published and every figure to verify, and writes nothing else", async () => {
    const id = newId();
    const res = await suggest(fixture.suggestCook, recipe(id));
    expect(res.status).toBe(201);
    const answer = (await res.json()) as { issue_number: number; issue_url: string };

    const requests = await received();
    expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `POST /app/installations/${github.installationId}/access_tokens`,
      `POST /repos/${github.repository}/issues`,
    ]);
    expect(requests.some((request) => request.path.includes("/contents"))).toBe(false);
    // The installation token asks for issues alone.
    expect(JSON.parse(requests[0]!.body)).toEqual({ permissions: { issues: "write" }, repositories: [github.repository.split("/")[1]] });

    const issue = JSON.parse(requests[1]!.body) as { title: string; body: string; labels: string[] };
    expect(issue.title).toBe(`Recipe suggestion: Toast with butter from ${fixture.suggestHandle}`);
    expect(issue.labels).toEqual(["recipe-suggestion"]);
    const inIssue = JSON.parse(fenced(issue.body).json);
    expect(inIssue.status).toBe("published");
    expect(inIssue.verify_fields).toEqual(["base_servings", "main", "level", "times"]);
    const items = [
      ...inIssue.ingredients,
      ...inIssue.ingredients.flatMap((ingredient: { swaps: unknown[] }) => ingredient.swaps),
      ...inIssue.equipment,
      ...inIssue.steps,
      ...inIssue.failure_modes,
    ];
    expect(items).toHaveLength(6);
    for (const item of items) expect(item.verify).toBe(true);
    expect(fenced(issue.body).before).toContain(`recipes/${id}.json`);

    expect(answer).toEqual({ issue_number: expect.any(Number), issue_url: `https://github.com/${github.repository}/issues/${answer.issue_number}` });
    // The suggestion is recorded for the cook, who reads their own.
    const rows = await fetch(`${env.SUPABASE_URL}/rest/v1/suggestions?select=issue_number&issue_number=eq.${answer.issue_number}`, {
      headers: { apikey: fixture.publishableKey, authorization: `Bearer ${fixture.suggestCook}` },
    });
    expect(await rows.json()).toEqual([{ issue_number: answer.issue_number }]);
  });

  it("answers an invalid recipe with the format's words and opens nothing", async () => {
    const sent = recipe(newId());
    delete (sent.ingredients[0] as { grams?: number }).grams;
    const res = await suggest(fixture.suggestCook, sent);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toEqual({ code: "bad_request", message: "ingredients[0].grams is required" });

    const notAnObject = await suggest(fixture.suggestCook, ["porchetta"]);
    expect(notAnObject.status).toBe(400);
    expect((await errorOf(notAnObject)).message).toBe("recipe is the recipe as a JSON object, in the format of the example.");
    expect(await received()).toEqual([]);
  });

  it("sends a recipe that exists to its cook logs", async () => {
    const res = await suggest(fixture.suggestCook, recipe("porchetta"));
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toEqual({ code: "conflict", message: "A recipe 'porchetta' exists. Log a cook with your changes instead." });
    expect(await received()).toEqual([]);
  });

  it("asks a cook without a handle to pick one first", async () => {
    const res = await suggest(fixture.cookB, recipe(newId()));
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toEqual({
      code: "conflict",
      message: `Pick a handle first at ${origin}/auth/handle, then send the suggestion again.`,
    });
    expect(await received()).toEqual([]);
  });

  it("says when GitHub fails before any issue exists, and that try does not count against the cook", async () => {
    const before = await count(fixture.suggestCook);
    for (const mode of ["issue-5xx", "token-5xx"] as const) {
      await reset(mode);
      const res = await suggest(fixture.suggestCook, recipe(newId()));
      expect(res.status).toBe(503);
      expect(await errorOf(res)).toEqual({ code: "unavailable", message: words.githubDown });
    }
    expect(await count(fixture.suggestCook)).toBe(before);
  });

  it("is recorded by the Worker alone: a cook's own insert straight at the database is refused", async () => {
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/suggestions`, {
      method: "POST",
      headers: { apikey: fixture.publishableKey, authorization: `Bearer ${fixture.suggestCook}`, "content-type": "application/json" },
      body: JSON.stringify({ issue_number: 31337 }),
    });
    expect([401, 403]).toContain(res.status);
  });
});

describe("the suggest form", () => {
  const cookie = `__Host-sf_access=${fixture.suggestCookFirstParty}`;
  const post = (form: Record<string, string>, headers: Record<string, string> = {}) =>
    exports.default.fetch(
      new Request(`${origin}/forms/suggest`, {
        method: "POST",
        headers: { origin, cookie, "content-type": "application/x-www-form-urlencoded", ...headers },
        body: new URLSearchParams(form),
      }),
    );

  it("sends a cook who is not signed in to sign in first", async () => {
    const res = await exports.default.fetch(new Request(`${origin}/forms/suggest`, { redirect: "manual" }));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/auth/sign-in?next=%2Fforms%2Fsuggest");
  });

  it("shows a signed-in cook the form with Turnstile", async () => {
    const res = await exports.default.fetch(new Request(`${origin}/forms/suggest`, { headers: { cookie } }));
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain('name="recipe"');
    expect(page).toContain('data-action="suggest"');
  });

  it("refuses a form without Turnstile, or from another site, and opens nothing", async () => {
    const res = await post({ recipe: JSON.stringify(recipe(newId())) });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Confirm you&#39;re a person, then send again.");
    const foreign = await post({ recipe: JSON.stringify(recipe(newId())), "cf-turnstile-response": "XXXX.DUMMY.TOKEN.XXXX" }, { origin: "https://evil.example" });
    expect(foreign.status).toBe(403);
    expect(await received()).toEqual([]);
  });

  it("opens the issue for a signed-in cook who passes Turnstile", async () => {
    const res = await post({ recipe: JSON.stringify(recipe(newId())), "cf-turnstile-response": "XXXX.DUMMY.TOKEN.XXXX" });
    expect(res.status).toBe(201);
    expect(await res.text()).toMatch(/issue #\d+/);
    expect(await issuesOpened()).toHaveLength(1);
  });

  it("shows the format's words for a recipe that is not JSON", async () => {
    const res = await post({ recipe: "{ not json", "cf-turnstile-response": "XXXX.DUMMY.TOKEN.XXXX" });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("The recipe is not valid JSON.");
    const notAnObject = await post({ recipe: "null", "cf-turnstile-response": "XXXX.DUMMY.TOKEN.XXXX" });
    expect(notAnObject.status).toBe(400);
    expect(await notAnObject.text()).toContain("recipe must be an object");
    expect(await received()).toEqual([]);
  });
});
