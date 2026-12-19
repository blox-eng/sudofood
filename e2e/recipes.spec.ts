import { expect, type Page } from "@playwright/test";
import { call } from "./cook.ts";
import { local, test } from "./hosts.ts";

// What page.evaluate reads in the browser; the project's lib has no DOM types.
declare const document: { documentElement: { scrollWidth: number } };
declare const window: { __longTasks: number[] };
declare const PerformanceObserver: new (callback: (list: { getEntries(): { duration: number }[] }) => void) => { observe(options: object): void };

const index = (filter = "") => call(`${local.site}/recipes/index.json?filter=${encodeURIComponent(filter)}`) as Promise<{ total: number; items: { id: string }[] }>;

// A network address of each test's own: a search with no sign-in counts against the anonymous read
// limit (30 a minute per address), and every test here searches from the same machine.
test.beforeEach(async ({ page }) => {
  await page.setExtraHTTPHeaders({ "cf-connecting-ip": `198.51.100.${1 + Math.floor(Math.random() * 250)}` });
});

const panel = (page: Page) => page.getByRole("dialog", { name: "Search recipes" });
const prompt = (page: Page) => panel(page).getByRole("combobox");
const suggestion = (page: Page, label: string) => panel(page).getByRole("option").filter({ has: page.locator(".v", { hasText: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) });
const listIds = (page: Page) => page.locator(".list .entry").evaluateAll((links) => links.map((a) => (a as unknown as { pathname: string }).pathname.split("/").pop()!));

test.describe("at 1280 px", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test.beforeEach(async ({ page }) => {
    await page.goto("/recipes");
    await page.evaluate(() => (globalThis as unknown as { localStorage: { clear(): void } }).localStorage.clear());
    await page.goto("/recipes");
  });

  test("Ctrl+F opens the search; fields, then values with their counts; Enter applies in the index's order", async ({ page }) => {
    await page.keyboard.press("Control+f");
    await expect(panel(page)).toBeVisible();
    await expect(prompt(page)).toBeFocused();
    await page.keyboard.type("tec");
    await expect(suggestion(page, "technique_ids:")).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(prompt(page)).toHaveValue("technique_ids:");
    await page.keyboard.type("roa");
    const roast = suggestion(page, "technique_ids:roast");
    const { total, items } = await index("technique_ids:roast");
    await expect(roast.locator(".n")).toHaveText(String(total));
    expect(items.map(({ id }) => id)).toEqual(expect.arrayContaining(["doner", "porchetta"]));
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/filter=technique_ids%3Aroast/);
    await expect(page.locator(".qline")).toContainText("technique_ids:roast");
    expect(await listIds(page)).toEqual(items.map(({ id }) => id));
  });

  test("each value after OR shows the total index.json gives for it", async ({ page }) => {
    await page.keyboard.press("/");
    await page.keyboard.type("level:easy OR main:");
    const options = panel(page).getByRole("option");
    await expect(options.first()).toBeVisible();
    const labels = await options.locator(".v").allTextContents();
    expect(labels.length).toBeGreaterThan(0);
    const want = await Promise.all(labels.map((label) => index(`level:easy OR ${label}`)));
    for (const [i, label] of labels.entries()) await expect(suggestion(page, label).locator(".n")).toHaveText(String(want[i]!.total));
  });

  test("each pause in typing sends at most one request", async ({ page }) => {
    await page.keyboard.press("/");
    await page.waitForTimeout(700);
    const sent: string[] = [];
    page.on("request", (req) => {
      if (/\/recipes\/[^/]+\.json/.test(new URL(req.url()).pathname)) sent.push(req.url());
    });
    await page.keyboard.type("level:easy", { delay: 30 });
    await page.waitForTimeout(700);
    expect(sent).toHaveLength(1);
    await page.keyboard.type(" OR main:", { delay: 30 });
    await page.waitForTimeout(700);
    expect(sent.length).toBeLessThanOrEqual(2);
    await page.keyboard.press("Backspace");
    await page.keyboard.type(":", { delay: 30 });
    await page.waitForTimeout(700);
    expect(sent.length, "a query already answered is not asked again").toBeLessThanOrEqual(2);
  });

  test("a query that does not parse shows the parser's message once the word is finished, and keeps the matches", async ({ page }) => {
    await page.keyboard.press("Control+f");
    await page.keyboard.type("total_minutes:[* TO 45");
    await page.waitForTimeout(700);
    await expect(panel(page).locator(".err")).toHaveText("");
    await page.keyboard.type(" AND level:easy");
    await expect(panel(page).locator(".err")).toContainText("missing `]`");
    await expect(panel(page).locator(".res .row").first()).toBeVisible();
  });

  test("a word still being typed shows no error until Enter", async ({ page }) => {
    await page.keyboard.press("Control+f");
    await page.keyboard.type("level:easy OR main:");
    await expect(panel(page).getByRole("option").first()).toBeVisible();
    await page.waitForTimeout(700);
    await expect(panel(page).locator(".err")).toHaveText("");
    await page.keyboard.press("Enter");
    await expect(panel(page).locator(".err")).toContainText("✗");
    await expect(page).toHaveURL(/\/recipes$/);
  });

  test("a rate-limited search says when to try again and keeps the last matches", async ({ page }) => {
    await page.keyboard.press("Control+f");
    const rows = panel(page).locator(".res .row");
    await expect(rows.first()).toBeVisible();
    await page.route("**/recipes/index.json?*", (route) => route.fulfill({ status: 429, headers: { "retry-after": "12" }, contentType: "text/html", body: "<p>slow down</p>" }));
    await page.keyboard.type("level:easy");
    await expect(panel(page).locator(".err")).toHaveText("Too many searches. Try again in 12 s.");
    await expect(rows.first()).toBeVisible();
    await page.unroute("**/recipes/index.json?*");
    await page.route("**/recipes/index.json?*", (route) => route.fulfill({ status: 429, contentType: "text/html", body: "<p>slow down</p>" }));
    await page.keyboard.type(" AND main:pork");
    await expect(panel(page).locator(".err")).toHaveText("Too many searches. Try again in 60 s.");
    await expect(rows.first()).toBeVisible();
  });

  test("a second Ctrl+F closes the panel and lets the browser's own find run", async ({ page }) => {
    await page.keyboard.press("Control+f");
    await expect(panel(page)).toBeVisible();
    // Read on window, after the page's own listener on document has run.
    await page.evaluate(() => {
      const w = globalThis as unknown as { __prevented?: boolean; addEventListener(type: string, fn: (e: { defaultPrevented: boolean }) => void): void };
      w.addEventListener("keydown", (e) => {
        w.__prevented = e.defaultPrevented;
      });
    });
    await page.keyboard.press("Control+f");
    expect(await page.evaluate(() => (globalThis as unknown as { __prevented?: boolean }).__prevented)).toBe(false);
    await expect(panel(page)).toBeHidden();
  });

  test("a query that matches nothing says so and points at ⌘F", async ({ page }) => {
    await page.keyboard.press("/");
    await page.keyboard.type("technique_ids:nothing");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/filter=technique_ids%3Anothing/);
    await expect(page.locator(".list")).toContainText("No recipe matches.");
    await expect(page.locator(".pvbox")).toContainText("⌘F");
  });

  test("1, 2, 3 switch views and a reload keeps the last; j, k, Enter open; esc comes back; ? shows the keys", async ({ page }) => {
    await page.keyboard.press("1");
    await expect(page.locator(".feat, .grid").first()).toBeVisible();
    await page.reload();
    await expect(page.locator(".grid")).toBeVisible();
    await page.keyboard.press("3");
    await expect(page.locator("table")).toBeVisible();
    await page.goto("/recipes");
    await expect(page.locator("table")).toBeVisible();
    await page.keyboard.press("2");
    await expect(page.locator(".split")).toBeVisible();
    // The list is drawn on the server, before the script that hears the keys has run.
    await page.waitForLoadState("load");

    const ids = await listIds(page);
    await page.keyboard.press("j");
    await page.keyboard.press("j");
    await page.keyboard.press("k");
    await expect(page.locator(".entry.sel")).toHaveAttribute("href", `/recipes/${ids[1]}`);
    await expect(page.locator(".pvbox h2")).toHaveText(await page.locator(".entry.sel .rt b").evaluate((b) => (b.textContent ?? "").replace(/^▲ /, "")));
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/recipes/${ids[1]}$`));
    await page.waitForLoadState("load");
    await page.keyboard.press("Escape");
    await expect(page).toHaveURL(/\/recipes$/);
    await page.waitForLoadState("load");

    await page.keyboard.press("?");
    await expect(page.getByRole("dialog", { name: "Keys" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Keys" })).toBeHidden();
  });

  test("typing 20 characters records no long task over 50 ms", async ({ page }) => {
    await page.keyboard.press("/");
    await page.evaluate(() => {
      window.__longTasks = [];
      new PerformanceObserver((list) => window.__longTasks.push(...list.getEntries().map((e) => e.duration))).observe({ type: "longtask" });
    });
    await page.keyboard.type("level:easy AND main:p", { delay: 30 });
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => window.__longTasks.filter((d) => d > 50))).toEqual([]);
  });
});

test.describe("at 390 px", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const tallEnough = async (page: Page) => {
    for (const button of await page.locator("button:visible, .bottom a:visible").all()) {
      const box = await button.boundingBox();
      expect(box!.height, await button.evaluate((b) => b.outerHTML.slice(0, 80))).toBeGreaterThanOrEqual(44);
    }
  };

  test("the split view lists only, the gallery is one column, the table keeps photo, name and time", async ({ page }) => {
    await page.goto("/recipes");
    await page.evaluate(() => (globalThis as unknown as { localStorage: { clear(): void } }).localStorage.clear());
    await page.goto("/recipes");
    await expect(page.locator(".pvbox")).toBeHidden();
    await noSideScroll(page);
    await tallEnough(page);
    const bar = page.getByRole("navigation", { name: "Phone controls" });
    await expect(bar.getByRole("button", { name: "search" })).toBeVisible();
    await expect(bar.getByRole("button", { name: /view/ })).toBeVisible();
    const header = page.locator("body > header");
    expect((await header.boundingBox())!.height).toBeLessThanOrEqual(52);

    await bar.getByRole("button", { name: /view/ }).click();
    await expect(page.locator(".grid")).toBeVisible();
    await noSideScroll(page);
    await tallEnough(page);
    const cards = page.locator(".grid .card");
    if ((await cards.count()) > 1) {
      const [a, b] = [await cards.nth(0).boundingBox(), await cards.nth(1).boundingBox()];
      expect(b!.y).toBeGreaterThan(a!.y);
    }
    const strip = page.locator(".feat");
    if ((await strip.isVisible()) && (await strip.locator(".card").count()) > 1) {
      expect(await strip.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
      await page.waitForTimeout(1500);
      expect(await strip.evaluate((el) => el.scrollLeft)).toBe(0);
    }

    await bar.getByRole("button", { name: /view/ }).click();
    await expect(page.locator("table")).toBeVisible();
    await noSideScroll(page);
    expect(await page.locator("th:visible").allTextContents()).toEqual(["PHOTO", "NAME", "TIME"]);

    await bar.getByRole("button", { name: /view/ }).click();
    await expect(page.locator(".split")).toBeVisible();
    const first = page.locator(".list .entry").first();
    const href = await first.getAttribute("href");
    await first.tap();
    await expect(page).toHaveURL(new RegExp(`${href}$`));
  });

  test("the search button opens the panel", async ({ page }) => {
    await page.goto("/recipes");
    await page.getByRole("navigation", { name: "Phone controls" }).getByRole("button", { name: "search" }).tap();
    await expect(panel(page)).toBeVisible();
    await noSideScroll(page);
    await tallEnough(page);
    await page.keyboard.type("tec");
    await expect(suggestion(page, "technique_ids:")).toBeVisible();
  });
});

test.describe("a recipe page", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("+ and − change the servings and every gram, and each button is at least 44 px", async ({ page }) => {
    await page.goto("/recipes/carbonara");
    const servings = page.locator(".servings");
    const first = page.locator("li", { has: page.locator("[data-grams]") }).first();
    await expect(servings).toHaveText("4 servings");
    await expect(first).toContainText("320 g");

    const more = page.getByRole("button", { name: "More servings" });
    const fewer = page.getByRole("button", { name: "Fewer servings" });
    for (const button of [more, fewer]) {
      const box = (await button.boundingBox())!;
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    }
    await more.click();
    await expect(servings).toHaveText("5 servings");
    await expect(first).toContainText("400 g");
    for (let n = 0; n < 4; n++) await fewer.click();
    await expect(servings).toHaveText("1 serving");
    await expect(first).toContainText("80 g");
  });

  // wrangler dev passes only the secrets wrangler.jsonc requires, so the local Worker has no Storage S3 key and
  // draws no photo. The page here is the Worker's own, with the strip tests/recipe-page.test.ts pins added.
  test("l shows the strip's next photo large and h the previous; a click shows it too", async ({ page }) => {
    const photos = ["cover", "step 1", "step 2"].map((label, n) => ({ src: `/assets/strip-${n}.jpg`, alt: `Crispy Porchetta, ${label}`, label }));
    const strip = `<div class="shown"><img src="${photos[0]!.src}" alt="Crispy Porchetta"></div><nav class="strip" aria-label="Photos">${photos
      .map(({ src, alt, label }, n) => `<a href="${src}"${n === 0 ? ' aria-current="true"' : ""}><img src="${src}" alt="${alt}" loading="lazy"><small>${label}</small></a>`)
      .join("")}</nav>`;
    await page.route("**/recipes/porchetta", async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, body: (await res.text()).replace("</h1>", `</h1>\n${strip}`) });
    });
    await page.goto("/recipes/porchetta");
    const shown = page.locator(".shown img");
    const links = page.locator(".strip a");

    await page.keyboard.press("l");
    await expect(shown).toHaveAttribute("src", photos[1]!.src);
    await expect(shown).toHaveAttribute("alt", photos[1]!.alt);
    await expect(links.nth(1)).toHaveAttribute("aria-current", "true");
    await expect(links.nth(0)).not.toHaveAttribute("aria-current", "true");
    await page.keyboard.press("l");
    await page.keyboard.press("l");
    await expect(shown).toHaveAttribute("src", photos[2]!.src);
    await page.keyboard.press("h");
    await page.keyboard.press("h");
    await page.keyboard.press("h");
    await expect(shown).toHaveAttribute("src", photos[0]!.src);
    await links.nth(2).click();
    await expect(page).toHaveURL(/\/recipes\/porchetta$/);
    await expect(shown).toHaveAttribute("src", photos[2]!.src);
  });
});
