import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import { mantras } from "../site/mantras.ts";
import { agentPrompt, assistants, connectSteps } from "../src/web/agent-prompt.ts";
import { local, test } from "./hosts.ts";

// What page.evaluate reads in the browser; the project's lib has no DOM types.
declare const document: any;
declare const window: any;
declare const getComputedStyle: (element: any, pseudo?: string) => { transform: string; animationName: string };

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

const prompt = agentPrompt(mcp);
const steps = connectSteps;
const typed = ["$ sudo food quick-start", "[sudo] password for chef: ********", "✓ copied. paste it into your assistant."];
// Each assistant's tab. Six makers' own pages give clicks: the ordered list, any limit they state, and the page.
// Nothing here that the maker's page does not say (read 2026-12-14).
const READ = "2026-12-14";
type Guide = { href: string; title: string; clicks: string[]; limits: string[] };
const guides: Record<string, Guide> = {
  Claude: {
    href: "https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp",
    title: "Anthropic's help page",
    clicks: ["Open Customize, then Connectors.", 'Click "+ Add", then "Add custom connector".', `Paste ${mcp}.`],
    limits: ["The Free plan holds one custom connector.", "On Team and Enterprise, an owner adds it first, in Organization settings, then Connectors. Members then click Connect."],
  },
  ChatGPT: {
    href: "https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt",
    title: "OpenAI's help page",
    clicks: [
      "Open Plugins.",
      'Click "+", then "Add custom MCP server".',
      `Name it, then paste the HTTPS address, ${mcp}.`,
      "Choose the authentication.",
      "Tick the acknowledgement.",
      'Click "Create as a plugin".',
    ],
    limits: ["For ChatGPT Business and Enterprise/Edu customers, on ChatGPT web.", "On Business, admins and owners add it."],
  },
  Gemini: {
    href: "https://support.google.com/gemini/answer/17209137?hl=en&co=GENIE.Platform%3DDesktop",
    title: "Google's Gemini help page",
    clicks: [
      "On gemini.google.com, open Settings, then Connected Apps.",
      "Open Custom apps and add one.",
      `Paste ${mcp}, then click Next.`,
      "Follow the steps Gemini shows.",
    ],
    limits: ["You need to be 18 or over, in the US, on a personal Google Account, with history on. English only.", "Add it on the web. It then works in the mobile app too."],
  },
  Perplexity: {
    href: "https://www.perplexity.ai/help-center/en/articles/13915507-adding-custom-remote-connectors",
    title: "Perplexity's help page",
    clicks: [
      "Open Plugins in the sidebar.",
      'Click "Add custom", then "Add MCP connector".',
      "Choose Remote.",
      `Enter a name and ${mcp}.`,
      'Tick the acknowledgement, then click "Add as plugin".',
      "Click Connect.",
    ],
    limits: ["In an organization, an admin must allow members first."],
  },
  "Le Chat": {
    href: "https://docs.mistral.ai/le-chat/knowledge-integrations/connectors/mcp-connectors",
    title: "Mistral's Le Chat docs",
    clicks: ["Open Connectors.", 'Click "+ Add Connector", then "Custom MCP Connector".', `Enter a name and ${mcp}.`, "Click Connect."],
    limits: ["Admins only. On Free and Pro, the account owner is the admin."],
  },
  Grok: {
    href: "https://docs.grok.com/grok/connectors",
    title: "xAI's Grok docs",
    clicks: ["Go to grok.com/connectors.", 'Click "New Connector", then "Custom".', `Paste ${mcp}, then sign in.`],
    limits: ["For all Grok users."],
  },
};
const noHelp = ["Copilot", "Meta AI", "DeepSeek", "Kimi", "Qwen"];
const noHelpLine = (name: string) =>
  `${name}'s own help says nothing about adding an MCP server (read ${READ}). If your app has one, the three steps above work. If not, sudo.food can't reach it yet.`;
