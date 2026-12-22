import { expect, type Page } from "@playwright/test";
import { agentPrompt, assistants, connectSteps, withClicks } from "../src/web/agent-prompt.ts";
import { local, test } from "./hosts.ts";
import { open as openPage, seriousIssues } from "./page-checks.ts";

// What page.evaluate reads in the browser; the project's lib has no DOM types.
declare const document: any;
declare const window: any;
declare const getComputedStyle: (element: any, pseudo?: string) => { transform: string; animationName: string };

const mcp = local.mcp;
const path = "/connect/";
const open = (page: Page, site = local.site) => openPage(page, path, site);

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

const prompt = agentPrompt(mcp);
const steps = connectSteps;
const typed = ["✓ copied. paste it into your assistant."];
// The assistants whose makers' own help pages give the clicks: each tab shows those clicks and nothing else.
type Guide = { clicks: string[] };
const guides: Record<string, Guide> = {
  Claude: {
    clicks: ["Open Customize, then Connectors.", 'Click "+ Add", then "Add custom connector".', `Paste ${mcp}.`],
  },
  ChatGPT: {
    clicks: [
      "Open Plugins.",
      'Click "+", then "Add custom MCP server".',
      `Name it, then paste the HTTPS address, ${mcp}.`,
      "Choose the authentication.",
      "Tick the acknowledgement.",
      'Click "Create as a plugin".',
    ],
  },
  Gemini: {
    clicks: [
      "On gemini.google.com, open Settings, then Connected Apps.",
      "Open Custom apps and add one.",
      `Paste ${mcp}, then click Next.`,
      "Follow the steps Gemini shows.",
    ],
  },
  Perplexity: {
    clicks: [
      "Open Plugins in the sidebar.",
      'Click "Add custom", then "Add MCP connector".',
      "Choose Remote.",
      `Enter a name and ${mcp}.`,
      'Tick the acknowledgement, then click "Add as plugin".',
      "Click Connect.",
    ],
  },
  "Le Chat": {
    clicks: ["Open Connectors.", 'Click "+ Add Connector", then "Custom MCP Connector".', `Enter a name and ${mcp}.`, "Click Connect."],
  },
  Grok: {
    clicks: ["Go to grok.com/connectors.", 'Click "New Connector", then "Custom".', `Paste ${mcp}, then sign in.`],
  },
};
const smallPrint = /\b(Free|Plus|Pro|Business|Enterprise|Team|admins?|18|US|read on)\b/;
const codingTools = /\b(Claude Code|VS Code|Cursor|Windsurf|Zed|Goose|Cline|Continue|LibreChat|Raycast|GitHub Copilot)\b/;
const quickStart = (page: Page) => page.locator(".setup .quick-start");
const toastLines = (page: Page) => page.locator(".toast .toast-line");

// Fake timers, paused: the test moves time on itself.
async function pauseClock(page: Page) {
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1000);
}

// Every text a status ever shows, from here on.
async function recordStatus(page: Page) {
  await page.evaluate(() => {
    window.statusTexts_ = [];
    for (const node of document.querySelectorAll("[role=status]"))
      new window.MutationObserver(() => window.statusTexts_.push(node.textContent)).observe(node, { childList: true, characterData: true, subtree: true });
  });
}

async function blockClipboard(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(window.Clipboard.prototype, "writeText", { value: () => Promise.reject(new Error("blocked")) });
  });
}

// As on a page served over plain HTTP: no clipboard at all.
async function removeClipboard(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(window.Navigator.prototype, "clipboard", { get: () => undefined });
  });
}

// Quick start with the clipboard blocked: the toast says so, and the prompt opens selected under the button.
async function expectPromptBlocked(page: Page) {
  await expect(toastLines(page).last()).toHaveText("✗ press Ctrl+C or ⌘C, then paste it into your assistant.");
  await expect(toastLines(page).nth(0)).toHaveText("clipboard: permission denied");
  const box = page.getByRole("textbox", { name: "Agent prompt" });
  await expect(box).toBeVisible();
  await expect(box).toHaveAttribute("readonly", "");
  await expect(box).toBeFocused();
  expect(await box.evaluate((node) => node.value.slice(node.selectionStart, node.selectionEnd))).toBe(prompt);
  await expect(quickStart(page)).toHaveText("Quick start");
  await expect(page.locator(".prompt-status")).toHaveText("Press Ctrl+C or ⌘C to copy");
}

