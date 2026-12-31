import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { type BrowserContext, expect, type Page } from "@playwright/test";
import { decodeJwt } from "jose";
import { intoJpeg, jpeg } from "../tests/fixtures/images.ts";
import { sandwichBread } from "../tests/fixtures/bread.ts";
import { assistantToken, call, codeFor, deleteCooks, forResource, stack, turnstilePassed } from "./cook.ts";
import { split, test } from "./hosts.ts";
import { seriousIssues } from "./page-checks.ts";

// What page.evaluate reads in the browser; the project's lib has no DOM types.
declare const document: { documentElement: { scrollWidth: number } };

// "+ photo" under each step of the cook's own recipe, on a phone (docs/specs/2026-12-30-cook-it-your-way.md).
// Only the split Worker has photos switched on (playwright.config.ts).
test.describe.configure({ mode: "serial" });
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

const run = randomBytes(4).toString("hex");
const email = `photo-${run}@example.test`;
const slug = `selfpub-step-photo-${run}`;
const path = `/recipes/${slug}`;
const photo = { name: "loaf.jpg", mimeType: "image/jpeg", buffer: Buffer.from(jpeg) };
// 5 MB and a little: the bytes after the picture are not read before the size is.
const big = { ...photo, buffer: Buffer.concat([Buffer.from(jpeg), Buffer.alloc(5 * 1024 * 1024)]) };

let author: BrowserContext;
let page: Page;
let userId: string;

const step = (on: Page, n: number) => on.locator(".steps > li").nth(n - 1);
const addTo = (n: number) => step(page, n).getByRole("button", { name: "+ photo" });
// The tap opens the phone's picker, and the photos chosen there are the whole of it.
async function choose(n: number, files: typeof photo | (typeof photo)[]) {
  const picker = page.waitForEvent("filechooser");
  await addTo(n).tap();
  await (await picker).setFiles(files);
}

test.beforeAll(async ({ browser }) => {
  author = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  page = await author.newPage();
  await page.goto("/auth/sign-in");
  await turnstilePassed(page);
  await page.getByLabel("email").fill(email);
  await page.getByRole("button", { name: "Send link and code" }).click();
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
  await page.getByLabel("code").fill(await codeFor(email));
  await turnstilePassed(page);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByLabel("handle").fill(`photo_${run}`);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page).toHaveURL(`${split.site}/auth/account`);

  const session = (await author.cookies()).find(({ name }) => name === "__Host-sf_access")!.value;
  userId = decodeJwt(session).sub!;
  const headers = { authorization: `Bearer ${await forResource(session, split.mcp)}`, "content-type": "application/json" };
  const { recipe_id } = await call(`${split.api}/recipes`, { method: "POST", headers, body: JSON.stringify({ ...sandwichBread(), title: `Step photo ${run}` }) });
  await call(`${split.api}/recipes/${recipe_id}/publication`, { method: "POST", headers, body: JSON.stringify({ slug, confirm: true }) });
});

test.beforeEach(async () => {
  await page.goto(path);
});

test.afterAll(async () => {
  await author?.close();
  // A published version is removed only with its triggers off.
  execFileSync("psql", [stack.DB_URL, "-v", "ON_ERROR_STOP=1", "-q"], {
    input: `begin; set local session_replication_role = replica;
      delete from public.recipe_versions where recipe_id = '${slug}';
      delete from public.recipes where id = '${slug}'; commit;`,
    stdio: ["pipe", "ignore", "inherit"],
  });
  if (userId) {
    await fetch(`${stack.API_URL}/auth/v1/admin/users/${userId}`, { method: "DELETE", headers: { apikey: stack.SECRET_KEY, authorization: `Bearer ${stack.SERVICE_ROLE_KEY}` } });
  }
  await deleteCooks();
});

test("a stranger and a signed-out reader see no + photo", { tag: "@hosts" }, async ({ browser }) => {
  await expect(addTo(3)).toBeVisible();
  await expect(page.getByRole("button", { name: "+ photo" })).toHaveCount(8);
  const stranger = await assistantToken("authenticated");
  for (const cookies of [[], [{ name: "__Host-sf_access", value: stranger, url: "https://localhost:8788", secure: true, httpOnly: true }]]) {
    const reader = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const theirs = await reader.newPage();
    if (cookies.length > 0) await reader.addCookies(cookies);
    const thirdParty: string[] = [];
    theirs.on("request", (request) => new URL(request.url()).hostname === "challenges.cloudflare.com" && thirdParty.push(request.url()));
    const asked = theirs.waitForResponse((res) => new URL(res.url()).pathname === `/photos/recipe/${slug}`);
    await theirs.goto(path);
    expect(await (await asked).json()).toEqual({ mine: false });
    expect((await (await asked).request().allHeaders()).cookie ?? "").toContain(cookies[0]?.value ?? "");
    await theirs.waitForLoadState("networkidle");
    await expect(theirs.getByText("+ photo")).toHaveCount(0);
    await expect(theirs.locator("input[type=file]")).toHaveCount(0);
    expect(thirdParty, "a reader's page loads no Turnstile").toEqual([]);
    await reader.close();
  }
});

