import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { decodeJwt, decodeProtectedHeader, importJWK, type JWK, SignJWT } from "jose";

// What page.evaluate reads in the browser; the project's lib has no DOM types.
declare const document: {
  documentElement: { scrollWidth: number };
  fonts: { check(font: string): boolean; ready: Promise<unknown>; [Symbol.iterator](): Iterator<{ family: string; status: string }> };
};

const origin = "http://localhost:8787";
const published = ["calamari", "carbonara", "doner", "porchetta", "salmon"];

const stack = JSON.parse(
  execFileSync("node_modules/.bin/supabase", ["status", "-o", "json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
) as { API_URL: string; SERVICE_ROLE_KEY: string; SECRET_KEY: string; PUBLISHABLE_KEY: string };
const authUrl = `${stack.API_URL}/auth/v1`;
const admin = { apikey: stack.SECRET_KEY, authorization: `Bearer ${stack.SERVICE_ROLE_KEY}`, "content-type": "application/json" };
const cookIds: string[] = [];

async function call(url: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(url, init);
  const text = await res.text();
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${url} answered ${res.status}: ${text}`);
  return text ? JSON.parse(text) : undefined;
}

// A signed-in cook with a handle, holding the token an assistant gets: the stack's session, re-signed
// with aud = the MCP resource, as the access-token hook issues it (tests/auth-setup.ts does the same).
async function assistantToken(): Promise<string> {
  const email = `site-${randomBytes(4).toString("hex")}@example.test`;
  const user = await call(`${authUrl}/admin/users`, { method: "POST", headers: admin, body: JSON.stringify({ email, email_confirm: true }) });
  cookIds.push(user.id);
  const link = await call(`${authUrl}/admin/generate_link`, { method: "POST", headers: admin, body: JSON.stringify({ type: "magiclink", email }) });
  const session = await call(`${authUrl}/verify`, {
    method: "POST",
    headers: { apikey: stack.PUBLISHABLE_KEY, "content-type": "application/json" },
    body: JSON.stringify({ type: "magiclink", token_hash: link.hashed_token }),
  });
  await call(`${stack.API_URL}/rest/v1/profiles`, {
    method: "POST",
    headers: { apikey: stack.PUBLISHABLE_KEY, authorization: `Bearer ${session.access_token}`, "content-type": "application/json" },
    body: JSON.stringify({ handle: `site_${randomBytes(3).toString("hex")}` }),
  });
  const { kid, alg } = decodeProtectedHeader(session.access_token);
  const { key_ops, use, ext, ...jwk } = (JSON.parse(readFileSync("supabase/signing_keys.json", "utf8")) as JWK[]).find((key) => key.kid === kid)!;
  return new SignJWT({ ...decodeJwt(session.access_token), aud: `${origin}/mcp` })
    .setProtectedHeader({ alg: alg!, kid: kid!, typ: "JWT" })
    .sign(await importJWK(jwk, alg));
}

test.afterAll(async () => {
  for (const id of cookIds) await fetch(`${authUrl}/admin/users/${id}`, { method: "DELETE", headers: admin });
});

// Every page: no script, style or font refused by the CSP, nothing fetched from another origin, and
// no serious accessibility issue.
const seen = new WeakSet<Page>();
async function open(page: Page, path: string) {
  if (!seen.has(page)) {
    seen.add(page);
    const problems: string[] = [];
    // A failed load shows as its response below; the 404 page's own document is meant to be one.
    page.on("console", (message) => message.type() === "error" && !message.text().startsWith("Failed to load resource") && problems.push(message.text()));
    page.on("response", (response) => response.status() >= 400 && response.request().resourceType() !== "document" && problems.push(`${response.status()} ${response.url()}`));
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("request", (request) => !request.url().startsWith(origin) && !request.url().startsWith("data:") && problems.push(request.url()));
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

test("the build writes a page for each published recipe and none for the draft", async ({ page }) => {
  await open(page, "/recipes/");
  await expect(page.locator(".cookbook a.card")).toHaveCount(published.length);
  for (const id of published) {
    const res = await open(page, `/recipes/${id}/`);
    expect(res.status(), id).toBe(200);
  }
  const draft = await open(page, "/recipes/smash-burger/");
  expect(draft.status()).toBe(404);
});

test("static pages carry the site's CSP and load fonts from sudo.food itself", async ({ page }) => {
  const res = await open(page, "/recipes/porchetta/");
  expect(res.headers()["content-security-policy"]).toContain("default-src 'none'");
  expect(res.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(await page.evaluate(() => document.fonts.check("14px 'JetBrains Mono'"))).toBe(true);
  expect(await page.evaluate(async () => (await document.fonts.ready, [...document.fonts].some((font) => font.family.includes("JetBrains Mono") && font.status === "loaded")))).toBe(true);
  await clean(page);
});

test("the cookbook shows covers or the placeholder, and name and time on hover", async ({ page }) => {
  await open(page, "/recipes/");
  for (const id of ["salmon", "carbonara"]) {
    await expect(page.locator(`a.card[href$="/recipes/${id}/"] .placeholder`)).toBeVisible();
  }
  await expect(page.locator('a.card[href$="/recipes/porchetta/"] img')).toBeVisible();

  const card = page.locator('a.card[href$="/recipes/carbonara/"]');
  const caption = card.locator(".caption");
  await expect(caption).toHaveCSS("opacity", "0");
  await card.hover();
  await expect(caption).toHaveCSS("opacity", "1");
  await expect(caption).toContainText("35m");
  await expect(card).toHaveAccessibleName(/Carbonara.* 35m$/);
  await clean(page);

  await page.setViewportSize({ width: 390, height: 800 });
  await page.reload();
  await page.mouse.move(0, 0);
  for (const id of published) await expect(page.locator(`a.card[href$="/recipes/${id}/"] .caption`)).toHaveCSS("opacity", "1");
  await noSideScroll(page);
});

test("a recipe page shows grams with percentages, swaps, equipment icons, preparation and integration", async ({ page }) => {
  const recipe = await call(`${origin}/v1/recipes/porchetta`);
  await open(page, "/recipes/porchetta/");
  await expect(page.getByRole("heading", { level: 1 })).toContainText(recipe.title);

  const main = recipe.ingredients.find((ingredient: any) => ingredient.id === recipe.main);
  await expect(page.locator(`[data-ingredient="${main.id}"] .pct`)).toHaveText("100%");
  for (const ingredient of recipe.ingredients) {
    const row = page.locator(`[data-ingredient="${ingredient.id}"]`);
    await expect(row).toContainText(ingredient.name);
    await expect(row.locator(".grams")).toHaveText(`${ingredient.grams} g`);
    await expect(row.locator(".pct")).toHaveText(`${ingredient.pct}%`);
    for (const swap of ingredient.swaps) await expect(page.locator(`[data-swap="${ingredient.id}/${swap.id}"]`)).toContainText(swap.name);
  }
  await expect(page.locator(".equipment li svg")).toHaveCount(recipe.equipment.length);
  await expect(page.getByRole("heading", { name: /preparation/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: /integration/ })).toBeVisible();
  await clean(page);
});

test("every flagged figure says it is not yet verified", async ({ page }) => {
  const recipe = await call(`${origin}/v1/recipes/porchetta`);
  await open(page, "/recipes/porchetta/");
  for (const ingredient of recipe.ingredients) {
    const grams = page.locator(`[data-ingredient="${ingredient.id}"] .figure`);
    if (ingredient.verify) await expect(grams).toContainText("not yet verified");
    else await expect(grams).not.toContainText("not yet verified");
  }
  const flaggedSteps = recipe.steps.filter((step: any) => step.verify).length;
  await expect(page.locator(".step .unverified")).toHaveCount(flaggedSteps);
  if (recipe.verify_fields.includes("times")) await expect(page.locator(".meta .time")).toContainText("not yet verified");
});

test("steps without photos show the placeholder", async ({ page }) => {
  const recipe = await call(`${origin}/v1/recipes/porchetta`);
  await open(page, "/recipes/porchetta/");
  await expect(page.locator(".step")).toHaveCount(recipe.steps.length);
  for (const [i, step] of recipe.steps.entries()) {
    const visual = page.locator(`#step-${i + 1} .visual`);
    if (step.photo) await expect(visual.locator("img")).toHaveAttribute("src", new URL(step.photo).pathname);
    else await expect(visual.locator(".placeholder")).toBeVisible();
  }
  await open(page, "/recipes/salmon/");
  await expect(page.locator(".cover .placeholder")).toBeVisible();
});

