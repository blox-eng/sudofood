// The front page's Lighthouse targets are the spec's Done-when numbers; this file only does the arithmetic.

export type Medians = {
  performance: number;
  accessibility: number;
  bestPractices: number;
  seo: number;
  lcp: number;
  cls: number;
  tbt: number;
  consoleErrors: number;
};

export type Targets = {
  performance: number;
  accessibility: number;
  bestPractices: number;
  seo: number;
  cls: number;
  tbt?: number;
  lcp?: number;
};

export type Form = "mobile" | "desktop";

export const targets: Record<Form, Targets> = {
  mobile: { performance: 90, accessibility: 100, bestPractices: 100, seo: 100, cls: 0.05, tbt: 150, lcp: 2000 },
  desktop: { performance: 98, accessibility: 100, bestPractices: 100, seo: 100, cls: 0.05 },
};

type Report = {
  categories: Record<"performance" | "accessibility" | "best-practices" | "seo", { score: number | null }>;
  audits: {
    "largest-contentful-paint": { numericValue?: number };
    "cumulative-layout-shift": { numericValue?: number };
    "total-blocking-time": { numericValue?: number };
    "errors-in-console": { details?: { items?: unknown[] } };
  };
};

function middle(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

export function median(reports: Report[]): Medians {
  const score = (key: keyof Report["categories"]) =>
    Math.round(middle(reports.map((r) => r.categories[key].score ?? 0)) * 100);
  const metric = (key: "largest-contentful-paint" | "cumulative-layout-shift" | "total-blocking-time") =>
    middle(reports.map((r) => r.audits[key].numericValue ?? 0));
  return {
    performance: score("performance"),
    accessibility: score("accessibility"),
    bestPractices: score("best-practices"),
    seo: score("seo"),
    lcp: Math.round(metric("largest-contentful-paint")),
    cls: Number(metric("cumulative-layout-shift").toFixed(3)),
    tbt: Math.round(metric("total-blocking-time")),
    consoleErrors: middle(reports.map((r) => r.audits["errors-in-console"].details?.items?.length ?? 0)),
  };
}

const higherIsBetter = ["performance", "accessibility", "bestPractices", "seo"] as const;
const lowerIsBetter = ["cls", "tbt", "lcp"] as const;

export function misses(medians: Record<Form, Medians>, goals: Record<Form, Targets>): string[] {
  const lines: string[] = [];
  for (const form of ["mobile", "desktop"] as const) {
    const got = medians[form];
    const goal = goals[form];
    for (const key of higherIsBetter) if (got[key] < goal[key]) lines.push(`${form} ${key} ${got[key]} < ${goal[key]}`);
    for (const key of lowerIsBetter) {
      const limit = goal[key];
      if (limit !== undefined && got[key] > limit) lines.push(`${form} ${key} ${got[key]} > ${limit}`);
    }
    if (got.consoleErrors > 0) lines.push(`${form} consoleErrors ${got.consoleErrors} > 0`);
  }
  return lines;
}
