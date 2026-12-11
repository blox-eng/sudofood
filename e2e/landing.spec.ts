import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import { local, test } from "./hosts.ts";

// What page.evaluate reads in the browser; the project's lib has no DOM types.
declare const document: any;
declare const window: any;
declare const getComputedStyle: (element: any) => { transform: string; animationName: string };

const mcp = local.mcp;
const dishes = ["burger", "steak", "pizza", "spaghetti"];

// The landing page: no script error, nothing refused, failed or fetched from another origin. Checked once
// it loads, so a test that fails later names the request or error behind it; the caller can check again.
async function open(page: Page, site = local.site): Promise<string[]> {
  const problems: string[] = [];
  page.on("console", (message) => message.type() === "error" && problems.push(message.text()));
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("response", (response) => response.status() >= 400 && problems.push(`${response.status()} ${response.url()}`));
  page.on("requestfailed", (request) => problems.push(`${request.failure()?.errorText ?? "failed"} ${request.url()}`));
  page.on("request", (request) => !request.url().startsWith(`${site}/`) && !request.url().startsWith("data:") && problems.push(request.url()));
  await page.goto("/");
  expect(problems, "the landing page loaded with problems").toEqual([]);
  return problems;
}

async function seriousIssues(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  return violations.filter((violation) => violation.impact === "serious" || violation.impact === "critical").map((v) => `${v.id}: ${v.nodes[0]?.html}`);
}

// Counts the animation frames the page asks for.
async function countFrames(page: Page) {
  await page.addInitScript(() => {
    window.frames_ = 0;
    const request = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback: unknown) => (window.frames_++, request(callback));
  });
}
const frames = (page: Page): Promise<number> => page.evaluate(() => window.frames_);

async function stillFor(page: Page, ms: number) {
  const before = await frames(page);
  await page.waitForTimeout(ms);
  expect(await frames(page)).toBe(before);
}

const transform = (page: Page) => page.locator(".assistants-track").evaluate((track) => getComputedStyle(track).transform);

// A change to animation-play-state stays pending until the next frame; `ready` waits it out.
const line = (page: Page): Promise<{ playState: string; currentTime: number }> =>
  page.locator(".assistants-track").evaluate(async (track) => {
    const [animation] = track.getAnimations();
    await animation.ready;
    return { playState: animation.playState, currentTime: animation.currentTime };
  });

async function stillAfterPause(page: Page) {
  const paused = await line(page);
  expect(paused.playState).toBe("paused");
  await page.waitForTimeout(400);
  expect((await line(page)).currentTime).toBe(paused.currentTime);
}

test("Add to Claude shows the address and Claude's connector steps, with the help page they come from", async ({ page }) => {
  await open(page);
  const claude = page.getByRole("region", { name: "Add to Claude" });
  await expect(claude.getByRole("link", { name: "Add to Claude" })).toHaveAttribute("href", "https://claude.ai/customize/connectors");
  await expect(claude.locator("code").first()).toHaveText(mcp);
  await expect(claude).toContainText('"Add custom connector"');
  await expect(claude).not.toContainText("Sign in when needed");
  await expect(claude.locator("ol li").last()).toHaveText('In a chat, click "+", then "Connectors", and switch sudo.food on.');
  await expect(claude.locator("ol")).toContainText('Click "Add".');
  await expect(claude.locator("ol")).not.toContainText("sign in with your email");
  await expect(claude.locator(".signin")).toHaveText("sudo.food asks for your email the first time Claude connects, and sends you a link and a code.");
  await expect(claude.getByRole("link", { name: "Add to Claude" })).toHaveAttribute("rel", "noopener noreferrer");
  await expect(claude.getByRole("link", { name: /Claude Help Center/ })).toHaveAttribute(
    "href",
    "https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp",
  );
});

test("Add to ChatGPT shows the address and ChatGPT's connector steps, with the help page they come from", async ({ page }) => {
  await open(page);
  const chatgpt = page.getByRole("region", { name: "Add to ChatGPT" });
  await expect(chatgpt.getByRole("link", { name: "Add to ChatGPT" })).toHaveAttribute("href", "https://chatgpt.com/plugins");
  await expect(chatgpt.locator("code").first()).toHaveText(mcp);
  await expect(chatgpt).toContainText('"Add custom MCP server"');
  await expect(chatgpt).toContainText('"Create as a plugin"');
  await expect(chatgpt).toContainText("Custom MCP servers are available for ChatGPT Business and Enterprise/Edu customers on ChatGPT web.");
  await expect(chatgpt).not.toContainText(/\bonly\b|Plus|Pro\b/);
  await expect(chatgpt.getByRole("link", { name: "Add to ChatGPT" })).toHaveAttribute("rel", "noopener noreferrer");
  await expect(chatgpt.getByRole("link", { name: /OpenAI Help Center/ })).toHaveAttribute(
    "href",
    "https://help.openai.com/en/articles/12584461-developer-mode-apps-and-full-mcp-connectors-in-chatgpt-beta",
  );
});