test("the scale control's weights for porchetta x2 equal the API's for 16 servings", async ({ page }) => {
  const api = await call(`${origin}/v1/recipes/porchetta?serves=16`);
  await open(page, "/recipes/porchetta/");
  await page.locator("body").press("s");
  await expect(page.getByLabel("serves")).toBeFocused();
  await page.getByRole("button", { name: "double" }).click();
  await expect(page.getByLabel("serves")).toHaveValue("16");
  for (const ingredient of api.ingredients) {
    await expect(page.locator(`[data-ingredient="${ingredient.id}"] .grams`)).toHaveText(`${ingredient.grams} g`);
    await expect(page.locator(`[data-ingredient="${ingredient.id}"] .pct`)).toHaveText(`${ingredient.pct}%`);
    for (const swap of ingredient.swaps) await expect(page.locator(`[data-swap="${ingredient.id}/${swap.id}"] .grams`)).toHaveText(`${swap.grams} g`);
  }
  await page.getByLabel("serves").fill("101");
  await expect(page.getByRole("status")).toHaveText("Servings must be between 1 and 100.");
});

test("a log created through the API appears on the carbonara page and in the feed on reload", async ({ page }) => {
  await open(page, "/recipes/carbonara/");
  await expect(page.locator(".logs")).not.toContainText("loading");
  const notes = `site test ${randomBytes(4).toString("hex")} <b>not bold</b>`;
  const token = await assistantToken();
  const log = await call(`${origin}/v1/logs`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ recipe_id: "carbonara", rating: 4, notes }),
  });

  await page.reload();
  const entry = page.locator(".logs li", { hasText: notes });
  await expect(entry).toBeVisible();
  await expect(entry.locator("b")).toHaveCount(0);
  await expect(entry.getByRole("link")).toHaveAttribute("href", `/cooks/${log.id}`);

  await open(page, "/cooks/");
  await expect(page.locator(".logs li", { hasText: notes })).toBeVisible();
  await clean(page);
});