const makerDomains = ["claude.com", "openai.com", "google.com", "mistral.ai", "perplexity.ai", "x.ai", "grok.com", "microsoft.com"];
const planNames = /\b(Free|Plus|Pro|Business|Enterprise|Team)\b/;
const codingTools = /\b(Claude Code|VS Code|Cursor|Windsurf|Zed|Goose|Cline|Continue|LibreChat|Raycast|GitHub Copilot)\b/;
const vendors = [...assistants];
const quickStart = (page: Page) => page.locator(".hero-text .quick-start");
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
  await expect(toastLines(page).nth(2)).toHaveText("clipboard: permission denied");
  const box = page.getByRole("textbox", { name: "Agent prompt" });
  await expect(box).toBeVisible();
  await expect(box).toHaveAttribute("readonly", "");
  await expect(box).toBeFocused();
  expect(await box.evaluate((node) => node.value.slice(node.selectionStart, node.selectionEnd))).toBe(prompt);
  await expect(quickStart(page)).toHaveText("Quick start");
  await expect(page.locator(".prompt-status")).toHaveText("Press Ctrl+C or ⌘C to copy");
}

// The hero line: its whole current line for a screen reader, and the typed half on screen.
const spoken = (page: Page) => page.locator(".mantra .sr-only");
const shown = (page: Page) => page.locator(".mantra [aria-hidden=true]");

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

test("the hero gives the address, the three steps and a Quick start button, and names no vendor", async ({ page }) => {
  await open(page);
  await expect(page).toHaveTitle("sudo.food · Give your agents root access to the kitchen.");
  await expect(page.locator('meta[name="description"]')).toHaveAttribute(
    "content",
    "An open cookbook for cooking by feel. Your AI assistant writes the recipe down, does the grams and swaps what you're out of; sudo.food keeps every version. One MCP address. No app, no subscription, no ads.",
  );
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Give your agents root access to the kitchen.");
  await expect(page.locator("#hero-title b")).toHaveText("root access");
  await expect(page.locator(".hero-text .lede")).toHaveText(
    "You cook by feel. Your assistant writes it down, does the grams and swaps what you're out of. sudo.food keeps every version.",
  );
  await expect(spoken(page)).toHaveText(mantras[0]!);
  await expect(shown(page)).toHaveText(`$ ${mantras[0]}`);
  const hero = page.locator(".hero-text");
  await expect(hero.locator(".copybox code")).toHaveText(mcp);
  await expect(quickStart(page)).toBeVisible();
  await expect(quickStart(page)).toHaveRole("button");
  await expect(quickStart(page)).toHaveText("Quick start");
  await expect(hero.locator(".steps li")).toHaveText(steps);
  await expect(hero.getByRole("link", { name: "Add to Claude" })).toHaveCount(0);
  await expect(hero.getByRole("link", { name: "Add to ChatGPT" })).toHaveCount(0);
  await expect(hero).not.toContainText("Claude");
  await expect(hero).not.toContainText("ChatGPT");
  await expect(page.locator("body")).not.toContainText(prompt);
  await expect(page.locator("body")).not.toContainText("save my kitchen");
  await expect(page.locator("main")).not.toContainText("Sign in when needed");
});

test("the joke is text to read, with its line, outside any copy box", async ({ page }) => {
  await open(page);
  const joke = page.locator("pre.joke");
  await expect(joke).toHaveCount(1);
  await expect(joke).toHaveText(
    "$ sudo food carbonara --for 2\n[sudo] password for chef: ********\nchef is in the sudoers file. This incident will be reported to your stomach.",
  );
  await expect(joke.locator("xpath=following-sibling::*[1]")).toHaveText("It's not a shell command. Say it to your assistant.");
  await expect(page.locator(".copybox pre.joke, .hero-text pre.joke")).toHaveCount(0);
  await expect(joke.locator("button")).toHaveCount(0);
});

type Stats = { since: string | null; chefs: number; recipes: number; cooking: number; done: number; kitchens: number; per_hour: number[] };
const stats = (page: Page) => page.locator(".hero-text section.stats");
const two = (n: number) => String(n).padStart(2, "0");

// The page's own answer from /stats.json, read as the page loads it.
async function openWithStats(page: Page): Promise<Stats> {
  const answer = page.waitForResponse((res) => new URL(res.url()).pathname === "/stats.json");
  await open(page);
  return (await (await answer).json()) as Stats;
}

