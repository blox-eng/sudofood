import { describe, expect, it } from "vitest";
import { median, misses, type Medians, type Targets } from "../scripts/lighthouse-median.ts";

function report(performance: number, cls: number, extra: { errors?: number } = {}) {
  return {
    categories: {
      performance: { score: performance },
      accessibility: { score: 1 },
      "best-practices": { score: 0.93 },
      seo: { score: 1 },
    },
    audits: {
      "largest-contentful-paint": { numericValue: 1200 },
      "cumulative-layout-shift": { numericValue: cls },
      "total-blocking-time": { numericValue: 640 },
      "errors-in-console": { details: { items: Array.from({ length: extra.errors ?? 0 }) } },
    },
  };
}

const met: Medians = { performance: 99, accessibility: 100, bestPractices: 100, seo: 100, lcp: 1500, cls: 0.02, tbt: 100, consoleErrors: 0 };
const targets: { mobile: Targets; desktop: Targets } = {
  mobile: { performance: 90, accessibility: 100, bestPractices: 100, seo: 100, cls: 0.05, tbt: 150, lcp: 2000 },
  desktop: { performance: 98, accessibility: 100, bestPractices: 100, seo: 100, cls: 0.05 },
};

describe("lighthouse median", () => {
  it("median of three reports takes the middle score and metric", () => {
    const m = median([report(0.7, 0.4), report(0.62, 0.5), report(0.64, 0.46)]);
    expect(m.performance).toBe(64);
    expect(m.cls).toBe(0.46);
    expect(m.bestPractices).toBe(93);
    expect(m.lcp).toBe(1200);
    expect(m.tbt).toBe(640);
  });

  it("counts the console errors at the median", () => {
    const m = median([report(0.9, 0, { errors: 1 }), report(0.9, 0, { errors: 0 }), report(0.9, 0, { errors: 3 })]);
    expect(m.consoleErrors).toBe(1);
  });

  it("a target miss is named", () => {
    const lines = misses({ mobile: { ...met, performance: 64 }, desktop: { ...met, performance: 99 } }, targets);
    expect(lines).toEqual(["mobile performance 64 < 90"]);
  });

  it("names each missed metric with its form", () => {
    const lines = misses(
      { mobile: { ...met, cls: 0.12, tbt: 640, lcp: 2400, consoleErrors: 1 }, desktop: { ...met, bestPractices: 93 } },
      targets,
    );
    expect(lines).toEqual([
      "mobile cls 0.12 > 0.05",
      "mobile tbt 640 > 150",
      "mobile lcp 2400 > 2000",
      "mobile consoleErrors 1 > 0",
      "desktop bestPractices 93 < 100",
    ]);
  });

  it("names nothing when every target is met", () => {
    expect(misses({ mobile: met, desktop: met }, targets)).toEqual([]);
  });
});
