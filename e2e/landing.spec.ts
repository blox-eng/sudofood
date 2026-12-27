import { devices, expect, type Locator, type Page } from "@playwright/test";
import { cycle, dishes } from "../site/dishes.ts";
import { mantras } from "../site/mantras.ts";
import { cookPrompt } from "../src/web/agent-prompt.ts";
import type { IndexItem } from "../src/web/recipes.ts";
import { sliderMarkup } from "../src/web/slider.ts";
import { jpeg } from "../tests/fixtures/images.ts";
import { local, test } from "./hosts.ts";
import { open, seriousIssues } from "./page-checks.ts";

// What page.evaluate reads in the browser; the project's lib has no DOM types.
declare const document: any;
declare const window: any;

// Counts the animation frames the page asks for.
async function countFrames(page: Page) {
  await page.addInitScript(() => {
    window.frames_ = 0;
    const request = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback: unknown) => (window.frames_++, request(callback));
  });
}
const frames = (page: Page): Promise<number> => page.evaluate(() => window.frames_);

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

  // The first line goes by 5 s, erases in under 1 s, and the longest line types in under 4 s.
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
});

test("the mantra types once and stops", async ({ page }) => {
  await page.clock.install();
  await open(page);
  await pauseClock(page);
  // The first line holds 5 s, erases in under 1 s, and the next types in under 5 s.
  await page.clock.runFor(12_000);
  const line = await spoken(page).textContent();
  expect(mantras).toContain(line);
  await expect(shown(page)).toHaveText(`$ ${line}`);
  await recordMantra(page);
  await page.clock.runFor(10_000);
  expect(await mantraStates(page)).toHaveLength(1);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.reload();
  await expect(spoken(page)).toHaveText(mantras[0]!);
  await expect(shown(page)).toHaveText(`$ ${mantras[0]}`);
});

const dish = (page: Page) => page.locator(".hero-figure");
const dishButton = (page: Page) => page.locator(".hero-figure .dish");
// Resolves when every slab has landed.
const landed = (page: Page) => dish(page).evaluate((figure) => Promise.all(figure.getAnimations({ subtree: true }).map((animation: any) => animation.finished)));

test.describe("without script", () => {
  test.use({ javaScriptEnabled: false });

  test("the hero line and the search form show", async ({ page }) => {
    await open(page);
    await expect(spoken(page)).toHaveText(mantras[0]!);
    await expect(shown(page)).toHaveText(`$ ${mantras[0]}`);
    await expect(page.getByRole("search").getByRole("textbox", { name: "> find a recipe" })).toBeVisible();
  });

  test("without JavaScript the burger stands", async ({ page }) => {
    await open(page);
    await expect(dish(page)).toHaveAttribute("data-dish", "burger");
    await expect(dishButton(page).locator("svg .slab")).toHaveCount(dishes.burger.length);
    await expect(dishButton(page).locator("svg")).toBeVisible();
  });

  test("without JavaScript the form searches", async ({ page }) => {
    await open(page);
    await page.locator("#find").fill("carbo");
    await page.locator("#find").press("Enter");
    await expect(page).toHaveURL(/\/recipes\?filter=carbo$/);
  });
});

test("the hero shows only the dish, with no caption and no other button", async ({ page }) => {
  await open(page);
  await expect(dish(page).getByRole("button")).toHaveCount(1);
  await expect(dish(page).locator("figcaption")).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText("wet hands");
});

test("a click builds the next dish", async ({ page }) => {
  const problems = await open(page);
  await expect(dishButton(page)).toHaveAttribute("aria-label", /burger/);
  for (const name of [...cycle.slice(1), cycle[0]]) {
    await dishButton(page).click();
    await expect(dish(page)).toHaveAttribute("data-dish", name);
    await expect(dishButton(page)).toHaveAttribute("aria-label", new RegExp(name));
    await expect(dishButton(page).locator("svg .slab")).toHaveCount(dishes[name].length);
  }
  expect(problems).toEqual([]);
});