// The block's two lines for these totals, with the clock at `now` in the visitor's own time zone.
function topLines(s: Stats, now: Date): string[] {
  const days = s.since === null ? 0 : Math.max(0, Math.floor((now.getTime() - Date.parse(`${s.since}T00:00:00Z`)) / 86_400_000));
  const clock = `${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}`;
  const load = s.per_hour.map((n) => n.toFixed(2)).join(", ");
  return [
    `top - ${clock} up ${days} ${days === 1 ? "day" : "days"}, ${s.chefs} chefs, load average: ${load}`,
    `Recipes: ${s.recipes} published · Cooks: ${s.cooking} cooking, ${s.done} done · Kitchens: ${s.kitchens}`,
  ];
}

const pageNow = async (page: Page) => new Date(await page.evaluate(() => Date.now()));

test("under Quick start, the site's totals read like top, with the numbers from /stats.json", async ({ page }) => {
  await page.clock.install();
  const s = await openWithStats(page);
  const block = stats(page);
  await expect(block).toBeVisible();
  await expect(block).toHaveAttribute("aria-label", "sudo.food right now");
  await pauseClock(page);
  await page.clock.runFor(1000);
  await expect(block.locator(".stats-line")).toHaveText(topLines(s, await pageNow(page)));
  const days = (await block.locator(".stats-line").first().innerText()).match(/ up (\d+) days?,/)![1];
  await expect(block.locator("b")).toHaveText(
    [days!, s.chefs, ...s.per_hour.map((n) => n.toFixed(2)), s.recipes, s.cooking, s.done, s.kitchens].map(String),
  );
  // Directly under the button, above the steps.
  const button = (await quickStart(page).boundingBox())!;
  const box = (await block.boundingBox())!;
  const steps = (await page.locator(".hero-text .steps").boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(button.y + button.height);
  expect(box.y + box.height).toBeLessThanOrEqual(steps.y);
  // Not a live region: a screen reader is not read the clock every second.
  for (const node of [block, block.locator("*")]) {
    for (const element of await node.all()) {
      expect(await element.getAttribute("aria-live")).toBeNull();
      expect(["status", "log", "timer", "alert", "marquee"]).not.toContain(await element.getAttribute("role"));
    }
  }
});

test("the totals' clock ticks at most once a second", async ({ page }) => {
  await page.clock.install();
  await openWithStats(page);
  await expect(stats(page)).toBeVisible();
  await pauseClock(page);
  await page.evaluate(() => {
    window.clockTexts_ = [];
    const line = document.querySelector("section.stats .stats-line");
    new window.MutationObserver(() => window.clockTexts_.push(line.textContent)).observe(line, { childList: true, characterData: true, subtree: true });
  });
  await page.clock.runFor(5000);
  const texts: string[] = await page.evaluate(() => window.clockTexts_);
  expect(new Set(texts).size).toBeGreaterThanOrEqual(4);
  expect(new Set(texts).size).toBeLessThanOrEqual(5);
});

const fakeStats: Stats = { since: null, chefs: 3, recipes: 7, cooking: 2, done: 5, kitchens: 4, per_hour: [0, 0.5, 0.25] };
const serveStats = (page: Page, body: object) =>
  page.route("**/stats.json", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) }));

