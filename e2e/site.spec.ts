import { execFileSync } from "node:child_process";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import type { Hosts } from "../src/config.ts";
import { agentPrompt } from "../src/web/agent-prompt.ts";
import { call, stack } from "./cook.ts";
import { local, test } from "./hosts.ts";

// What page.evaluate reads in the browser; the project's lib has no DOM types.
declare const document: {
  documentElement: { scrollWidth: number };
  fonts: { check(font: string): boolean; ready: Promise<unknown>; [Symbol.iterator](): Iterator<{ family: string; status: string }> };
};

const origin = local.site;

// Every page: no script, style or font refused by the CSP, nothing fetched from anywhere but the site
// and its API, and no serious accessibility issue.
const seen = new WeakSet<Page>();
async function open(page: Page, path: string, hosts: Hosts = local) {
  if (!seen.has(page)) {
    seen.add(page);
    const problems: string[] = [];
    // A failed load shows as its response below; the 404 page's own document is meant to be one.
    page.on("console", (message) => message.type() === "error" && !message.text().startsWith("Failed to load resource") && problems.push(message.text()));
    page.on("response", (response) => response.status() >= 400 && response.request().resourceType() !== "document" && problems.push(`${response.status()} ${response.url()}`));
    page.on("pageerror", (error) => problems.push(error.message));
    const allowed = [`${hosts.site}/`, `${hosts.api}/`, "data:"];
    page.on("request", (request) => !allowed.some((start) => request.url().startsWith(start)) && problems.push(request.url()));
    (page as Page & { problems?: string[] }).problems = problems;
  }
  const res = await page.goto(path);
  return res!;
}

async function clean(page: Page) {
  expect((page as Page & { problems?: string[] }).problems).toEqual([]);
  // The API docs' highlighted JSON is thousands of spans in the theme's code colours: too slow for axe.
  const { violations } = await new AxeBuilder({ page }).exclude(".highlight").analyze();
  expect(violations.filter((violation) => violation.impact === "serious" || violation.impact === "critical").map((v) => `${v.id}: ${v.nodes[0]?.html}`)).toEqual([]);
}

async function noSideScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
}

test("sudo.food serves no cook page or unknown recipe: the 404 page leads home and to the API docs", async ({ page }) => {
  for (const path of ["/recipes/no-such-recipe", "/recipes/no-such-recipe/", "/cooks/"]) {
    const res = await open(page, path);
    expect(res.status(), path).toBe(404);
  }
  await expect(page.getByRole("heading", { name: "404: dinner not found. sudo make me dinner?" })).toBeVisible();
  await expect(page.getByRole("link", { name: "back home" })).toHaveAttribute("href", "/");
  await expect(page.getByRole("link", { name: "read the API docs" })).toHaveAttribute("href", "/docs/");
  await clean(page);
});

test("a recipe page shows the recipe from the database", async ({ page }) => {
  const carbonara = await call(`${local.api}/recipes/carbonara`);
  const res = await open(page, "/recipes/carbonara/");
  expect(res.status()).toBe(200);
  expect(new URL(page.url()).pathname).toBe("/recipes/carbonara");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(carbonara.title);
  await expect(page.getByRole("link", { name: "Quick start" })).toHaveAttribute("href", "/");
  await clean(page);
});

const sql = (input: string) => execFileSync("psql", [stack.DB_URL, "-v", "ON_ERROR_STOP=1", "-q"], { input, stdio: ["pipe", "ignore", "inherit"] });