test("the sandwich", async ({ page }) => {
  await open(page);
  await dishButton(page).click();
  await expect(dish(page)).toHaveAttribute("data-dish", "steak");
  await page.locator("#find").fill("sudo make me a sandwich");
  await expect(dish(page)).toHaveAttribute("data-dish", "sandwich");
  await expect(dishButton(page)).toHaveAttribute("aria-label", /sandwich/);
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await page.locator("#find").fill("");
  await expect(dish(page)).toHaveAttribute("data-dish", "steak");
});

test.describe("the hero search", () => {
  // A network address of each test's own: a search with no sign-in counts against the anonymous read limit.
  test.beforeEach(async ({ page }) => {
    await page.setExtraHTTPHeaders({ "cf-connecting-ip": `198.51.100.${1 + Math.floor(Math.random() * 250)}` });
  });
  const find = (page: Page) => page.locator("#find");
  const matches = (page: Page) => page.locator(".find .res .match");
  const chip = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

  test("typing in the hero box lists matches", async ({ page }) => {
    const problems = await open(page);
    await find(page).click();
    await page.keyboard.type("carbo");
    await expect(matches(page).first()).toContainText(/carbonara/i);
    const count = await matches(page).count();
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThanOrEqual(5);
    const href = (await matches(page).first().locator("a").getAttribute("href"))!;
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`${href}$`));
    expect(problems).toEqual([]);
  });

  test("a chip adds its term once", async ({ page }) => {
    await open(page);
    await chip(page, "+ with eggs").click();
    await chip(page, "+ easy").click();
    await chip(page, "+ with eggs").click();
    await expect(find(page)).toHaveValue("ingredients.tags:egg AND level:easy");
    for (const [label, term] of [
      ["+ under 30 min", "total_minutes:[* TO 30]"],
      ["+ with eggs", "ingredients.tags:egg"],
      ["+ easy", "level:easy"],
      ["+ with photos", "photos:[1 TO *]"],
    ] as const) {
      await find(page).fill("");
      await chip(page, label).click();
      await expect(find(page)).toHaveValue(term);
    }
  });

  test("Nothing matches says what to do", async ({ page }) => {
    await open(page);
    await find(page).fill("zzzz");
    await expect(page.locator(".find .res")).toContainText("Nothing matches. Ask your assistant to write it, and save it here.");
    await expect(matches(page)).toHaveCount(0);
  });

  test(">_ in a match copies its prompt", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const problems = await open(page);
    await find(page).fill("carbonara");
    const match = matches(page).first();
    const id = (await match.locator("a").getAttribute("href"))!.split("/").pop()!;
    const title = await match.locator("a b").innerText();
    await match.getByRole("button", { name: `Copy a prompt to cook ${title}` }).click();
    await expect(page.getByRole("status")).toContainText("copied · Paste it into your assistant.");
    expect(await page.evaluate(() => window.navigator.clipboard.readText())).toBe(cookPrompt(id, local.mcp));
    expect(problems).toEqual([]);
  });

  test("a refused clipboard shows the prompt selected", async ({ page }) => {
    await page.addInitScript(() => {
      window.navigator.clipboard.writeText = () => Promise.reject(new window.DOMException("denied", "NotAllowedError"));
    });
    await open(page);
    await find(page).fill("carbonara");
    const match = matches(page).first();
    const id = (await match.locator("a").getAttribute("href"))!.split("/").pop()!;
    const title = await match.locator("a b").innerText();
    await match.getByRole("button", { name: `Copy a prompt to cook ${title}` }).click();
    const box = page.getByRole("status").getByRole("textbox");
    await expect(box).toBeFocused();
    await expect(box).toHaveValue(cookPrompt(id, local.mcp));
    expect(await box.evaluate((area) => [area.selectionStart, area.selectionEnd, area.value.length])).toEqual([0, cookPrompt(id, local.mcp).length, cookPrompt(id, local.mcp).length]);
  });

  test("Ctrl+F goes to the hero box, and again lets the browser's own find run", async ({ page }) => {
    await open(page);
    await page.keyboard.press("Control+f");
    await expect(find(page)).toBeFocused();
    await page.evaluate(() => window.addEventListener("keydown", (e: any) => (window.prevented_ = e.defaultPrevented)));
    await page.keyboard.press("Control+f");
    expect(await page.evaluate(() => window.prevented_)).toBe(false);
  });
});

