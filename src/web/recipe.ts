// A published recipe as its page at /recipes/<slug>: read here, drawn below.
import { unavailable } from "../api/errors.ts";
import { readRows } from "../api/routes/catalog.ts";
import { contentUrl } from "../api/attachment.ts";
import { photosReady } from "../config.ts";
import type { Version } from "../domain/version.ts";
import { db } from "../store/db.ts";

export type RecipePage = {
  slug: string;
  title: string;
  level: "easy" | "medium" | "hard";
  totalMinutes: number;
  servings: number;
  ingredients: { name: string; grams?: number; estimated: boolean }[];
  steps: { label: string; text: string }[];
  rating: { count: number; average: number | null };
  image?: string;
  updatedAt: string;
  estimatedTotalMinutes: boolean;
  estimatedServings: boolean;
};

type Row = {
  id: string;
  title: string;
  level: RecipePage["level"];
  total_minutes: number;
  body: Version;
  attachment_ids: string[];
  updated_at: string;
};

const columns = "id,title,level,total_minutes,body,attachment_ids,updated_at";

// Only the published current version, read as anyone: row-level security draws the same line.
export async function readRecipePage(env: Env, slug: string): Promise<RecipePage | undefined> {
  const read = db(env);
  const [rows, rating] = await Promise.all([
    readRows<Row>(read, `/recipes_current?select=${columns}&id=eq.${encodeURIComponent(slug)}&status=eq.published`),
    readRating(read, slug),
  ]);
  const row = rows[0];
  if (!row) return undefined;
  const unchecked = new Set(row.body.verify_fields);
  return {
    slug: row.id,
    title: row.title,
    level: row.level,
    totalMinutes: row.total_minutes,
    servings: row.body.base_servings,
    ingredients: row.body.ingredients.map(({ name, grams }, i) => ({ name, ...(grams !== undefined && { grams }), estimated: unchecked.has(`/ingredients/${i}/grams`) })),
    steps: row.body.steps.map(({ label, text }) => ({ label, text })),
    rating,
    ...(photosReady(env) && row.attachment_ids[0] && { image: contentUrl(env, row.attachment_ids[0]) }),
    updatedAt: row.updated_at,
    estimatedTotalMinutes: unchecked.has("/total_minutes"),
    estimatedServings: unchecked.has("/base_servings"),
  };
}

async function readRating(read: ReturnType<typeof db>, slug: string): Promise<RecipePage["rating"]> {
  const res = await read("/rpc/recipe_rating", { method: "POST", body: JSON.stringify({ recipe: slug }) });
  if (!res.ok) {
    console.error("recipe page: the database answered", res.status, await res.text());
    throw unavailable();
  }
  return (await res.json()) as RecipePage["rating"];
}
