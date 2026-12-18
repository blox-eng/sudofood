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

describe("reading levels", () => {
  it("the docs carry the same type scale", () => {
    const css = readFileSync("site/overrides/assets/stylesheets/tui.css", "utf8");
    const pasted = /\/\* type-scale: start[^*]*\*\/([^]*?)\/\* type-scale: end \*\//.exec(css)?.[1];

    expect(pasted?.trim()).toBe(typeScale.trim());
  });

  it("a step title is its own heading", async () => {
    const res = await new Hono<{ Bindings: Env }>().get("/", (c) => recipeDocument(c, page)).request("/", {}, hosts);
    const markup = await res.text();
    const steps = /<ol class="steps">([^]*?)<\/ol>/.exec(markup)![1]!;

    expect(steps).not.toContain("<strong>");
    expect(steps).toContain('<li><h3>1 Boil the pasta</h3><p>Boil the pasta in salted water.</p><p class="meta">4 min</p></li>');
    expect(steps).toContain("<li><h3>2 Toss &lt;it&gt;</h3><p>Toss the pasta with the eggs off the heat.</p></li>");
  });
});
