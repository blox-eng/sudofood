import { expect } from "@playwright/test";
import { test } from "./hosts.ts";

// What page.evaluate reads in the browser; the project's lib has no DOM types.
declare const getComputedStyle: (element: unknown) => { fontSize: string; fontWeight: string; color: string };
declare const document: {
  documentElement: { scrollWidth: number };
  querySelector(selector: string): { insertAdjacentHTML(where: string, markup: string): void } | null;
};

type Look = { size: number; weight: string; color: string; top: number };

for (const width of [390, 1280]) {
  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { width, height: 800 } });

    test("step titles stand out from their text, and the details line is quieter", async ({ page }) => {
      await page.goto("/recipes/carbonara");
      const steps = page.locator("ol.steps > li");
      await expect(steps.first()).toBeVisible();
      const looks = await steps.evaluateAll((items) =>
        items.map((item) => {
          const look = (element: { getBoundingClientRect(): { top: number } } | null): Look | null => {
            if (!element) return null;
            const style = getComputedStyle(element);
            return { size: parseFloat(style.fontSize), weight: style.fontWeight, color: style.color, top: element.getBoundingClientRect().top };
          };
          const li = item as unknown as { querySelector(selector: string): { getBoundingClientRect(): { top: number } } | null };
          return { title: look(li.querySelector(":scope > h3")), text: look(li.querySelector(":scope > p:not([class])")), meta: look(li.querySelector(":scope > p.meta")) };
        }),
      );

      expect(looks.length).toBeGreaterThan(1);
      expect(looks.some(({ meta }) => meta)).toBe(true);
      for (const { title, text, meta } of looks) {
        expect(title, "each step has an h3").not.toBeNull();
        expect(text, "each step has its text in a p").not.toBeNull();
        expect(title!.size).toBeGreaterThanOrEqual(1.25 * text!.size);
        expect(title!.color !== text!.color || title!.weight !== text!.weight).toBe(true);
        expect(title!.top).toBeLessThan(text!.top);
        expect(text!.size).toBeGreaterThanOrEqual(14);
        if (meta) expect(meta.size).toBeLessThan(text!.size);
      }
    });
  });
}

const pages = ["/", "/recipes", "/recipes/carbonara", "/docs/", "/auth/account"];
const sectionLinks = ["[0] recipes", "[1] api docs", "[2] filters", "[3] account", "[4] connect"];

for (const width of [320, 390, 1280]) {
  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { width, height: 800 } });

    test("one header row, every section reachable", async ({ page }) => {
      for (const path of pages) {
        await page.goto(path);
        const header = page.locator("header:has(nav[aria-label='Site'])");
        const bar = (await header.boundingBox())!;
        expect(bar.height, `${path}: header height`).toBeLessThanOrEqual(60);
        const mark = (await header.locator("a[href='/']").first().boundingBox())!;
        expect(mark.x, `${path}: mark starts on screen`).toBeGreaterThanOrEqual(0);
        expect(mark.x + mark.width, `${path}: mark ends on screen`).toBeLessThanOrEqual(width);
        expect(mark.y + mark.height, `${path}: mark inside the bar`).toBeLessThanOrEqual(bar.y + bar.height + 1);

        // A <summary>: browsers announce it as a button, Playwright's role map has no role for it.
        const menu = header.getByLabel("Menu", { exact: true });
        const site = header.getByRole("navigation", { name: "Site" });
        if (width < 720) {
          await expect(header.locator("nav[aria-label='Site'] a")).toHaveCount(sectionLinks.length);
          await expect(header.locator("nav[aria-label='Site']")).toBeHidden();
          await menu.click();
          for (const name of sectionLinks) {
            const link = site.getByRole("link", { name });
            await expect(link, `${path}: ${name}`).toBeVisible();
            expect((await link.boundingBox())!.height, `${path}: ${name} height`).toBeGreaterThanOrEqual(44);
          }
        } else {
          await expect(menu).toBeHidden();
          for (const name of sectionLinks) await expect(site.getByRole("link", { name }), `${path}: ${name}`).toBeVisible();
        }
      }
    });
  });
}

const barPages = ["/", "/docs/", "/recipes", "/recipes/carbonara", "/auth/sign-in"];

for (const width of [390, 1280]) {
  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { width, height: 800 } });

    test("the bar keeps one height on every page", async ({ page }) => {
      const heights: Record<string, number> = {};
      for (const path of barPages) {
        await page.goto(path);
        heights[path] = (await page.locator("header:has(nav[aria-label='Site'])").boundingBox())!.height;
      }
      for (const path of barPages) expect(Math.abs(heights[path]! - heights["/recipes"]!), `${path}: ${JSON.stringify(heights)}`).toBeLessThanOrEqual(1);
    });
  });
}

test.describe("at 390 px", () => {
  test.use({ viewport: { width: 390, height: 800 } });

  // A phone zoomed out to fit a recipe whose photo strip ran wider than the screen, header and all
  // (2026-12-27: White Sandwich Bread with eight photos drew 745 px wide).
  test("a recipe with many photos stays as wide as the phone", async ({ page }) => {
    await page.goto("/recipes/carbonara");
    await page.evaluate(() => {
      const thumb = '<a href="#"><img src="data:," alt="" style="width:96px;height:64px"><small>step 1</small></a>';
      document.querySelector("main > section")!.insertAdjacentHTML("afterbegin", `<nav class="strip" aria-label="Photos">${thumb.repeat(8)}</nav>`);
    });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });

  test("the menu closes on a tap outside it and on Escape", async ({ page }) => {
    for (const path of barPages) {
      await page.goto(path);
      const menu = page.locator("header details.tui-menu");
      const open = page.locator("header details.tui-menu[open]");

      await menu.getByLabel("Menu", { exact: true }).click();
      await expect(open, `${path}: opened`).toHaveCount(1);
      // The left edge halfway down: page ground, below the open menu, beside every link and the
      // fixed key bar at the bottom of /recipes.
      await page.mouse.click(1, 400);
      await expect(open, `${path}: closed by a tap outside`).toHaveCount(0);
      expect(new URL(page.url()).pathname, `${path}: the tap stays on the page`).toBe(path);

      await menu.getByLabel("Menu", { exact: true }).click();
      await expect(open, `${path}: opened again`).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(open, `${path}: closed by Escape`).toHaveCount(0);
      await page.waitForTimeout(300);
      expect(new URL(page.url()).pathname, `${path}: Escape stays on the page`).toBe(path);
    }
  });
});