test("/connect has the setup: the address, the steps and a tab per assistant; the front page has none of it", async ({ page }) => {
  await open(page);
  await expect(page).toHaveTitle("Connect · sudo.food");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.locator(".setup .copybox code")).toHaveText(mcp);
  await expect(page.locator(".setup .steps li")).toHaveText(steps);
  await expect(page.getByRole("tablist", { name: "Exact clicks" }).getByRole("tab")).toHaveText(withClicks);
  await expect(page.locator("body")).not.toContainText(prompt);

  await openPage(page, "/");
  await expect(page.locator(".copybox, .quick-start, section.stats, .steps, [role=tablist], [role=tabpanel], .assistants")).toHaveCount(0);
  for (const step of steps) await expect(page.locator("main")).not.toContainText(step);
});

test("the site's header and the Worker pages' header link /connect, and the sitemap lists it", async ({ page, request }) => {
  for (const at of ["/", "/docs/", path, "/recipes", "/auth/sign-in"]) {
    await page.goto(at);
    await expect(page.locator("header nav").getByRole("link", { name: /connect/ }), at).toHaveAttribute("href", path);
  }
  await page.goto(path);
  await expect(page.locator("header nav").getByRole("link", { name: /connect/ })).toHaveAttribute("aria-current", "page");
  expect(await (await request.get("/sitemap.xml")).text()).toContain(`<loc>${local.site}${path}</loc>`);
});

test("the setup gives the address, the three steps and a Quick start button, and names no vendor", async ({ page }) => {
  await open(page);
  const setup = page.locator(".setup");
  await expect(setup.locator(".copybox code")).toHaveText(mcp);
  await expect(quickStart(page)).toBeVisible();
  await expect(quickStart(page)).toHaveRole("button");
  await expect(quickStart(page)).toHaveText("Quick start");
  await expect(setup.locator(".steps li")).toHaveText(steps);
  await expect(setup.getByRole("link", { name: "Add to Claude" })).toHaveCount(0);
  await expect(setup.getByRole("link", { name: "Add to ChatGPT" })).toHaveCount(0);
  await expect(setup).not.toContainText("Claude");
  await expect(setup).not.toContainText("ChatGPT");
  await expect(page.locator("body")).not.toContainText(prompt);
  await expect(page.locator("body")).not.toContainText("save my kitchen");
  await expect(page.locator("main")).not.toContainText("Sign in when needed");
});

type Stats = { since: string | null; chefs: number; recipes: number; cooking: number; done: number; kitchens: number; per_hour: number[] };
const stats = (page: Page) => page.locator(".setup section.stats");
// The page's own answer from /stats.json, read as the page loads it.
async function openWithStats(page: Page): Promise<Stats> {
  const answer = page.waitForResponse((res) => new URL(res.url()).pathname === "/stats.json");
  await open(page);
  return (await (await answer).json()) as Stats;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const statsLine = (s: Stats) => `${plural(s.chefs, "chef")} · ${plural(s.recipes, "recipe")} · ${s.cooking} cooking now · ${s.done} cooked`;

test("under Quick start, the site's totals read as one plain line with the numbers from /stats.json", async ({ page }) => {
  const s = await openWithStats(page);
  const block = stats(page);
  await expect(block).toBeVisible();
  await expect(block).toHaveAttribute("aria-label", "sudo.food right now");
  await expect(block).toHaveText(statsLine(s));
  const text = await block.innerText();
  for (const gone of ["top - ", "load average", "Kitchens", " up "]) expect(text).not.toContain(gone);
  expect(await block.evaluate((node) => node.children.length)).toBe(0);
  // Directly under the button, above the steps.
  const button = (await quickStart(page).boundingBox())!;
  const box = (await block.boundingBox())!;
  const steps = (await page.locator(".setup .steps").boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(button.y + button.height);
  expect(box.y + box.height).toBeLessThanOrEqual(steps.y);
  expect(await block.getAttribute("aria-live")).toBeNull();
});

const fakeStats: Stats = { since: null, chefs: 3, recipes: 6, cooking: 1, done: 0, kitchens: 4, per_hour: [0, 0.5, 0.25] };
const serveStats = (page: Page, body: object) =>
  page.route("**/stats.json", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) }));

