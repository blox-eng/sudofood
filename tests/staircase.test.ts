import { exports } from "cloudflare:workers";
import { decodeJwt } from "jose";
import { describe, expect, inject, it } from "vitest";
import { answerOf, modernTool, noForms, type Retry } from "./mcp-client.ts";

// The spec's done-when lines (docs/specs/2026-12-14-sudo-food-staircase.md), one test each, in order:
// each builds on the one before. Its own group in vitest.config.ts, last and alone, as one test lowers
// the pool of drafts for everyone.
const fixture = inject("auth");
const [author, voter, wordsOnly, levelZero, limitless] = fixture.staircaseCooks as [string, string, string, string, string];
const owner = fixture.owner;
const idOf = (token: string) => decodeJwt(token).sub as string;
const run = Math.random().toString(16).slice(2, 8);
const site = "http://localhost:8787";
const daily = "You've reached today's limit for your account. Try again tomorrow.";
const breather = "sudo.food is taking a breather. Try again tomorrow.";

// Carbonara's body under a new title: never pork and over 55 minutes, so it is never another recipe's
// alternative. Under selfpub-, which the setup's teardown removes.
let template: Record<string, unknown> | undefined;
async function recipeBody(title: string): Promise<Record<string, unknown>> {
  template ??= ((await (await exports.default.fetch(new Request("http://api.localhost:8787/recipes/carbonara/versions/1"))).json()) as { body: Record<string, unknown> }).body;
  return { ...template, title, total_minutes: 70 };
}

// A tool's answer; an error answers {code, message, retryable}.
const tool = async (token: string, name: string, args: Record<string, unknown>, retry: Retry = {}, capabilities?: object) => answerOf(await modernTool(token, name, args, retry, capabilities));
async function draft(token: string, title: string): Promise<string> {
  const made = await tool(token, "save_recipe", await recipeBody(title));
  expect(made.recipe_id, `${title}: ${JSON.stringify(made)}`).toEqual(expect.any(String));
  return made.recipe_id;
}
const publishInWords = (token: string, id: string, slug: string) => tool(token, "publish_recipe", { id, slug, confirm: true }, {}, noForms);

// The site's page, never an earlier copy from the edge cache unless asked.
async function page(slug: string, fresh = true): Promise<{ status: number; text: string }> {
  if (fresh) await caches.default.delete(`${site}/recipes/${slug}`);
  const res = await exports.default.fetch(new Request(`${site}/recipes/${slug}`));
  return { status: res.status, text: await res.text() };
}

const writesToday = async (token: string) => Number(await (await fetch(`${fixture.setupUrl}/ledger/${idOf(token)}/draft`)).text());
// Today's drafts up to `total`, written straight into the ledger, so only the boundary calls go over MCP.
async function draftsUpTo(token: string, total: number) {
  const missing = total - (await writesToday(token));
  expect(missing).toBeGreaterThan(0);
  expect((await fetch(`${fixture.setupUrl}/ledger/${idOf(token)}/draft/${missing}`, { method: "POST" })).status).toBe(204);
  expect(await writesToday(token)).toBe(total);
}

const live = `selfpub-stair-${run}`;
const later = `selfpub-stair-${run}-later`;