test("a site one day old is up 1 day, as top says", async ({ page }) => {
  const since = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  await serveStats(page, { ...fakeStats, since });
  await open(page);
  await expect(stats(page).locator(".stats-line").first()).toContainText(" up 1 day, 3 chefs, load average: 0.00, 0.50, 0.25");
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
  await page.goto("/");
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

test("each assistant tab shows its clicks, its limits and its source with the date read", async ({ page }) => {
  await open(page);
  const tabs = page.getByRole("tablist", { name: "Exact clicks" }).getByRole("tab");
  await expect(tabs).toHaveText(vendors);
  expect(vendors.filter((vendor) => !guides[vendor])).toEqual(noHelp);
  for (const vendor of vendors) {
    const tab = page.getByRole("tab", { name: vendor, exact: true });
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    const panel = page.getByRole("tabpanel", { name: vendor, exact: true });
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("heading")).toHaveCount(0);
    await expect(page.locator("[role=tabpanel]:visible")).toHaveCount(1);
    const guide = guides[vendor];
    if (!guide) {
      await expect(panel.locator("p")).toHaveText(noHelpLine(vendor));
      await expect(panel.getByRole("link")).toHaveCount(0);
      expect(await panel.innerText()).not.toMatch(planNames);
      continue;
    }
    await expect(panel.locator("ol > li")).toHaveText(guide.clicks);
    for (const limit of guide.limits) await expect(panel.locator(".fine")).toContainText(limit);
    await expect(panel.locator(".source")).toHaveText(`Steps from ${guide.title}, read on ${READ}.`);
    await expect(panel.locator(".source a")).toHaveAttribute("href", guide.href);
    expect(makerDomains.some((domain) => new URL(guide.href).hostname.endsWith(domain))).toBe(true);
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

test("the ChatGPT tab claims no plan its maker's page does not name", async ({ page }) => {
  await open(page);
  await page.getByRole("tab", { name: "ChatGPT" }).click();
  await expect(page.locator("#panel-chatgpt")).not.toContainText(/\bonly\b|Plus|Pro\b|Go\b/);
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
  await selected(vendors.length - 1);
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

test("either pause button stops the hero line", async ({ page }) => {
  // The worst case: the shortest line next ("Works on my stove."), the fastest keys, then the first line
  // again as the third pick. A window that lets a third line in sees the first line and fails.
  await page.addInitScript(() => {
    let calls = 0;
    Math.random = () => (calls++ === 0 ? 1.5 / 17 : 0);
  });
  await page.clock.install();
  await open(page);
  await pauseClock(page);
  for (const button of [".assistants-pause", ".hero-pause"]) {
    const pause = page.locator(button);
    await pause.click();
    await expect(pause).toHaveAttribute("aria-pressed", "true");
    const before = await shown(page).textContent();
    expect(await page.locator(".mantra .typed").evaluate((typed) => getComputedStyle(typed, "::after").animationName), "the cursor stops blinking").toBe("none");
    await page.clock.runFor(20_000);
    await expect(shown(page)).toHaveText(before!);
    await pause.click();
    await expect(pause).toHaveAttribute("aria-pressed", "false");
  }
  // Erasing resumes within one idle poll (250 ms) and takes 18 ms a key, so the spoken line has
  // moved on within 2 s; a third line, which could be the first again, needs the 5 s hold first.
  await page.clock.runFor(2000);
  await expect(spoken(page)).not.toHaveText(mantras[0]!);
});

test.describe("without script", () => {
  test.use({ javaScriptEnabled: false });

  test("every assistant's steps show, and the address still shows", async ({ page }) => {
    await open(page);
    const panels = page.locator("[role=tabpanel]");
    await expect(panels).toHaveCount(vendors.length);
    for (const [i, panel] of (await panels.all()).entries()) {
      await expect(panel).toBeVisible();
      await expect(panel.getByRole("heading", { level: 3 })).toHaveText(vendors[i]!);
    }
    await expect(page.getByRole("tab")).toHaveCount(0);
    await expect(page.locator("[role=tab]:visible")).toHaveCount(0);
    await expect(page.locator(".copybox code")).toHaveText(mcp);
    await expect(page.locator(".quick-start")).toBeHidden();
    await expect(page.locator("section.stats")).toBeHidden();
    await expect(spoken(page)).toHaveText(mantras[0]!);
    await expect(shown(page)).toHaveText(`$ ${mantras[0]}`);
  });
});

test("on a 390 px phone the animation comes first and the headline shows without scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  const canvas = (await page.locator("#hero-canvas").boundingBox())!;
  const heading = (await page.getByRole("heading", { level: 1 }).boundingBox())!;
  expect(canvas.y).toBeLessThan(heading.y);
  expect(heading.y + heading.height).toBeLessThanOrEqual(844);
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

  test("the Quick start toast shows all its lines at once", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.clock.install();
    await open(page);
    await pauseClock(page);
    await quickStart(page).click();
    await expect(toastLines(page)).toHaveText(typed);
  });

  test("the totals' clock shows the load time and stands still", async ({ page }) => {
    await page.clock.install();
    const s = await openWithStats(page);
    await expect(stats(page)).toBeVisible();
    const first = await stats(page).locator(".stats-line").first().innerText();
    expect(first).toMatch(/^top - \d{2}:\d{2}:\d{2} up /);
    expect(first).toContain(`${s.chefs} chefs`);
    await pauseClock(page);
    await page.clock.runFor(5000);
    await expect(stats(page).locator(".stats-line").first()).toHaveText(first);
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
