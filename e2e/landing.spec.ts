import { expect, type Page } from "@playwright/test";
import { mantras } from "../site/mantras.ts";
import { local, test } from "./hosts.ts";
import { open, seriousIssues } from "./page-checks.ts";

// What page.evaluate reads in the browser; the project's lib has no DOM types.
declare const document: any;
declare const window: any;

const dishes = ["burger", "steak", "pizza", "spaghetti"];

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

// The hero line: its whole current line for a screen reader, and the typed half on screen.
const spoken = (page: Page) => page.locator(".mantra .sr-only");
const shown = (page: Page) => page.locator(".mantra [aria-hidden=true]");

test("the hero leads with the title, the mantra and the search, and names no vendor", async ({ page }) => {
  await open(page);
  await expect(page).toHaveTitle("sudo.food · Give your agents root access to the kitchen.");
  await expect(page.locator('meta[name="description"]')).toHaveAttribute(
    "content",
    "An open cookbook for cooking by feel. Your AI assistant writes the recipe down, does the grams and swaps what you're out of; sudo.food keeps every version. One MCP address. No app, no subscription, no ads.",
  );
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Give your agents root access to the kitchen.");
  await expect(page.locator("#hero-title b")).toHaveText("root access");
  await expect(spoken(page)).toHaveText(mantras[0]!);
  await expect(shown(page)).toHaveText(`$ ${mantras[0]}`);
  const search = page.getByRole("search");
  await expect(search).toHaveAttribute("action", "/recipes");
  const input = search.getByRole("textbox", { name: "> find a recipe" });
  await expect(input).toHaveAttribute("name", "filter");
  await expect(input).toHaveAttribute("placeholder", "carbonara, eggs, under 30 min…");
  await expect(search.locator("kbd")).toHaveText(/^(⌘F|Ctrl F)$/);
  await expect(search.locator("[data-term]")).toHaveText(["+ under 30 min", "+ with eggs", "+ easy", "+ with photos"]);
  await expect(page.locator(".hero").getByRole("link", { name: "exact clicks per assistant" })).toHaveAttribute("href", "/connect/");
  await expect(page.locator(".landing")).toHaveAttribute("data-mcp", local.mcp);
  const hero = page.locator(".hero");
  await expect(hero).not.toContainText("Claude");
  await expect(hero).not.toContainText("ChatGPT");
});