test("the landing page names the kitchen, cooks and the open data in one line each, and links the API docs", async ({ page }) => {
  await open(page);
  const lines = page.locator(".pitch li");
  await expect(lines).toHaveCount(3);
  for (const [i, words] of ["your kitchen", "your cooks", "open data"].entries()) {
    await expect(lines.nth(i)).toContainText(words);
    expect(await lines.nth(i).innerText(), words).toMatch(/^[^.]+\.$/);
  }
  await expect(page.getByRole("link", { name: "read the API docs" })).toHaveAttribute("href", "/docs/");
  await expect(page.locator("main")).not.toContainText("cookbook");
});

test("the hero says what to do, the mantra and the three steps, with no shell command", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Tell your agents to sudo food.");
  await expect(page.locator(".mantra")).toHaveText("Every recipe is a guess. Every cook debugs it.");
  const steps = page.locator(".hero-text .steps li");
  await expect(steps).toHaveText(["add the address", "sign in with your email", 'ask "cook me a burger with sudo.food"']);
  await expect(page.locator(".hero-text").getByRole("link", { name: "Add to Claude" })).toHaveAttribute("href", "#add-claude");
  await expect(page.locator(".hero-text").getByRole("link", { name: "Add to ChatGPT" })).toHaveAttribute("href", "#add-chatgpt");
  await expect(page.locator("main")).not.toContainText("$ sudo");
  await expect(page.locator("main")).not.toContainText("Sign in when needed");
});

test("on a 390 px phone the animation comes first and the headline shows without scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  const canvas = (await page.locator("#hero-canvas").boundingBox())!;
  const heading = (await page.getByRole("heading", { level: 1 }).boundingBox())!;
  expect(canvas.y).toBeLessThan(heading.y);
  expect(heading.y + heading.height).toBeLessThanOrEqual(844);
});

test("the generic instruction names the MCP address for any other assistant", async ({ page }) => {
  await open(page);
  await expect(page.locator(".generic")).toContainText(`Add ${mcp} as a remote MCP server, then sign in when your assistant asks.`);
  await expect(page.locator(".generic")).not.toContainText("needs no sign-in");
});

test("the copy button copies the MCP address", { tag: "@hosts" }, async ({ page, context, hosts }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page, hosts.site);
  await expect(page.locator(".mcp code")).toHaveText(hosts.mcp);
  await page.locator(".mcp").getByRole("button", { name: "Copy" }).click();
  await expect(page.locator(".mcp [role=status]")).toHaveText("Copied");
  expect(await page.evaluate(() => window.navigator.clipboard.readText())).toBe(hosts.mcp);
});

// A live region announces a change; the same text set twice is no change.
test("a second Copy click clears the status first, so it is announced again", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page);
  const status = page.locator(".mcp [role=status]");
  await page.locator(".mcp").getByRole("button", { name: "Copy" }).click();
  await expect(status).toHaveText("Copied");
  await status.evaluate((node) => {
    window.statusTexts_ = [];
    new window.MutationObserver(() => window.statusTexts_.push(node.textContent)).observe(node, { childList: true, characterData: true, subtree: true });
  });
  await page.locator(".mcp").getByRole("button", { name: "Copy" }).click();
  await expect.poll(() => page.evaluate(() => window.statusTexts_)).toEqual(["", "Copied"]);
});

test("the assistant line moves, and pauses on hover and on focus", async ({ page }) => {
  await open(page);
  const first = await line(page);
  expect(first.playState).toBe("running");
  await page.waitForTimeout(400);
  expect((await line(page)).currentTime).toBeGreaterThan(first.currentTime);

  await page.locator(".assistants").hover();
  await stillAfterPause(page);

  await page.mouse.move(0, 0);
  await page.locator(".assistants").getByRole("button", { name: "pause" }).focus();
  await stillAfterPause(page);
});

test("the pause button stops the assistant line for good", async ({ page }) => {
  await open(page);
  const pause = page.locator(".assistants").getByRole("button", { name: "pause" });
  await expect(pause).toHaveAttribute("aria-pressed", "false");
  await pause.click();
  await expect(pause).toHaveAttribute("aria-pressed", "true");
  await page.mouse.move(0, 0);
  await pause.blur();
  await stillAfterPause(page);
});

const says = (page: Page) => page.locator(".hero-figure .says b");
const served = (page: Page) => expect(page.locator(".hero-figure")).toHaveAttribute("data-served", "true", { timeout: 10_000 });
const pauseHero = (page: Page) => page.locator(".hero-figure").getByRole("button", { name: "pause" });