test("the feed's empty state asks for the first cook", async ({ page }) => {
  await page.route("**/v1/logs?*", (route) => route.fulfill({ json: { items: [], next_cursor: null } }));
  await open(page, "/cooks/");
  await expect(page.locator(".logs")).toHaveText("No cooks yet. Be the first: cook('carbonara').");
});

test("/docs lists every operation and the MCP instructions", async ({ page }) => {
  const spec = await call(`${origin}/v1/openapi.json`);
  await open(page, "/docs/");
  const text = (await page.locator("main").innerText()).replace(/\s+/g, " ");
  for (const [path, operations] of Object.entries<Record<string, { summary: string }>>(spec.paths)) {
    for (const [method, operation] of Object.entries(operations)) {
      expect(text, `${method} ${path}`).toContain(`${method.toUpperCase()} ${path}`);
      expect(text).toContain(operation.summary);
    }
  }
  await expect(page.locator(".instructions")).toContainText("sudo.food is a cookbook for cooks and their assistants");
  await clean(page);
});

test("keys: enter walks the steps, s scales, d opens debug help, q opens the 404 page", async ({ page }) => {
  await open(page, "/recipes/porchetta/");
  await page.locator("body").press("Enter");
  await expect(page.locator("#step-1")).toHaveAttribute("aria-current", "step");
  await page.locator("body").press("Enter");
  await expect(page.locator("#step-2")).toHaveAttribute("aria-current", "step");
  await expect(page.locator("#step-1")).not.toHaveAttribute("aria-current", "step");

  await page.locator("body").press("s");
  await expect(page.getByLabel("serves")).toBeFocused();
  await page.getByLabel("serves").press("d");
  await expect(page.locator("#debug")).not.toHaveAttribute("open");

  await page.getByLabel("serves").blur();
  await page.locator("body").press("d");
  await expect(page.locator("#debug")).toHaveAttribute("open");
  await expect(page.locator("#debug .mode").first()).toBeVisible();

  // q leaves the page, so it asks first: no, then yes.
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.locator("body").press("q");
  await expect(page).toHaveURL(/\/recipes\/porchetta\/$/);
  page.once("dialog", (dialog) => dialog.accept());
  await page.locator("body").press("q");
  await expect(page.getByRole("heading", { name: "404: dinner not found. sudo make me dinner?" })).toBeVisible();
  await expect(page.getByRole("link", { name: "back home" })).toHaveAttribute("href", "/");
  await clean(page);
});