// The slabs drop by CSS: no animation frame, and nothing moves once a dish is built.
test("the dish builds once and rests, and asks for no animation frame", async ({ page }) => {
  await countFrames(page);
  await open(page);
  await landed(page);
  await dishButton(page).click();
  await landed(page);
  expect(await dish(page).evaluate((figure) => figure.getAnimations({ subtree: true }).length)).toBe(0);
  expect(await frames(page)).toBe(0);
});

// The figure is as tall as the burger, so a flat dish sits centred in it and a change moves nothing.
test("each built dish sits centred, and a dish change never moves the page", async ({ page }) => {
  await open(page);
  const before = await page.locator("#find").boundingBox();
  for (const name of cycle) {
    await expect(dish(page)).toHaveAttribute("data-dish", name);
    await landed(page);
    const margins = await dishButton(page).locator("svg").evaluate((svg) => {
      const view = svg.viewBox.baseVal;
      const box = svg.getBBox();
      return { left: box.x - view.x, right: view.x + view.width - box.x - box.width, top: box.y - view.y, bottom: view.y + view.height - box.y - box.height, width: view.width };
    });
    expect(Math.abs(margins.left - margins.right), `${name} ${JSON.stringify(margins)}`).toBeLessThanOrEqual(margins.width * 0.02);
    expect(Math.abs(margins.top - margins.bottom), `${name} ${JSON.stringify(margins)}`).toBeLessThanOrEqual(margins.width * 0.02);
    expect(await page.locator("#find").boundingBox(), name).toEqual(before);
    await dishButton(page).click();
  }
});

// wrangler dev passes only the secrets wrangler.jsonc requires, so the local Worker has no Storage S3 key and
// its cards have no photo. These tests serve the Worker's own page with a slider that sliderMarkup draws for
// eight recipes whose photos are on this site: six play a cover and two step photos, porchetta has one photo
// and the last none. Eight cards overflow the widest frame, so the row loops.
const cover = (id: string) => `${local.site}/assets/e2e/${id}-0.jpg`;
const played = (id: string) => [
  { url: cover(id), alt: "", step: null },
  { url: `${local.site}/assets/e2e/${id}-1.jpg`, alt: "", step: 2 },
  { url: `${local.site}/assets/e2e/${id}-2.jpg`, alt: "", step: 5 },
];
const reelCard = (id: string, title: string, strip: { url: string; alt: string; step: number | null }[] = played(id)) =>
  ({ id, title, level: "easy", total_minutes: 25, by: null, strip }) as unknown as IndexItem;
const reelCards = [
  reelCard("carbonara", "Spaghetti alla Carbonara"),
  reelCard("calamari", "Calamari Fritti"),
  reelCard("porchetta", "Porchetta di Ariccia", [{ url: cover("porchetta"), alt: "", step: null }]),
  reelCard("doner", "Döner Kebab"),
  reelCard("salmon", "Grilled Salmon"),
  reelCard("e2e-six", "Six"),
  reelCard("e2e-seven", "Seven"),
  reelCard("e2e-eight", "Eight", []),
];

async function withReels(page: Page) {
  await page.route(`${local.site}/assets/e2e/**`, (route) => route.fulfill({ contentType: "image/jpeg", body: Buffer.from(jpeg) }));
  await page.route(`${local.site}/`, async (route) => {
    const res = await route.fetch();
    const slider = sliderMarkup(reelCards, reelCards.length).value;
    await route.fulfill({ response: res, body: (await res.text()).replace(/<section class="slider"[\s\S]*?<\/section>/, slider) });
  });
}

const track = (page: Page) => page.locator(".slider .track");
const playState = (page: Page) => track(page).evaluate((row) => window.getComputedStyle(row).animationPlayState);
const firstCopy = (page: Page, id: string) => page.locator(`.slider .card[data-id="${id}"]:not([aria-hidden])`);
const where = (card: Locator) => card.locator(".where");
const frame = (card: Locator) => card.locator(".photo img.frame:not([hidden])");
const showRow = (page: Page) => track(page).evaluate((row) => row.scrollIntoView({ block: "center" }));
const running = (page: Page) => page.evaluate(() => document.getAnimations().filter((animation: any) => animation.playState === "running").length);