test("the author taps + photo under step 3 and the photo shows there", { tag: "@hosts" }, async () => {
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => dialogs.push(dialog.message()));
  await expect(step(page, 3).locator("img")).toHaveCount(0);
  await choose(3, photo);
  const shown = step(page, 3).getByRole("img", { name: `Step photo ${run}, Shape the loaf` });
  await expect(shown).toBeVisible({ timeout: 30_000 });
  expect(await shown.evaluate((img) => (img as unknown as { decode(): Promise<void>; naturalWidth: number }).decode().then(() => (img as unknown as { naturalWidth: number }).naturalWidth))).toBe(2);
  await expect(addTo(3)).toBeEnabled();
  expect(dialogs).toEqual([]);
  await expect(page.locator("select, dialog, [role=dialog]")).toHaveCount(0);

  await page.reload();
  await expect(step(page, 3).locator("img")).toHaveCount(1);
  await expect(page.locator(".steps img")).toHaveCount(1);
});

test("photos for two steps at once all arrive", { tag: "@hosts" }, async () => {
  await choose(5, [photo, photo]);
  await choose(6, photo);
  await expect(step(page, 5).locator("img")).toHaveCount(2, { timeout: 30_000 });
  await expect(step(page, 6).locator("img")).toHaveCount(1, { timeout: 30_000 });
  await page.reload();
  await expect(step(page, 5).locator("img")).toHaveCount(2);
  await expect(step(page, 6).locator("img")).toHaveCount(1);
});

test("a photo over 5 MB says so under its step", { tag: "@hosts" }, async () => {
  const sent: string[] = [];
  page.on("request", (request) => request.method() === "POST" && request.url().startsWith(split.site) && sent.push(request.url()));
  await choose(4, big);
  await expect(step(page, 4).getByRole("status")).toHaveText("That photo is over 5 MB. Choose a smaller one.");
  await expect(step(page, 3).getByRole("status")).toHaveText("");
  expect(sent).toEqual([]);
  await choose(4, { ...photo, buffer: Buffer.from(intoJpeg(jpeg)) });
  await expect(step(page, 4).locator("img")).toHaveCount(1, { timeout: 30_000 });
  await expect(step(page, 4).getByRole("status")).toHaveText("");
});

test("it says sending while the photo sends", { tag: "@hosts" }, async () => {
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route(`**/photos/recipe/${slug}`, async (route) => {
    if (route.request().method() === "POST") await held;
    await route.fulfill({ status: 503, contentType: "text/html", body: "<p>down</p>" });
  });
  await choose(2, photo);
  const sending = step(page, 2).getByRole("button", { name: "sending…" });
  await expect(sending).toBeVisible();
  await expect(sending).toBeDisabled();
  answer();
  await expect(addTo(2)).toBeEnabled({ timeout: 30_000 });
  await expect(step(page, 2).getByRole("status")).toHaveText("sudo.food could not add the photo. Try again in a few minutes.");
  await page.unroute(`**/photos/recipe/${slug}`);
});

test("a lost connection says what to do about the photo", { tag: "@hosts" }, async () => {
  const lost = "The photo did not arrive. Check your connection, then tap + photo again.";
  await author.setOffline(true);
  await choose(2, photo);
  await expect(step(page, 2).getByRole("status")).toHaveText(lost, { timeout: 30_000 });
  await author.setOffline(false);
  await page.route(`**/photos/recipe/${slug}`, (route) => route.abort());
  await choose(2, photo);
  await expect(step(page, 2).getByRole("button", { name: "sending…" })).toBeVisible();
  await expect(addTo(2)).toBeEnabled({ timeout: 30_000 });
  await expect(step(page, 2).getByRole("status")).toHaveText(lost);
  await page.unroute(`**/photos/recipe/${slug}`);
  await choose(2, photo);
  await expect(step(page, 2).locator("img")).toHaveCount(1, { timeout: 30_000 });
});

test("a person check for a photo that never answers says what to do", { tag: "@hosts" }, async ({ browser }) => {
  const other = await browser.newContext({ storageState: await author.storageState() });
  page = await other.newPage();
  try {
    await page.clock.install();
    await page.route("https://challenges.cloudflare.com/cdn-cgi/**", () => {});
    await page.goto(path);
    const opened = page.waitForRequest("https://challenges.cloudflare.com/cdn-cgi/**");
    const picker = page.waitForEvent("filechooser");
    await addTo(7).click();
    await (await picker).setFiles(photo);
    await opened;
    await expect(step(page, 7).getByRole("button", { name: "sending…" })).toBeVisible();
    await page.clock.fastForward(31_000);
    await expect(step(page, 7).getByRole("status")).toHaveText("The photo did not arrive. Check your connection, then tap + photo again.");
    await expect(addTo(7)).toBeEnabled();
  } finally {
    page = author.pages()[0]!;
    await other.close();
  }
});

test("with + photo, the page stays as wide as the phone, and axe finds nothing serious", { tag: "@hosts" }, async () => {
  await choose(4, big);
  await expect(step(page, 4).getByRole("status")).not.toHaveText("");
  for (const button of await page.getByRole("button", { name: "+ photo" }).all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await seriousIssues(page)).toEqual([]);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth), `${width} px`).toBeLessThanOrEqual(width);
  }
});