test("the totals line reads plural counts, and stays still", async ({ page }) => {
  await page.clock.install();
  await serveStats(page, fakeStats);
  await open(page);
  await expect(stats(page)).toHaveText("3 chefs · 6 recipes · 1 cooking now · 0 cooked");
  await pauseClock(page);
  await page.clock.runFor(5000);
  await expect(stats(page)).toHaveText("3 chefs · 6 recipes · 1 cooking now · 0 cooked");
});

test("the totals line says 1 chef and 1 recipe in the singular", async ({ page }) => {
  await serveStats(page, { ...fakeStats, chefs: 1, recipes: 1, cooking: 1, done: 1 });
  await open(page);
  await expect(stats(page)).toHaveText("1 chef · 1 recipe · 1 cooking now · 1 cooked");
});

test("an answer with a number missing leaves the totals hidden", async ({ page }) => {
  const { done: _, ...partial } = fakeStats;
  await serveStats(page, partial);
  const answered = page.waitForResponse((res) => new URL(res.url()).pathname === "/stats.json");
  await open(page);
  await answered;
  await page.waitForTimeout(300);
  await expect(quickStart(page)).toBeVisible();
  await expect(stats(page)).toBeHidden();
  expect(await stats(page).evaluate((block) => block.textContent.trim())).toBe("");
});

test("when /stats.json fails, the totals stay hidden and show no 0", async ({ page }) => {
  await page.route("**/stats.json", (route) => route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"unavailable"}' }));
  const answered = page.waitForResponse((res) => new URL(res.url()).pathname === "/stats.json");
  await page.goto(path);
  await answered;
  await expect(quickStart(page)).toBeVisible();
  await expect(stats(page)).toBeHidden();
  expect(await stats(page).evaluate((block) => block.textContent.trim())).toBe("");
});

test("Quick start puts the agent prompt on the clipboard, and a terminal toast says to paste it into the assistant", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.clock.install();
  await open(page);
  await pauseClock(page);
  const toast = page.locator(".toast");
  await expect(toast).toBeHidden();
  await quickStart(page).click();
  await expect(toast).toBeVisible();
  await expect(toast).toHaveAttribute("aria-hidden", "true");
  await expect(toast.locator(".toast-bar")).toHaveText(/chef@sudo\.food: ~\s*quick start/);
  // Typed, not shown at once.
  await expect(toastLines(page)).not.toHaveText(typed);
  await page.clock.runFor(3000);
  await expect(toastLines(page)).toHaveText(typed);
  expect(await page.evaluate(() => window.navigator.clipboard.readText())).toBe(prompt);
  await expect(page.locator(".prompt-status")).toHaveText("Copied. Paste it into your assistant.");
  await expect(quickStart(page)).toHaveText("✓ copied");
  await page.clock.runFor(1900);
  await expect(toast).toBeVisible();
  await expect(quickStart(page)).toHaveText("✓ copied");
  await page.clock.runFor(100);
  await expect(toast).toBeHidden();
  await expect(quickStart(page)).toHaveText("Quick start");
});

test("the address button turns to copied and back", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.clock.install();
  await open(page);
  await pauseClock(page);
  const button = page.locator(".copybox button");
  await button.click();
  await expect(button).toHaveText("✓ copied");
  await page.clock.runFor(2400);
  await expect(button).toHaveText("✓ copied");
  await page.clock.runFor(200);
  await expect(button).toHaveText("Copy");
});

