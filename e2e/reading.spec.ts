import { expect } from "@playwright/test";
import { test } from "./hosts.ts";

// What page.evaluate reads in the browser; the project's lib has no DOM types.
declare const getComputedStyle: (element: unknown) => { fontSize: string; fontWeight: string; color: string };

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