describe("the staircase, end to end", () => {
  it("a new account publishes in a form with the address, and the recipe opens at its address with no owner action", async () => {
    const id = await draft(author, `Selfpub stair ${run}`);
    const asked = await modernTool(author, "publish_recipe", { id });
    expect(asked.result.resultType).toBe("input_required");
    const form = asked.result.inputRequests.confirm.params;
    expect(form.requestedSchema.properties.slug.default).toBe(live);

    const done = await tool(author, "publish_recipe", { id }, {
      requestState: asked.result.requestState,
      inputResponses: { confirm: { action: "accept", content: { slug: live, confirm: true } } },
    });
    expect(done).toMatchObject({ published: true, id: live });
    const shown = await page(live);
    expect(shown.status).toBe(200);
    expect(shown.text).toContain(`Selfpub stair ${run}`);
  });

  it("in the same form, Decline leaves no recipe at that address", async () => {
    const id = await draft(author, `Selfpub stair ${run} later`);
    const asked = await modernTool(author, "publish_recipe", { id });
    expect(asked.result.inputRequests.confirm.params.requestedSchema.properties.slug.default).toBe(later);
    const declined = await tool(author, "publish_recipe", { id }, { requestState: asked.result.requestState, inputResponses: { confirm: { action: "decline" } } });
    expect(declined).toMatchObject({ done: false, message: "Not published. Say the word when you want it live." });
    expect((await page(later)).status).toBe(404);
  });

  it("a second account finishes a cook, picks 👍 with a comment in the form, and the page shows 1 👍 and the comment", async () => {
    const { handle } = await tool(voter, "get_me", {});
    const id = crypto.randomUUID();
    await tool(voter, "start_cook", { id, recipe_id: live, servings: 2 });
    const asked = await modernTool(voter, "finish_cook", { id, status: "done" });
    expect(asked.result.resultType).toBe("input_required");
    expect(Object.keys(asked.result.inputRequests.vote.params.requestedSchema.properties).sort()).toEqual(["comment", "vote"]);
    const voted = await tool(voter, "finish_cook", { id, status: "done" }, {
      requestState: asked.result.requestState,
      inputResponses: { vote: { action: "accept", content: { vote: "up", comment: "Silky and quick" } } },
    });
    expect(voted).toMatchObject({ status: "done", vote: "up" });

    const shown = await page(live);
    expect(shown.text).toContain("👍 1 · 👎 0");
    expect(shown.text).toContain(`👍 ${handle}: Silky and quick`);
  });

  it("the author's me then shows score 2 and 1 more 👍 to level 1", async () => {
    expect(await tool(author, "get_me", {})).toMatchObject({ level: 0, score: 2, next: "1 more 👍 to level 1" });
  });

  it("the author's vote on their own recipe is refused", async () => {
    const id = crypto.randomUUID();
    await tool(author, "start_cook", { id, recipe_id: live, servings: 2 });
    await tool(author, "finish_cook", { id, status: "done" });
    const refused = await modernTool(author, "finish_cook", { id, vote: "up" });
    expect(refused.result.isError).toBe(true);
    expect(answerOf(refused).message).toBe("You can't vote on your own recipe.");
    expect(await tool(author, "get_me", {})).toMatchObject({ score: 2 });
  });

  it("a client with no forms publishes with confirm: true and votes with vote: up", async () => {
    const slug = `selfpub-stair-${run}-words`;
    const id = await draft(wordsOnly, `Selfpub stair ${run} words`);
    expect(await tool(wordsOnly, "publish_recipe", { id }, {}, noForms)).toMatchObject({ confirm_needed: true, slug });
    expect(await publishInWords(wordsOnly, id, slug)).toMatchObject({ published: true, id: slug });
    expect((await page(slug)).status).toBe(200);

    const cook = crypto.randomUUID();
    await tool(wordsOnly, "start_cook", { id: cook, recipe_id: live, servings: 2 }, {}, noForms);
    const voted = await modernTool(wordsOnly, "finish_cook", { id: cook, status: "done", vote: "up" }, {}, noForms);
    expect(voted.result.resultType).not.toBe("input_required");
    expect(answerOf(voted)).toMatchObject({ status: "done", vote: "up" });
    // Score 3 from real 👍 of two other accounts: level 1.
    expect(await tool(author, "get_me", {})).toMatchObject({ level: 1, score: 3 });
  });

  it("an account at level 1 publishes its 25th recipe of the day; one at level 0 is refused at its 11th", async () => {
    await draftsUpTo(author, 24);
    const slug = `selfpub-stair-${run}-25th`;
    const id = await draft(author, `Selfpub stair ${run} 25th`);
    expect(await publishInWords(author, id, slug)).toMatchObject({ published: true, id: slug });
    const over = await modernTool(author, "save_recipe", await recipeBody(`Selfpub stair ${run} 26th`));
    expect(over.result.isError).toBe(true);
    expect(answerOf(over)).toMatchObject({ code: "RATE_LIMITED", message: `${daily} You're at level 1; 7 more 👍 on your recipes reach level 2.` });

    await draftsUpTo(levelZero, 9);
    await draft(levelZero, `Selfpub stair ${run} 10th`);
    const refused = await modernTool(levelZero, "save_recipe", await recipeBody(`Selfpub stair ${run} 11th`));
    expect(refused.result.isError).toBe(true);
    expect(answerOf(refused)).toMatchObject({ code: "RATE_LIMITED", message: `${daily} You're at level 0; 3 more 👍 on your recipes reach level 1.` });
  });

  it("the owner finds their own account id in me", async () => {
    expect(await tool(owner, "get_me", {})).toMatchObject({ id: idOf(owner) });
  });

  it("the owner runs set_grant limitless on their own account, confirms the form, and publishes 30 recipes in a day", { timeout: 120_000 }, async () => {
    const account_id = idOf(owner);
    try {
      const asked = await modernTool(owner, "set_grant", { grant: "limitless", action: "add", account_id });
      expect(asked.result.resultType).toBe("input_required");
      const granted = await tool(owner, "set_grant", { grant: "limitless", action: "add", account_id }, {
        requestState: asked.result.requestState,
        inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
      });
      expect(granted).toMatchObject({ account_id, grant: "limitless", granted: true });

      // Thirty real save_recipe and publish_recipe calls: past the daily cap of 10 and the per-minute tool calls.
      for (let n = 1; n <= 30; n++) {
        const slug = `selfpub-stair-${run}-owner-${n}`;
        const id = await draft(owner, `Selfpub stair ${run} owner ${n}`);
        expect(await publishInWords(owner, id, slug), slug).toMatchObject({ published: true, id: slug });
      }
      expect(await writesToday(owner)).toBeGreaterThanOrEqual(30);
    } finally {
      await fetch(`${fixture.setupUrl}/grants/${account_id}/limitless`, { method: "DELETE" });
    }
  });

  it("with the pool of drafts set low, a limitless account is refused at its 6th recipe, and with the pool pass it is not", async () => {
    const account_id = idOf(limitless);
    expect(await tool(owner, "set_grant", { grant: "limitless", action: "add", account_id, confirm: true }, {}, noForms)).toMatchObject({ granted: true });
    // "Set to 5" on a fresh day's stack: today's pool already holds every other test's drafts, so the
    // pool is set to those plus 5. This file runs alone, so nobody else writes meanwhile.
    const before = Number(await (await fetch(`${fixture.setupUrl}/ledger/everyone/draft`)).text());
    const saved = await (await fetch(`${fixture.setupUrl}/settings/limit_drafts_per_day/${before + 5}`, { method: "POST" })).text();
    try {
      for (let n = 1; n <= 5; n++) await draft(limitless, `Selfpub stair ${run} pool ${n}`);
      const refused = await modernTool(limitless, "save_recipe", await recipeBody(`Selfpub stair ${run} pool 6`));
      expect(refused.result.isError).toBe(true);
      expect(answerOf(refused)).toMatchObject({ code: "DAILY_LIMIT", message: breather });

      expect(await tool(owner, "set_grant", { grant: "pool_pass", action: "add", account_id, confirm: true }, {}, noForms)).toMatchObject({ grant: "pool_pass", granted: true });
      await draft(limitless, `Selfpub stair ${run} pool 6`);
    } finally {
      await fetch(`${fixture.setupUrl}/settings/limit_drafts_per_day/${saved}`, { method: "POST" });
      await fetch(`${fixture.setupUrl}/grants/${account_id}/limitless`, { method: "DELETE" });
    }
  });

  it("the owner takes a recipe down: gone from find_recipes and its page, and its author's score drops; moderate restore brings it back", async () => {
    const listed = async () => (await tool(voter, "find_recipes", { filter: `id:${live}` })).items.length;
    expect(await listed()).toBe(1);
    // A reader's view puts the page in the edge cache; the take-down must clear it.
    expect((await page(live)).status).toBe(200);

    const asked = await modernTool(owner, "moderate", { action: "take_down", id: live });
    expect(asked.result.inputRequests.confirm.params.message).toContain(`Selfpub stair ${run}`);
    const down = await tool(owner, "moderate", { action: "take_down", id: live }, {
      requestState: asked.result.requestState,
      inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
    });
    expect(down).toMatchObject({ id: live, status: "taken_down" });
    expect(await listed()).toBe(0);
    expect((await page(live, false)).status).toBe(404);
    expect(await tool(author, "get_me", {})).toMatchObject({ level: 0, score: 0 });

    expect(await tool(owner, "moderate", { action: "restore", id: live, confirm: true }, {}, noForms)).toMatchObject({ id: live, status: "published" });
    expect(await listed()).toBe(1);
    expect((await page(live)).status).toBe(200);
    expect(await tool(author, "get_me", {})).toMatchObject({ level: 1, score: 3 });
  });
});