// The row moves, so a test points at a card where it is now: one that shows at least 100 px, and with
// `frames`, one whose reel has that many. It answers the card and the middle of its part in view.
async function cardInView(page: Page, frames?: number) {
  const found = await page.evaluate((frames) => {
    const reels = new Map([...document.querySelectorAll(".slider [data-reel]")].map((card: any) => [card.dataset.id, JSON.parse(card.dataset.reel).length]));
    const cards = [...document.querySelectorAll(".slider .card")];
    for (const [index, card] of cards.entries()) {
      const box = card.getBoundingClientRect();
      const left = Math.max(box.left, 10);
      const right = Math.min(box.right, window.innerWidth - 10);
      if (right - left >= 100 && box.top >= 0 && box.bottom <= window.innerHeight && (frames === undefined || reels.get(card.dataset.id) === frames))
        return { index, id: card.dataset.id, x: (left + right) / 2, y: (box.top + box.bottom) / 2 };
    }
    return undefined;
  }, frames);
  expect(found, "a card in view").toBeDefined();
  return { card: page.locator(".slider .card").nth(found!.index), ...found! };
}

test.describe("the slider", () => {
  test("a hover stops the row and plays the steps", async ({ page }) => {
    await withReels(page);
    await page.clock.install();
    await open(page);
    await pauseClock(page);
    await showRow(page);
    expect(await playState(page)).toBe("running");
    const { card, x, y } = await cardInView(page, 3);
    await page.mouse.move(x, y);
    await expect(page.locator(".slider")).toHaveAttribute("data-paused", "");
    expect(await playState(page)).toBe("paused");
    await page.clock.runFor(200);
    await expect(frame(card)).toHaveCount(0);
    await page.clock.runFor(50);
    await expect(where(card)).toHaveText("step 2 · 1/3");
    await expect(frame(card)).toHaveAttribute("src", /-1\.jpg\?w=320$/);
    await page.clock.runFor(1800);
    await expect(where(card)).toHaveText("step 5 · 2/3");
    await expect(frame(card)).toHaveAttribute("src", /-2\.jpg\?w=320$/);
    await page.clock.runFor(1800);
    await expect(where(card)).toHaveText("done · 3/3");
    await expect(frame(card)).toHaveCount(0);
    await expect(card.locator(".where .ticks i")).toHaveCount(3);
    await page.clock.runFor(2999);
    await expect(where(card)).toHaveText("done · 3/3");
    await page.clock.runFor(1);
    await expect(where(card)).toHaveText("step 2 · 1/3");
    await page.mouse.move(x, y - 300, { steps: 4 });
    await expect(where(card)).toHaveCount(0);
    await expect(frame(card)).toHaveCount(0);
    await expect(page.locator(".slider")).not.toHaveAttribute("data-paused");
    expect(await playState(page)).toBe("running");
  });

  test("no step photo loads before a hover or tap", async ({ page }) => {
    const asked: string[] = [];
    page.on("request", (request) => asked.push(request.url()));
    await withReels(page);
    await page.clock.install();
    await open(page);
    await pauseClock(page);
    await showRow(page);
    const steps: string[] = await page.evaluate(() =>
      [...document.querySelectorAll(".slider [data-reel]")].flatMap((card: any) => JSON.parse(card.dataset.reel).filter((frame: any) => frame.label !== "done").map((frame: any) => frame.src)),
    );
    expect(steps.length).toBeGreaterThan(0);
    expect(asked.filter((url) => steps.includes(url))).toEqual([]);
    const { id, x, y } = await cardInView(page, 3);
    await page.mouse.move(x, y);
    await page.clock.runFor(200);
    expect(asked.filter((url) => steps.includes(url))).toEqual([]);
    await page.clock.runFor(50);
    await expect.poll(() => asked.filter((url) => steps.includes(url))).toEqual([`${local.site}/assets/e2e/${id}-1.jpg?w=320`]);
  });

  test("focus acts as hover, and Enter opens the card", async ({ page }) => {
    await withReels(page);
    await page.clock.install();
    await open(page);
    await pauseClock(page);
    await page.locator(".slider .pause").focus();
    await page.keyboard.press("Tab");
    const card = firstCopy(page, "carbonara");
    await expect(card.locator(".photo")).toBeFocused();
    await expect(page.locator(".slider")).toHaveAttribute("data-paused", "");
    await page.clock.runFor(250);
    await expect(where(card)).toHaveText("step 2 · 1/3");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/recipes\/carbonara$/);
  });

  test("[❚❚] stops and starts the row", async ({ page }) => {
    await withReels(page);
    await open(page);
    const pause = page.getByRole("button", { name: "pause the slider" });
    await pause.click();
    await expect(pause).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".slider")).toHaveAttribute("data-paused", "");
    expect(await playState(page)).toBe("paused");
    await pause.click();
    await expect(pause).toHaveAttribute("aria-pressed", "false");
    expect(await playState(page)).toBe("running");
  });

  test(">_ cook copies the card's prompt", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await withReels(page);
    const problems = await open(page);
    await page.getByRole("button", { name: "pause the slider" }).click();
    const card = firstCopy(page, "carbonara");
    await card.hover();
    await card.getByRole("button", { name: ">_ cook" }).click();
    await expect(page.getByRole("status")).toContainText("copied · Paste it into your assistant.");
    expect(await page.evaluate(() => window.navigator.clipboard.readText())).toBe(cookPrompt("carbonara", local.mcp));
    expect(problems).toEqual([]);
  });

  test(">_ cook with the clipboard refused shows the prompt selected", async ({ page }) => {
    await page.addInitScript(() => {
      window.navigator.clipboard.writeText = () => Promise.reject(new window.DOMException("denied", "NotAllowedError"));
    });
    await withReels(page);
    await open(page);
    await page.getByRole("button", { name: "pause the slider" }).click();
    const card = firstCopy(page, "carbonara");
    await card.hover();
    await card.getByRole("button", { name: ">_ cook" }).click();
    const prompt = cookPrompt("carbonara", local.mcp);
    const box = page.getByRole("status").getByRole("textbox");
    await expect(box).toBeFocused();
    await expect(box).toHaveValue(prompt);
    expect(await box.evaluate((area) => [area.selectionStart, area.selectionEnd])).toEqual([0, prompt.length]);
  });

  test("a card with one photo does not play", async ({ page }) => {
    await withReels(page);
    await page.clock.install();
    await open(page);
    await pauseClock(page);
    await page.getByRole("button", { name: "pause the slider" }).click();
    const card = firstCopy(page, "porchetta");
    await card.hover();
    await page.clock.runFor(10_000);
    await expect(where(card)).toHaveText("1 photo");
    await expect(card.locator(".photo img.frame")).toHaveCount(0);
  });

  test("a photo that fails becomes a tile", async ({ page }) => {
    await withReels(page);
    await page.route((url) => url.href.startsWith(cover("calamari")), (route) => route.abort());
    await page.goto("/");
    const card = firstCopy(page, "calamari");
    await expect(card.locator(".tile")).toHaveText("# no photo yet");
    await expect(card.locator(".photo img")).toHaveCount(0);
    await expect(card.locator(".name")).toHaveText("Calamari Fritti");
    await expect(card.locator(".name")).toHaveCSS("opacity", "1");
  });

  test("few recipes stand still", async ({ page }) => {
    await open(page);
    await expect(page.locator(".slider")).toHaveAttribute("data-still", "");
    await expect(page.locator(".slider .card[aria-hidden]")).toHaveCount(0);
    expect(await track(page).evaluate((row) => row.getAnimations().length)).toBe(0);
    await expect(page.getByRole("button", { name: "pause the slider" })).toBeHidden();
  });
});