test("a mother's page lists its variation and the variation's page links back (family)", async ({ page }) => {
  // A mother and a variation of its own, under fresh slugs: no page an earlier test cached stands in.
  const rest = `${stack.API_URL}/rest/v1`;
  const headers = { apikey: stack.SECRET_KEY, "content-type": "application/json" };
  const mother = `family-${Date.now()}`;
  const variation = `${mother}-rosemary`;
  const [{ body }] = await call(`${rest}/recipe_versions?recipe_id=eq.porchetta&status=eq.published&select=body&order=version.desc&limit=1`, { headers });
  const motherTitle = `${body.title} ${mother}`;
  const title = `${motherTitle} with rosemary`;
  const publish = (id: string) =>
    sql(`select private.publish_version('${id}', 1,
      private.content_sha256(jsonb_build_object('title', r.title, 'attachment_ids', r.attachment_ids, 'body', v.body)), '${id}')
      from public.recipes r join public.recipe_versions v on v.recipe_id = r.id where r.id = '${id}' and v.version = 1;`);
  try {
    await call(`${rest}/recipes`, { method: "POST", headers, body: JSON.stringify({ id: mother, title: motherTitle }) });
    await call(`${rest}/recipe_versions`, { method: "POST", headers, body: JSON.stringify({ recipe_id: mother, version: 1, body: { ...body, title: motherTitle } }) });
    // Publishing runs only inside private.publish_version, which the stack's database user reaches.
    publish(mother);
    const [{ uuid }] = await call(`${rest}/recipes?id=eq.${mother}&select=uuid`, { headers });
    await call(`${rest}/recipes`, { method: "POST", headers, body: JSON.stringify({ id: variation, title, based_on_uuid: uuid }) });
    await call(`${rest}/recipe_versions`, { method: "POST", headers, body: JSON.stringify({ recipe_id: variation, version: 1, body: { ...body, title } }) });
    publish(variation);

    await open(page, `/recipes/${mother}`);
    await expect(page.getByRole("link", { name: title })).toHaveAttribute("href", `/recipes/${variation}`);
    await clean(page);

    await page.getByRole("link", { name: title }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
    await expect(page.getByRole("link", { name: motherTitle, exact: true })).toHaveAttribute("href", `/recipes/${mother}`);
    await expect(page.getByText(`based on ${motherTitle}`)).toBeVisible();
    await clean(page);
  } finally {
    // A published version is removed only with its triggers off.
    sql(`begin; set local session_replication_role = replica;
      delete from public.recipe_versions where recipe_id in ('${variation}', '${mother}');
      delete from public.recipes where id in ('${variation}', '${mother}'); commit;`);
  }
});

test("static pages carry the site's CSP and load fonts from sudo.food itself", async ({ page }) => {
  const res = await open(page, "/docs/filters/");
  expect(res.headers()["content-security-policy"]).toContain("default-src 'none'");
  expect(res.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(await page.evaluate(() => document.fonts.check("14px 'JetBrains Mono'"))).toBe(true);
  expect(await page.evaluate(async () => (await document.fonts.ready, [...document.fonts].some((font) => font.family.includes("JetBrains Mono") && font.status === "loaded")))).toBe(true);
  await clean(page);
});

test("/docs/filters shows the spec's filter examples, and each one answers from the API", async ({ page }) => {
  await open(page, "/docs/filters/");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("filters");
  for (const filter of ["total_minutes:[* TO 40] AND ingredients.tags:egg", "symptom:chewy", "recipe_id:carbonara"]) {
    const example = page.getByRole("link", { name: filter });
    await expect(example).toBeVisible();
    const answer = await call(await example.getAttribute("href") as string);
    expect(answer.items, filter).toBeInstanceOf(Array);
  }
  const recipes = await call(await page.getByRole("link", { name: "total_minutes:[* TO 40] AND ingredients.tags:egg" }).getAttribute("href") as string);
  expect(recipes.items.map((recipe: { id: string }) => recipe.id)).toContain("carbonara");
  await clean(page);
});

test("/llms.txt answers the agent prompt as plain text", async ({ request }) => {
  const response = await request.get(`${origin}/llms.txt`);
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toMatch(/^text\/plain/);
  expect(await response.text()).toContain(agentPrompt(local.mcp));
});

test("/docs lists every operation and the MCP instructions", async ({ page }) => {
  // Axe over the whole API reference, some 100,000 elements, takes most of a minute on its own.
  test.slow();
  const spec = await call(`http://api.localhost:8787/openapi.json`);
  await open(page, "/docs/");
  const text = (await page.locator("main").innerText()).replace(/\s+/g, " ");
  for (const [path, operations] of Object.entries<Record<string, { summary: string }>>(spec.paths)) {
    for (const [method, operation] of Object.entries(operations)) {
      expect(text, `${method} ${path}`).toContain(`${method.toUpperCase()} ${path}`);
      expect(text).toContain(operation.summary);
    }
  }
  await expect(page.locator(".instructions")).toContainText("sudo.food turns a recipe into a cook that fits the cook's kitchen");
  await clean(page);
});

test("the footer links to the source on the home page and a docs page", async ({ page }) => {
  for (const path of ["/", "/docs/filters/"]) {
    await open(page, path);
    await expect(page.locator("footer").getByRole("link", { name: "source", exact: true }), path).toHaveAttribute("href", "https://github.com/blox-eng/sudofood");
    await expect(page.locator("footer").getByRole("link", { name: /data ODbL/ }), path).toHaveAttribute("href", "/docs/data/");
  }
});

test("pages fit a 360 px phone", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  for (const path of ["/", "/docs/", "/docs/filters/", "/no-such-page"]) {
    await open(page, path);
    await noSideScroll(page);
  }
});

test("every internal link and src on every built page and Worker page answers 200", async ({ request }) => {
  const queue = ["/", "/docs/", "/docs/filters/", "/auth/sign-in", "/no-such-page"];
  // The 404 page is a start on purpose, so its own links are checked.
  const meantToMiss = new Set(["/no-such-page"]);
  const seenPaths = new Set(queue);
  const broken: string[] = [];
  while (queue.length > 0) {
    const path = queue.shift()!;
    const res = await request.get(path);
    if (res.status() !== (meantToMiss.has(path) ? 404 : 200)) broken.push(`${res.status()} ${path}`);
    if (!(res.headers()["content-type"] ?? "").includes("text/html")) continue;
    for (const [, link] of (await res.text()).matchAll(/\b(?:href|src)="([^"]*)"/g)) {
      const url = new URL(link!.replaceAll("&amp;", "&"), res.url());
      if (url.origin !== origin) continue;
      const target = `${url.pathname}${url.search}`;
      if (!seenPaths.has(target)) {
        seenPaths.add(target);
        queue.push(target);
      }
    }
  }
  expect(broken).toEqual([]);
  // The crawl reached the pages and scripts the links name, so the links above were followed.
  for (const path of ["/docs/", "/docs/filters/", "/auth/account", "/connect/", "/assets/home.js", "/assets/connect.js", "/recipes", "/assets/recipes.js", "/assets/recipe.js"]) {
    expect(seenPaths, path).toContain(path);
  }
  expect([...seenPaths].filter((path) => /^\/(cooks|photos)\//.test(path))).toEqual([]);
});