test("with the clipboard blocked, both Copy buttons select the text and say how to copy", async ({ page }) => {
  await blockClipboard(page);
  await open(page);
  await recordStatus(page);

  await page.locator(".copybox button").click();
  await expect(page.locator(".copybox [role=status]")).toHaveText("Press Ctrl+C or ⌘C to copy");
  expect(await page.evaluate(() => window.getSelection().toString())).toBe(mcp);
  await expect(page.locator(".copybox button")).toHaveText("Copy");

  await quickStart(page).click();
  await expectPromptBlocked(page);
  expect(await page.evaluate(() => window.statusTexts_.join("|"))).not.toContain("Copied");
});

test("with no clipboard at all, both Copy buttons take the blocked path", async ({ page }) => {
  await removeClipboard(page);
  await open(page);
  await recordStatus(page);
  await page.locator(".copybox button").click();
  await expect(page.locator(".copybox [role=status]")).toHaveText("Press Ctrl+C or ⌘C to copy");
  expect(await page.evaluate(() => window.getSelection().toString())).toBe(mcp);
  await quickStart(page).click();
  await expectPromptBlocked(page);
  expect(await page.evaluate(() => window.statusTexts_.join("|"))).not.toContain("Copied");
});

// The clipboard takes the first copy and refuses the second, within the first's "✓ copied" time.
test("a blocked copy right after a success does not read copied", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.clock.install();
  await open(page);
  await pauseClock(page);
  const address = page.locator(".copybox button");
  await address.click();
  await quickStart(page).click();
  await expect(address).toHaveText("✓ copied");
  await expect(quickStart(page)).toHaveText("✓ copied");

  await page.evaluate(() => {
    window.Object.defineProperty(window.Clipboard.prototype, "writeText", { value: () => Promise.reject(new Error("blocked")) });
  });
  await address.click();
  await expect(address).toHaveText("Copy");
  await quickStart(page).click();
  await expect(quickStart(page)).toHaveText("Quick start");
  await expect(quickStart(page)).not.toHaveClass(/copied/);
  await expect(address).not.toHaveClass(/copied/);
  await page.clock.runFor(3000);
  await expectPromptBlocked(page);
  await expect(page.locator(".copybox [role=status]")).toHaveText("Press Ctrl+C or ⌘C to copy");
});

test("each assistant whose maker gives the clicks has a tab with the clicks and nothing else", async ({ page }) => {
  await open(page);
  const tabs = page.getByRole("tablist", { name: "Exact clicks" }).getByRole("tab");
  await expect(tabs).toHaveText(withClicks);
  expect(withClicks).toEqual(Object.keys(guides));
  for (const vendor of withClicks) {
    const tab = page.getByRole("tab", { name: vendor, exact: true });
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    const panel = page.getByRole("tabpanel", { name: vendor, exact: true });
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("heading")).toHaveCount(0);
    await expect(page.locator("[role=tabpanel]:visible")).toHaveCount(1);
    await expect(panel.locator("ol > li")).toHaveText(guides[vendor]!.clicks);
    await expect(panel.locator("p")).toHaveCount(0);
    await expect(panel.getByRole("link")).toHaveCount(0);
    expect(await panel.innerText()).not.toMatch(smallPrint);
  }
});

test("the marquee and the tabs name the same assistants, then anything else, and no coding tool shows", async ({ page }) => {
  await open(page);
  await expect(page.locator(".assistants-track li:not([aria-hidden])")).toHaveText([...assistants, "anything else"]);
  await expect(page.getByRole("region", { name: "Assistants people cook with" })).toBeVisible();
  expect(await page.locator("body").innerText()).not.toMatch(codingTools);
  expect(await page.content()).not.toMatch(codingTools);
});

test("every link that opens a new tab has rel=noopener noreferrer", async ({ page }) => {
  await open(page);
  const links = page.locator("a[target=_blank]");
  for (const link of await links.all()) await expect(link).toHaveAttribute("rel", "noopener noreferrer");
});