test.describe("the slider on a phone", () => {
  const { defaultBrowserType: _, ...iPhone } = devices["iPhone 13"];
  test.use(iPhone);

  // 2026-12-27: on a phone the row only slid by itself, and a swipe moved nothing.
  test("a swipe moves the row, which then runs on by itself", async ({ page }) => {
    await withReels(page);
    await open(page);
    await showRow(page);
    const at = () => track(page).evaluate((row) => row.scrollLeft);
    const before = await at();
    await expect.poll(at, { message: "the row runs by itself" }).toBeGreaterThan(before + 10);
    // A finger drags 200 px to the left.
    const box = (await track(page).boundingBox())!;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    const cdp = await page.context().newCDPSession(page);
    const swiped = await at();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (let i = 1; i <= 10; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x - i * 20, y }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(at, { message: "the swipe moved the row" }).toBeGreaterThan(swiped + 150);
    // The fling ends: the row stands still for 200 ms. The rest of 2 s counts from its last move.
    let left = await at();
    await expect
      .poll(async () => {
        const [was, now] = [left, (left = await at())];
        return now === was;
      }, { message: "the fling ends", intervals: [200] })
      .toBe(true);
    await page.waitForTimeout(1000);
    expect(await at(), "it rests after a swipe").toBeLessThan(left + 3);
    await expect.poll(at, { message: "and then runs on", timeout: 6000 }).toBeGreaterThan(left + 10);
  });

  test("touch: first tap plays, second tap opens", async ({ page }) => {
    await withReels(page);
    await open(page);
    await showRow(page);
    const { card, id, x, y } = await cardInView(page);
    await page.touchscreen.tap(x, y);
    await expect(card).toHaveClass(/active/);
    await expect(card.locator(".facts")).toHaveCSS("opacity", "1");
    await expect(page.locator(".slider")).toHaveAttribute("data-paused", "");
    await expect(page).toHaveURL(`${local.site}/`);
    await page.touchscreen.tap(x, y);
    await expect(page).toHaveURL(new RegExp(`/recipes/${id}$`));
  });

  test("the toast leaves the card free", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await withReels(page);
    await open(page);
    // The worst case: the row at the bottom of the screen, where the toast comes up.
    await track(page).evaluate((row) => window.scrollBy(0, row.getBoundingClientRect().bottom - window.innerHeight + 2));
    const { card, x, y } = await cardInView(page);
    await page.touchscreen.tap(x, y);
    await card.getByRole("button", { name: ">_ cook" }).tap();
    const toast = page.getByRole("status");
    await expect(toast).toContainText("copied · Paste it into your assistant.");
    await expect
      .poll(async () => {
        const [a, b] = [(await toast.boundingBox())!, (await card.boundingBox())!];
        return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
      })
      .toBe(false);
  });
});