test("the key bar works with a mouse too", async ({ page }) => {
  await open(page, "/recipes/porchetta/");
  await page.getByRole("button", { name: "next step" }).click();
  await expect(page.locator("#step-1")).toHaveAttribute("aria-current", "step");
  await page.getByRole("link", { name: "debug my dinner" }).click();
  await expect(page.locator("#debug")).toHaveAttribute("open");
  await page.getByRole("link", { name: "order pizza" }).click();
  await expect(page.getByRole("heading", { name: /404/ })).toBeVisible();
});

test("the single-key shortcuts can be switched off, and stay off", async ({ page }) => {
  await open(page, "/recipes/porchetta/");
  const toggle = page.getByRole("button", { name: "shortcut keys" });
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");

  await page.reload();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await page.locator("body").press("s");
  await expect(page.getByLabel("serves")).not.toBeFocused();
  await page.locator("body").press("d");
  await expect(page.locator("#debug")).not.toHaveAttribute("open");
  await page.locator("body").press("Enter");
  await expect(page.locator("#step-1")).not.toHaveAttribute("aria-current", "step");
  // The key bar still works with a pointer or Tab while the keys are off.
  await page.getByRole("link", { name: "debug my dinner" }).click();
  await expect(page.locator("#debug")).toHaveAttribute("open");

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await page.locator("body").press("s");
  await expect(page.getByLabel("serves")).toBeFocused();
});

test("a control reached with Tab is never hidden behind the key bar", async ({ page }) => {
  await open(page, "/recipes/porchetta/");
  // Park the debug panel's title under the bar, still inside the viewport, then Tab to it.
  await page.getByRole("button", { name: "double" }).evaluate((button: { focus(options: object): void }) => button.focus({ preventScroll: true }));
  await page.locator("#debug > summary").evaluate((summary: any) => {
    const view = summary.ownerDocument.defaultView;
    view.scrollTo(0, view.scrollY + summary.getBoundingClientRect().bottom - view.innerHeight + 4);
  });
  await page.keyboard.press("Tab");
  const summary = page.locator("#debug > summary");
  await expect(summary).toBeFocused();
  const target = (await summary.boundingBox())!;
  const bar = (await page.locator(".keys").boundingBox())!;
  expect(target.y + target.height).toBeLessThanOrEqual(bar.y);
});

test("pages fit a 360 px phone", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  for (const path of ["/", "/recipes/", "/recipes/porchetta/", "/cooks/", "/docs/", "/no-such-page"]) {
    await open(page, path);
    await noSideScroll(page);
  }
});
