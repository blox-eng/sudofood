import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { type RecipePage, recipeDocument } from "../src/web/recipe.ts";
import { typeScale } from "../src/web/type-scale.ts";

const hosts = { PUBLIC_ORIGIN: "https://sudo.food", API_URL: "https://api.sudo.food", MCP_URL: "https://mcp.sudo.food" } as unknown as Env;

const page: RecipePage = {
  slug: "carbonara",
  title: "Tagliatelle Carbonara",
  level: "easy",
  totalMinutes: 35,
  servings: 2,
  ingredients: [{ name: "Black pepper", estimated: false }],
  steps: [
    { label: "Boil the pasta", text: "Boil the pasta in salted water.", images: [], minutes: { value: 4, estimated: false } },
    { label: "Toss <it>", text: "Toss the pasta with the eggs off the heat.", images: [] },
  ],
  rating: { count: 0, average: null },
  votes: { up: 0, down: 0, comments: [] },
  cookPhotos: [],
  strip: [],
  variations: [],
  updatedAt: "2026-12-14T00:00:00+00:00",
  estimatedTotalMinutes: false,
  estimatedServings: false,
};

describe("the fonts", () => {
  it("a recipe page preloads both faces its headings paint in", async () => {
    const app = new Hono<{ Bindings: Env }>().get("/", (c) => recipeDocument(c, page));
    const markup = await (await app.request("/", {}, hosts)).text();
    for (const face of ["Regular", "Bold"]) {
      expect(markup).toContain(`<link rel="preload" as="font" type="font/woff2" crossorigin href="/assets/fonts/JetBrainsMono-${face}.woff2">`);
    }
  });
});

describe("reading levels", () => {
  it("the docs carry the same type scale", () => {
    const css = readFileSync("site/overrides/assets/stylesheets/tui.css", "utf8");
    const pasted = /\/\* type-scale: start[^*]*\*\/([^]*?)\/\* type-scale: end \*\//.exec(css)?.[1];

    expect(pasted?.trim()).toBe(typeScale.trim());
  });

  it("a paragraph takes its size from the page", () => {
    const rule = /(?:^|\n)p\{([^}]*)\}/.exec(typeScale)?.[1];

    expect(rule).toBeDefined();
    expect(rule).not.toContain("font-size");
  });

  it("a step title is its own heading", async () => {
    const res = await new Hono<{ Bindings: Env }>().get("/", (c) => recipeDocument(c, page)).request("/", {}, hosts);
    const markup = await res.text();
    const steps = /<ol class="steps"[^>]*>([^]*?)<\/ol>/.exec(markup)![1]!;

    expect(steps).not.toContain("<strong>");
    expect(steps).toContain('<li><h3>1 Boil the pasta</h3><p>Boil the pasta in salted water.</p><p class="meta">4 min</p></li>');
    expect(steps).toContain("<li><h3>2 Toss &lt;it&gt;</h3><p>Toss the pasta with the eggs off the heat.</p></li>");
  });
});

describe("times", () => {
  it("times read in hours", async () => {
    const long: RecipePage = {
      ...page,
      totalMinutes: 2700,
      steps: [
        { label: "Cook sous vide", text: "Hold the bath.", images: [], minutes: { value: 480, estimated: false } },
        { label: "Glaze", text: "Glaze on the grill.", images: [], minutes: { value: 35, estimated: false }, target: { core_c: 63, rest_minutes: 3, estimated: false } },
      ],
    };
    const res = await new Hono<{ Bindings: Env }>().get("/", (c) => recipeDocument(c, long)).request("/", {}, hosts);
    const markup = await res.text();

    expect(markup).toContain("45 h");
    expect(markup).toContain("8 h");
    expect(markup).toContain("35 min");
    expect(markup).toContain("rest 3 min");
    expect(markup).not.toMatch(/\b([6-9]\d|\d{3,}) min\b/);
    expect(markup).toMatch(/<meta name="description" content="[^"]*45 h/);
    expect(markup).toContain('"totalTime":"PT2700M"');
  });
});