for (const [width, height] of [
  [1440, 900],
  [1728, 1117],
] as const) {
  test(`the first screen holds the hero and the slider, at ${width} × ${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page);
    const inView = async (what: string, box: { y: number; height: number } | null, whole = true) => {
      expect(box, what).not.toBeNull();
      expect(box!.y, what).toBeGreaterThanOrEqual(0);
      expect(whole ? box!.y + box!.height : box!.y, `${what} at ${JSON.stringify(box)}`).toBeLessThanOrEqual(height);
    };
    await inView("the title", await page.getByRole("heading", { level: 1 }).boundingBox());
    await inView("the search box", await page.locator("#find").boundingBox());
    await inView("the first slider card's top", await page.locator(".slider .card").first().boundingBox(), false);
    if (width === 1728) {
      const frame = (await page.locator(".landing").boundingBox())!.width;
      const rem = await page.evaluate(() => parseFloat(window.getComputedStyle(document.documentElement).fontSize));
      expect(frame).toBeGreaterThan(61 * rem);
      expect(frame).toBeLessThanOrEqual(1680);
    }
  });
}

test("on a phone the dish comes first, small, and the search shows without scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  const dish = (await page.locator(".hero-figure").boundingBox())!;
  const input = (await page.locator("#find").boundingBox())!;
  expect(dish.y).toBeLessThan(input.y);
  expect(dish.height).toBeLessThanOrEqual(240);
  expect(input.y + input.height).toBeLessThanOrEqual(844);
});

test("the page keeps one pun: no joke block, no fake sudo lines", async ({ page }) => {
  await open(page);
  await expect(page.locator("pre.joke, .joke-line")).toHaveCount(0);
  const text = await page.locator("body").innerText();
  for (const gone of ["sudo food carbonara", "password for chef", "load average", "sudoers", "not a shell command"]) expect(text).not.toContain(gone);
});

// Fake timers, paused: the test moves time on itself.
async function pauseClock(page: Page) {
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1000);
}

// Every state of the hero line from here on: the spoken line and the typed text after "$ ".
async function recordMantra(page: Page) {
  await page.evaluate(() => {
    const mantra = document.querySelector(".mantra");
    const read = () => ({
      at: Date.now(),
      spoken: mantra.querySelector(".sr-only").textContent,
      typed: mantra.querySelector("[aria-hidden=true]").textContent.replace(/^\$ /, ""),
    });
    window.mantraStates_ = [read()];
    new window.MutationObserver(() => window.mantraStates_.push(read())).observe(mantra, { childList: true, characterData: true, subtree: true });
  });
}
const mantraStates = (page: Page): Promise<{ at: number; spoken: string; typed: string }[]> => page.evaluate(() => window.mantraStates_);

test("the hero line types the first line, holds it, erases it and types another approved line", async ({ page }) => {
  await page.clock.install();
  await open(page);
  await pauseClock(page);
  const mantra = page.locator(".mantra");
  for (const node of [mantra, mantra.locator("*")]) {
    await expect(node.and(page.locator("[aria-live]"))).toHaveCount(0);
    await expect(node.and(page.locator("[role=status]"))).toHaveCount(0);
  }
  await expect(spoken(page)).toHaveText(mantras[0]!);
  await expect(shown(page)).toHaveText(`$ ${mantras[0]}`);
  await recordMantra(page);

  await page.clock.runFor(2000);
  await expect(shown(page)).toHaveText(`$ ${mantras[0]}`);

  // The first line goes by 5 s, erases in under 1 s, and the longest line types in under 6 s.
  await page.clock.runFor(10_000);
  const states = await mantraStates(page);
  for (const { spoken, typed } of states) {
    expect(mantras).toContain(spoken);
    expect(spoken.startsWith(typed), `"${typed}" is typed while "${spoken}" is spoken`).toBe(true);
  }
  const erased = states.findIndex(({ typed }) => typed === "");
  expect(erased, "the first line is erased").toBeGreaterThan(0);
  expect(states.slice(0, erased).every(({ spoken }) => spoken === mantras[0])).toBe(true);
  const typed = states.findIndex(({ spoken, typed }, i) => i > erased && typed === spoken);
  expect(typed, "another line is typed in full").toBeGreaterThan(erased);
  expect(states[typed]!.spoken).not.toBe(mantras[0]);
  const held = states[typed + 1];
  if (held) expect(held.at - states[typed]!.at, "the typed line holds 5 s").toBeGreaterThanOrEqual(5000);
});

test.describe("without script", () => {
  test.use({ javaScriptEnabled: false });

  test("the hero line and the search form show", async ({ page }) => {
    await open(page);
    await expect(spoken(page)).toHaveText(mantras[0]!);
    await expect(shown(page)).toHaveText(`$ ${mantras[0]}`);
    await expect(page.getByRole("search").getByRole("textbox", { name: "> find a recipe" })).toBeVisible();
  });
});

const dishShown = (page: Page) => page.locator(".hero-figure");
const served = (page: Page) => expect(page.locator(".hero-figure")).toHaveAttribute("data-served", "true", { timeout: 10_000 });

test("the hero shows only the dish, with no caption and no button", async ({ page }) => {
  await open(page);
  const figure = page.locator(".hero-figure");
  await expect(figure.getByRole("button")).toHaveCount(0);
  await expect(figure.locator("figcaption")).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText("wet hands");
});

test("the hero draws each dish without a script error", async ({ page }) => {
  const problems = await open(page);
  await served(page);
  expect(await page.locator("#hero-canvas").evaluate((canvas) => {
    const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
    return data.some((value: number, i: number) => i % 4 === 3 && value > 0);
  })).toBe(true);
  await expect(dishShown(page)).toHaveAttribute("data-dish", "steak", { timeout: 10_000 });
  expect(problems).toEqual([]);
});

test("the hero builds each dish once, rests on the last one, and asks for no frame while a dish holds", async ({ page }) => {
  await countFrames(page);
  await open(page);
  await served(page);
  await page.waitForTimeout(400);
  await expect(dishShown(page)).toHaveAttribute("data-dish", "burger");
  await stillFor(page, 1000);

  await expect(dishShown(page)).toHaveAttribute("data-dish", "spaghetti", { timeout: 40_000 });
  await served(page);
  await page.waitForTimeout(400);
  await stillFor(page, 4000);
  await expect(dishShown(page)).toHaveAttribute("data-dish", "spaghetti");
});

test("the hero asks for no frame while it is scrolled off screen", async ({ page }) => {
  // A short window: the page under the hero is shorter than a laptop screen.
  await page.setViewportSize({ width: 1280, height: 360 });
  await countFrames(page);
  await open(page);
  await page.locator(".more").scrollIntoViewIfNeeded();
  await expect(page.locator(".hero-figure")).not.toBeInViewport();
  await page.waitForTimeout(300);
  await stillFor(page, 800);
  await expect(page.locator(".hero-figure")).not.toHaveAttribute("data-served", "true");

  await page.evaluate(() => window.scrollTo(0, 0));
  await served(page);
});

// The mockup framed every dish for the tallest one, which left flat dishes floating low.
test("each finished dish sits centred in a frame of its own height", async ({ page }) => {
  await open(page);
  for (const name of dishes) {
    await expect(dishShown(page)).toHaveAttribute("data-dish", name, { timeout: 20_000 });
    await served(page);
    const box = await page.locator("#hero-canvas").evaluate((canvas) => {
      const { data, width, height } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
      let top = height, bottom = 0, left = width, right = 0;
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++)
          if (data[(y * width + x) * 4 + 3] > 0) (top = Math.min(top, y)), (bottom = Math.max(bottom, y)), (left = Math.min(left, x)), (right = Math.max(right, x));
      return { top, bottom: height - 1 - bottom, left, right: width - 1 - right, height };
    });
    expect(Math.abs(box.top - box.bottom), `${name} ${JSON.stringify(box)}`).toBeLessThanOrEqual(box.height * 0.04);
    expect(Math.abs(box.left - box.right), `${name} ${JSON.stringify(box)}`).toBeLessThanOrEqual(box.height * 0.04);
    expect(box.top, `${name} ${JSON.stringify(box)}`).toBeLessThanOrEqual(box.height * 0.12);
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

  test("the hero line stays the first line, and its cursor does not blink", async ({ page }) => {
    await page.clock.install();
    await open(page);
    await pauseClock(page);
    await page.clock.runFor(20_000);
    await expect(spoken(page)).toHaveText(mantras[0]!);
    await expect(shown(page)).toHaveText(`$ ${mantras[0]}`);
    expect(await page.locator(".mantra .typed").evaluate((typed) => window.getComputedStyle(typed, "::after").animationName)).toBe("none");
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

test("the font swap moves nothing", async ({ page }) => {
  const preload = '<link rel="preload" as="font" type="font/woff2" crossorigin href="/assets/fonts/JetBrainsMono-Regular.woff2">';
  for (const path of ["/", "/recipes"]) {
    const head = (await (await page.request.get(path)).text()).split("</head>")[0]!;
    expect(head, `${path} preloads the regular font`).toContain(preload);
  }
  // A slow phone gets the font after the first paint.
  await page.route("**/JetBrainsMono-*.woff2", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 800));
    await route.continue();
  });
  await page.addInitScript(() => {
    window.shifts_ = 0;
    new window.PerformanceObserver((list: any) => {
      for (const entry of list.getEntries()) if (!entry.hadRecentInput) window.shifts_ += entry.value;
    }).observe({ type: "layout-shift", buffered: true });
  });
  await page.goto("/");
  await page.evaluate(() => window.document.fonts.ready);
  await page.waitForFunction(() => window.document.fonts.check('14px "JetBrains Mono"'));
  await page.waitForTimeout(2000);
  const shift = await page.evaluate(() => window.shifts_);
  console.log(`layout shift sum: ${shift}`);
  expect(shift).toBeLessThanOrEqual(0.05);
});