test("the hero shows only the dish, one chat line and a pause button", async ({ page }) => {
  await open(page);
  const figure = page.locator(".hero-figure");
  await expect(figure.getByRole("button")).toHaveCount(1);
  await expect(figure).not.toContainText(/rebuild|bricks|drawings|served/);
  await expect(page.locator(".hero-figure .says")).toHaveText("you: cook me a burger with sudo.food");
  await expect(page.locator("main")).not.toContainText("wet hands");
});

test("the hero draws each dish without a script error, and the chat line names it", async ({ page }) => {
  const problems = await open(page);
  await served(page);
  expect(await page.locator("#hero-canvas").evaluate((canvas) => {
    const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
    return data.some((value: number, i: number) => i % 4 === 3 && value > 0);
  })).toBe(true);
  await expect(says(page)).toHaveText("cook me a steak with sudo.food", { timeout: 10_000 });
  expect(problems).toEqual([]);
});

test("the hero builds each dish once, rests on the last one, and asks for no frame while a dish holds", async ({ page }) => {
  await countFrames(page);
  await open(page);
  await served(page);
  await page.waitForTimeout(400);
  await expect(says(page)).toHaveText("cook me a burger with sudo.food");
  await stillFor(page, 1000);

  await expect(says(page)).toHaveText("cook me spaghetti with sudo.food", { timeout: 40_000 });
  await served(page);
  await page.waitForTimeout(400);
  await stillFor(page, 4000);
  await expect(says(page)).toHaveText("cook me spaghetti with sudo.food");
});

test("the hero's pause button stops its frames at once, and play goes on", async ({ page }) => {
  await countFrames(page);
  await open(page);
  const pause = pauseHero(page);
  await expect(pause).toHaveAttribute("aria-pressed", "false");
  await pause.click();
  await expect(pause).toHaveAttribute("aria-pressed", "true");
  await stillFor(page, 800);
  await expect(page.locator(".hero-figure")).not.toHaveAttribute("data-served", "true");

  await pause.click();
  await expect(pause).toHaveAttribute("aria-pressed", "false");
  await served(page);
});

test("the hero asks for no frame while it is scrolled off screen", async ({ page }) => {
  await countFrames(page);
  await open(page);
  await page.locator(".more").scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await stillFor(page, 800);
  await expect(page.locator(".hero-figure")).not.toHaveAttribute("data-served", "true");

  await page.evaluate(() => window.scrollTo(0, 0));
  await served(page);
});

// The mockup framed every dish for the tallest one, which left flat dishes floating low.
test("each finished dish sits centred in a frame of its own height", async ({ page }) => {
  await open(page);
  for (const dish of dishes) {
    await expect(says(page)).toHaveText(`cook me ${dish === "spaghetti" ? dish : `a ${dish}`} with sudo.food`, { timeout: 20_000 });
    await served(page);
    await pauseHero(page).click();
    const box = await page.locator("#hero-canvas").evaluate((canvas) => {
      const { data, width, height } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
      let top = height, bottom = 0, left = width, right = 0;
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++)
          if (data[(y * width + x) * 4 + 3] > 0) (top = Math.min(top, y)), (bottom = Math.max(bottom, y)), (left = Math.min(left, x)), (right = Math.max(right, x));
      return { top, bottom: height - 1 - bottom, left, right: width - 1 - right, height };
    });
    expect(Math.abs(box.top - box.bottom), `${dish} ${JSON.stringify(box)}`).toBeLessThanOrEqual(box.height * 0.04);
    expect(Math.abs(box.left - box.right), `${dish} ${JSON.stringify(box)}`).toBeLessThanOrEqual(box.height * 0.04);
    expect(box.top, `${dish} ${JSON.stringify(box)}`).toBeLessThanOrEqual(box.height * 0.12);
    await pauseHero(page).click();
  }
});

test.describe("under prefers-reduced-motion", () => {
  test.use({ reducedMotion: "reduce" });

  test("the hero shows the finished dish and runs no animation frame after the first", async ({ page }) => {
    await countFrames(page);
    const problems = await open(page);
    await expect(page.locator(".hero-figure")).toHaveAttribute("data-served", "true");
    await page.waitForTimeout(500);
    expect(await frames(page)).toBeLessThanOrEqual(1);
    expect(problems).toEqual([]);
  });

  test("the assistant line stands still", async ({ page }) => {
    await open(page);
    expect(await page.locator(".assistants-track").evaluate((track) => getComputedStyle(track).animationName)).toBe("none");
    const first = await transform(page);
    await page.waitForTimeout(400);
    expect(await transform(page)).toBe(first);
  });
});

test("the landing page has no serious accessibility issue, at 1280 px and at 360 px", async ({ page }) => {
  const problems = await open(page);
  expect(await seriousIssues(page)).toEqual([]);
  await page.setViewportSize({ width: 360, height: 740 });
  await page.reload();
  expect(await seriousIssues(page)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  expect(problems).toEqual([]);
});
