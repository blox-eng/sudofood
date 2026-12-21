import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { type RecipePage, recipeDocument } from "../src/web/recipe.ts";
import { recipesMarkup } from "../src/web/recipes.ts";
// After the web modules: the API's modules import each other in a ring that only loads from the web side first.
import { photosOf } from "../src/api/photos.ts";
import type { PublishedRow } from "../src/api/routes/recipes.ts";

const api = "https://api.sudo.food";
const hosts = { ...env, PUBLIC_ORIGIN: "https://sudo.food", API_URL: api, MCP_URL: "https://mcp.sudo.food" };
const [a, b, c, d] = [1, 2, 3, 4].map((n) => `c0ffee00-0000-4000-8000-00000000000${n}`) as [string, string, string, string];
const title = "Cold-smoked salmon";
const steps = [
  { label: "Cure", text: "Cure the side in salt and sugar.", attachment_ids: [] },
  { label: "Smoke", text: "Smoke it cold for six hours.", attachment_ids: [d] },
];
const photos = photosOf({ attachment_ids: [a, b, c, d] }, steps.map((step) => step.attachment_ids), title, api);

const page: RecipePage = {
  slug: "salmon",
  title,
  level: "easy",
  totalMinutes: 400,
  servings: 4,
  ingredients: [],
  steps: steps.map(({ label, text }) => ({ label, text, images: [] })),
  rating: { count: 0, average: null },
  votes: { up: 0, down: 0, comments: [] },
  cookPhotos: [],
  image: photos[0]!.url,
  strip: photos.map(({ url, step }) => ({ image: url, step })),
  variations: [],
  updatedAt: "2026-12-20T00:00:00+00:00",
  estimatedTotalMinutes: false,
  estimatedServings: false,
};

const row: PublishedRow = {
  id: "salmon",
  title,
  level: "easy",
  main: "salmon",
  total_minutes: 400,
  created_at: "2026-12-20T00:00:00.000000+00:00",
  attachment_ids: [a, b, c, d],
  photos: 4,
  cooked: 0,
  author_handle: null,
  written_by_cook: false,
  technique_ids: [],
  equipment_ids: [],
  ingredient_tags: [],
  step1: steps[0]!.text,
  step_photos: steps.map((step) => step.attachment_ids),
  step_count: steps.length,
  ingredient_count: 0,
  base_servings: 4,
};

// Each photo's label under it, or null when it has none.
const labels = (strip: string) => [...strip.matchAll(/<img src="[^"]+\/attachments\/([^/]+)\/content"[^>]*>(?:<small>([^<]*)<\/small>)?/g)].map(([, id, label]) => [id, label ?? null]);
const want = [[a, "cover"], [b, null], [c, null], [d, "step 2"]];

describe("the photo strip's labels", () => {
  it("three unplaced photos: only the first says cover", async () => {
    const markup = await (await new Hono<{ Bindings: Env }>().get("/", (ctx) => recipeDocument(ctx, page)).request("/", {}, hosts)).text();
    expect(labels(/<nav class="strip" aria-label="Photos">([^]*?)<\/nav>/.exec(markup)![1]!)).toEqual(want);

    const list = recipesMarkup({ rows: [row], matched: 1, total: 1, view: "split", page: 1, api }).value;
    expect(labels(/<div class="strip">([^]*?)<\/div>/.exec(list)![1]!)).toEqual(want);
  });
});