test.describe("under prefers-reduced-motion", () => {
  test.use({ reducedMotion: "reduce" });

  test("reduced motion stills the dish", async ({ page }) => {
    const problems = await open(page);
    await page.waitForTimeout(1000);
    await expect(dishButton(page).locator("svg .slab")).toHaveCount(dishes.burger.length);
    expect(await page.locator(".hero").evaluate((hero) => hero.getAnimations({ subtree: true }).filter((animation: any) => animation.playState === "running").length)).toBe(0);
    await dishButton(page).click();
    expect(await page.locator(".hero").evaluate((hero) => hero.getAnimations({ subtree: true }).length)).toBe(0);
    expect(problems).toEqual([]);
  });

  test("reduced motion: nothing on the page runs, and the slider's frames change only by hand", async ({ page }) => {
    await withReels(page);
    await page.clock.install();
    const problems = await open(page);
    await pauseClock(page);
    await page.waitForTimeout(1000);
    expect(await running(page)).toBe(0);
    await expect(page.getByRole("button", { name: "pause the slider" })).toBeHidden();
    await expect(page.locator(".slider .card[aria-hidden]").first()).toBeHidden();
    const card = firstCopy(page, "carbonara");
    await card.hover();
    await page.clock.runFor(10_000);
    await expect(where(card)).toHaveText("done · 3/3");
    await expect(card.locator(".photo img.frame")).toHaveCount(0);
    const next = card.getByRole("button", { name: "next photo" });
    const back = card.getByRole("button", { name: "previous photo" });
    await next.click();
    await expect(where(card)).toHaveText("step 2 · 1/3");
    await expect(frame(card)).toHaveAttribute("src", /-1\.jpg\?w=320$/);
    await next.click();
    await expect(where(card)).toHaveText("step 5 · 2/3");
    await back.click();
    await back.click();
    await expect(where(card)).toHaveText("done · 3/3");
    await expect(frame(card)).toHaveCount(0);
    expect(await running(page)).toBe(0);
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