test("the tabs move with the arrow keys, Home and End", async ({ page }) => {
  await open(page);
  const tabs = page.getByRole("tablist", { name: "Exact clicks" }).getByRole("tab");
  const selected = async (index: number) => {
    await expect(tabs.nth(index)).toHaveAttribute("aria-selected", "true");
    await expect(tabs.nth(index)).toBeFocused();
    await expect(page.locator("[role=tab][tabindex='0']")).toHaveCount(1);
    await expect(tabs.nth(index)).toHaveAttribute("tabindex", "0");
    await expect(page.locator("[role=tabpanel]:visible")).toHaveCount(1);
  };
  await tabs.first().focus();
  await page.keyboard.press("ArrowRight");
  await selected(1);
  await page.keyboard.press("ArrowLeft");
  await selected(0);
  await page.keyboard.press("End");
  await selected(withClicks.length - 1);
  await page.keyboard.press("ArrowRight");
  await selected(0);
  await page.keyboard.press("End");
  await page.keyboard.press("Home");
  await selected(0);
});

test("an assistant without MCP is told so", async ({ page }) => {
  await open(page);
  await expect(page.locator(".connect")).toContainText("Your assistant needs remote MCP. If it has none, sudo.food can't reach it yet.");
  await expect(page.locator(".connect .other .steps li")).toHaveText(steps);
});

test.describe("without script", () => {
  test.use({ javaScriptEnabled: false });

  test("every assistant's steps show, and the address still shows", async ({ page }) => {
    await open(page);
    const panels = page.locator("[role=tabpanel]");
    await expect(panels).toHaveCount(withClicks.length);
    for (const [i, panel] of (await panels.all()).entries()) {
      await expect(panel).toBeVisible();
      await expect(panel.getByRole("heading", { level: 3 })).toHaveText(withClicks[i]!);
    }
    await expect(page.getByRole("tab")).toHaveCount(0);
    await expect(page.locator("[role=tab]:visible")).toHaveCount(0);
    await expect(page.locator(".copybox code")).toHaveText(mcp);
    await expect(page.locator(".quick-start")).toBeHidden();
    await expect(page.locator("section.stats")).toBeHidden();
  });
});

test("the copy button copies the MCP address", { tag: "@hosts" }, async ({ page, context, hosts }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page, hosts.site);
  await expect(page.locator(".copybox code")).toHaveText(hosts.mcp);
  await page.locator(".copybox button").click();
  await expect(page.locator(".copybox [role=status]")).toHaveText("Copied");
  expect(await page.evaluate(() => window.navigator.clipboard.readText())).toBe(hosts.mcp);
});

// A live region announces a change; the same text set twice is no change.
test("a second Copy click clears the status first, so it is announced again", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page);
  const status = page.locator(".copybox [role=status]");
  await page.locator(".copybox button").click();
  await expect(status).toHaveText("Copied");
  await status.evaluate((node) => {
    window.statusTexts_ = [];
    new window.MutationObserver(() => window.statusTexts_.push(node.textContent)).observe(node, { childList: true, characterData: true, subtree: true });
  });
  await page.locator(".copybox button").click();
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

test.describe("under prefers-reduced-motion", () => {
  test.use({ reducedMotion: "reduce" });

  test("the Quick start toast shows all its lines at once", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.clock.install();
    await open(page);
    await pauseClock(page);
    await quickStart(page).click();
    await expect(toastLines(page)).toHaveText(typed);
  });

  test("the assistant line stands still", async ({ page }) => {
    await open(page);
    expect(await page.locator(".assistants-track").evaluate((track) => getComputedStyle(track).animationName)).toBe("none");
    const first = await transform(page);
    await page.waitForTimeout(400);
    expect(await transform(page)).toBe(first);
  });
});

test("/connect has no serious accessibility issue, at 1280 px and at 360 px", async ({ page }) => {
  const problems = await open(page);
  expect(await seriousIssues(page)).toEqual([]);
  await page.setViewportSize({ width: 360, height: 740 });
  await page.reload();
  expect(await seriousIssues(page)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  expect(problems).toEqual([]);
});
