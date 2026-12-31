// A published recipe as its page at /recipes/<slug>: read here, drawn below.
import type { Context } from "hono";
import { ApiError, unavailable } from "../api/errors.ts";
import { readRows } from "../api/routes/catalog.ts";
import { contentUrl } from "../api/attachment.ts";
import { photosOf } from "../api/photos.ts";
import { photosReady, readHosts } from "../config.ts";
import type { Version } from "../domain/version.ts";
import { db } from "../store/db.ts";
import { connectSteps } from "./agent-prompt.ts";
import { askAgain, html, type Markup, panel, renderPage } from "./layout.ts";
import { duration } from "./recipe-text.ts";
import { notFoundPage } from "./pages.ts";

// A recipe's parent: its address, or "removed" when it is not published, which names nothing.
type Parent = { slug: string; title: string } | "removed";

export type RecipePage = {
  slug: string;
  title: string;
  level: "easy" | "medium" | "hard";
  totalMinutes: number;
  servings: number;
  ingredients: { name: string; grams?: number; estimated: boolean }[];
  steps: {
    label: string;
    text: string;
    images: string[];
    question?: string;
    minutes?: { value: number; estimated: boolean };
    target?: { core_c: number; rest_minutes: number; estimated: boolean };
  }[];
  rating: { count: number; average: number | null };
  votes: { up: number; down: number; comments: { handle: string; comment: string; vote: "up" | "down" }[] };
  cookPhotos: { image: string; stepLabel?: string }[];
  // Every photo of the recipe once, cover first, by the photo rule of src/api/photos.ts; step is 1-based.
  strip: { image: string; step: number | null }[];
  basedOn?: Parent;
  handle?: string;
  note?: string;
  family?: { slug: string; title: string };
  variations: { slug: string; title: string; handle?: string; basedOn?: Parent; rating: RecipePage["rating"] }[];
  image?: string;
  updatedAt: string;
  publishedAt?: string;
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
  published_at: string | null;
};

type Mother = { id: string; title: string; parent_id: string | null; parent_title: string | null; parent_published: boolean | null; handle: string | null } | null;
type FamilyRow = Omit<NonNullable<Mother>, "parent_published"> & { parent_published: boolean; rating_count: number; rating_average: number | null };

const columns = "id,title,level,total_minutes,body,attachment_ids,updated_at,published_at";

// Only the published current version, read as anyone: row-level security draws the same line.
export async function readRecipePage(env: Env, slug: string): Promise<RecipePage | undefined> {
  const read = db(env);
  const photos = photosReady(env);
  const [rows, rating, votes, cookPhotos, mother, family] = await Promise.all([
    readRows<Row>(read, `/recipes_current?select=${columns}&id=eq.${encodeURIComponent(slug)}&status=eq.published`),
    rpc<RecipePage["rating"]>(read, "recipe_rating", { recipe: slug }),
    rpc<RecipePage["votes"]>(read, "recipe_votes", { recipe: slug }),
    photos ? rpc<{ attachment_id: string; step_label: string | null }[]>(read, "recipe_cook_photos", { recipe: slug, max: 12 }) : [],
    rpc<Mother>(read, "recipe_mother", { recipe: slug }),
    rpc<FamilyRow[]>(read, "recipe_family", { recipe: slug }),
  ]).catch((err) => {
    if (err instanceof ApiError) throw err;
    console.error("recipe page: the database cannot be reached", err);
    throw unavailable();
  });
  const row = rows[0];
  if (!row) return undefined;
  const unchecked = new Set(row.body.verify_fields);
  const strip = photosOf(row, row.body.steps.map((step) => step.attachment_ids ?? []), row.title, photos ? readHosts(env).api : null).map(({ url, step }) => ({ image: url, step }));
  return {
    slug: row.id,
    title: row.title,
    level: row.level,
    totalMinutes: row.total_minutes,
    servings: row.body.base_servings,
    ingredients: row.body.ingredients.map(({ name, grams }, i) => ({ name, ...(grams !== undefined && { grams }), estimated: unchecked.has(`/ingredients/${i}/grams`) })),
    steps: row.body.steps.map(({ label, text, attachment_ids = [], checkpoint, minutes, target }, n) => ({
      label,
      text,
      images: photos ? attachment_ids.map((id) => contentUrl(env, id)) : [],
      ...(checkpoint && { question: checkpoint.question }),
      ...(minutes !== undefined && { minutes: { value: minutes, estimated: unchecked.has(`/steps/${n}/minutes`) } }),
      ...(target !== undefined && { target: { core_c: target.core_c, rest_minutes: target.rest_minutes, estimated: unchecked.has(`/steps/${n}/target`) } }),
    })),
    rating,
    votes,
    cookPhotos: cookPhotos.map(({ attachment_id, step_label }) => ({ image: contentUrl(env, attachment_id), ...(step_label && { stepLabel: step_label }) })),
    strip,
    ...(mother?.handle && { handle: mother.handle }),
    ...(mother?.handle && row.body.note && { note: row.body.note }),
    ...(mother?.parent_published != null && { basedOn: parentOf(mother.parent_published, mother.parent_id, mother.parent_title) }),
    ...(mother && mother.id !== slug && mother.id !== mother.parent_id && { family: { slug: mother.id, title: mother.title } }),
    variations: family.map((variation) => ({
      slug: variation.id,
      title: variation.title,
      ...(variation.handle && { handle: variation.handle }),
      ...(variation.parent_id !== slug && { basedOn: parentOf(variation.parent_published, variation.parent_id, variation.parent_title) }),
      rating: { count: variation.rating_count, average: variation.rating_average },
    })),
    ...(strip[0] && { image: strip[0].image }),
    updatedAt: row.updated_at,
    ...(row.published_at && { publishedAt: row.published_at }),
    estimatedTotalMinutes: unchecked.has("/total_minutes"),
    estimatedServings: unchecked.has("/base_servings"),
  };
}

const parentOf = (published: boolean, slug: string | null, title: string | null): Parent => (published && slug && title ? { slug, title } : "removed");

async function rpc<T>(read: ReturnType<typeof db>, name: string, args: object): Promise<T> {
  const res = await read(`/rpc/${name}`, { method: "POST", body: JSON.stringify(args) });
  if (!res.ok) {
    console.error("recipe page: the database answered", res.status, await res.text());
    throw unavailable();
  }
  return (await res.json()) as T;
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const ratingLine = ({ count, average }: RecipePage["rating"]) => `${average}/5 from ${plural(count, "done cook")}`;
const thumb = (vote: "up" | "down") => (vote === "up" ? "👍" : "👎");
const approximately = (estimated: boolean) => (estimated ? "≈ " : "");
const ingredientLine = ({ name, grams }: RecipePage["ingredients"][number]) => (grams === undefined ? name : `${grams} g ${name}`);
// The page's own line: site/recipe.ts rescales the number in data-grams.
const ingredientMarkup = ({ name, grams }: RecipePage["ingredients"][number]) => (grams === undefined ? html`${name}` : html`<span data-grams="${grams}">${grams}</span> g ${name}`);
// A step's own time and core target, the same words on the page and in the JSON-LD.
function stepFigures({ minutes, target }: RecipePage["steps"][number]): string {
  const time = minutes && `${approximately(minutes.estimated)}${duration(minutes.value)}`;
  const core = target && `${approximately(target.estimated)}Core ${target.core_c} °C${target.rest_minutes > 0 ? `, rest ${duration(target.rest_minutes)}` : ""}`;
  return [time, core].filter(Boolean).join(" · ");
}
const stepText = (step: RecipePage["steps"][number]) => [step.text, stepFigures(step)].filter(Boolean).join(" ");
const pageSeconds = 60;
const day = (timestamp: string) => timestamp.slice(0, 10);

// 160 characters is what a search result shows; the facts stay and the title gives way.
function describe({ title, servings, totalMinutes, level }: RecipePage): string {
  const facts = `${plural(servings, "serving")}, ${duration(totalMinutes)}, ${level}.`;
  const room = 160 - facts.length - 2;
  return `${title.length > room ? `${title.slice(0, room - 1)}…` : title}. ${facts}`;
}

const servingsLine = (servings: number) =>
  html`<button type="button" class="serve" data-add="-1" aria-label="Fewer servings" hidden>−</button><span class="servings" data-servings="${servings}" aria-live="polite">${plural(servings, "serving")}</span><button type="button" class="serve" data-add="1" aria-label="More servings" hidden>+</button>`;

// The cover large, then every photo as a link to itself: site/recipe.ts shows a chosen one large, and h and l move.
function photoStrip({ title, image, strip, steps }: RecipePage): Markup {
  const alt = (step: number | null) => (step === null ? title : `${title}, ${steps[step - 1]?.label ?? `step ${step}`}`);
  const cover = strip.findIndex(({ step }) => step === null);
  return html`${image && html`<div class="shown"><img src="${image}" alt="${title}"></div>`}
${strip.length > 1 && html`<nav class="strip" aria-label="Photos">${strip.map(
    ({ image: src, step }, i) =>
      html`<a href="${src}"${i === 0 ? html` aria-current="true"` : ""}><img src="${src}" alt="${alt(step)}" loading="lazy">${step !== null ? html`<small>step ${step}</small>` : i === cover && html`<small>cover</small>`}</a>`,
  )}</nav>`}`;
}

const stripCss = `.shown img{width:100%;max-height:420px;object-fit:cover}
.strip{display:flex;gap:8px;overflow-x:auto;margin:0 0 12px;padding-bottom:4px}
.strip a{flex:none;color:#959083;text-decoration:none;border:2px solid transparent}
.strip a[aria-current="true"]{border-color:#9ccf6e;color:#9ccf6e}
.strip img{width:96px;height:64px;object-fit:cover;margin:0}
.strip small{display:block;font-size:11px;padding:0 2px}
.serve{min-width:44px;min-height:44px;margin:0 6px;font-size:18px}
.check{margin:6px 0;color:#9ccf6e}
.steps{list-style:none;padding:0}
.steps>li+li{margin-top:22px}
.steps .add-photo{display:block;min-width:44px;min-height:44px;padding:0;background:none;color:#959083;font-weight:400;text-align:left}
.steps .add-photo:not([disabled]):hover{color:#9ccf6e}
.steps .add-photo[disabled]{opacity:1}
.said{color:#e8845a;margin:0}`;

const basedOnLine = (parent: Parent) => (parent === "removed" ? "based on a removed recipe" : html`based on <a href="/recipes/${parent.slug}">${parent.title}</a>`);

export function recipeDocument(c: Context<{ Bindings: Env }>, page: RecipePage): Response {
  const { site, api, mcp } = readHosts(c.env);
  const { title, rating, votes, image, estimatedServings, estimatedTotalMinutes } = page;
  const canonical = `${site}/recipes/${page.slug}`;
  const estimates =
    estimatedServings ||
    estimatedTotalMinutes ||
    page.ingredients.some((ingredient) => ingredient.estimated) ||
    page.steps.some(({ minutes, target }) => minutes?.estimated || target?.estimated);
  const images = [...new Set([...(image ? [image] : []), ...page.steps.flatMap((step) => step.images)])];
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "Recipe",
    name: title,
    description: describe(page),
    ...(page.publishedAt && { datePublished: day(page.publishedAt) }),
    ...(images.length > 0 && { image: images.length === 1 ? images[0] : images }),
    author: { "@type": "Organization", name: "sudo.food" },
    recipeYield: plural(page.servings, "serving"),
    totalTime: `PT${page.totalMinutes}M`,
    recipeIngredient: page.ingredients.map(ingredientLine),
    recipeInstructions: page.steps.map((step) => ({ "@type": "HowToStep", name: step.label, text: stepText(step), ...(step.images.length > 0 && { image: step.images }) })),
    ...(rating.count > 0 && {
      aggregateRating: { "@type": "AggregateRating", ratingValue: rating.average, ratingCount: rating.count, bestRating: 5, worstRating: 1 },
    }),
  };
  const panels: [string, Markup][] = [
    [
      "recipe",
      html`<h1>${title}</h1>
${photoStrip(page)}
<p>${approximately(estimatedServings)}${servingsLine(page.servings)} · ${approximately(estimatedTotalMinutes)}${duration(page.totalMinutes)} · ${page.level}${page.publishedAt && ` · published ${day(page.publishedAt)}`}</p>
${rating.count > 0 && html`<p>${ratingLine(rating)}</p>`}
${votes.up + votes.down > 0 && html`<p>👍 ${votes.up} · 👎 ${votes.down}</p>`}
${votes.comments.length > 0 && html`<ul class="plain">${votes.comments.map(({ handle, comment, vote }) => html`<li>${thumb(vote)} ${handle}: ${comment}</li>`)}</ul>`}
${(page.basedOn || page.family || page.handle) && html`<p>${page.basedOn && basedOnLine(page.basedOn)}${page.basedOn && page.handle && " · "}${page.handle && html`by ${page.handle}`}${(page.basedOn || page.handle) && page.family && " · "}${page.family && html`family: <a href="/recipes/${page.family.slug}">${page.family.title}</a>`}</p>`}
${page.handle && page.note && html`<p>${page.handle}'s note: ${page.note}</p>`}
${estimates && html`<p class="dim">≈ estimate, not yet checked</p>`}`,
    ],
    ["ingredients", html`<ul class="plain">${page.ingredients.map((ingredient) => html`<li>${approximately(ingredient.estimated && ingredient.grams !== undefined)}${ingredientMarkup(ingredient)}</li>`)}</ul>`],
    [
      "steps",
      html`<ol class="steps" data-sitekey="${c.env.TURNSTILE_SITE_KEY}">${page.steps.map(
        (step, i) =>
          html`<li><h3>${i + 1} ${step.label}</h3><p>${step.text}</p>${stepFigures(step) && html`<p class="meta">${stepFigures(step)}</p>`}${step.question && html`<p class="check">checkpoint: ${step.question}</p>`}${step.images.map((src) => html`<img src="${src}" alt="${`${title}, ${step.label}`}" loading="lazy">`)}</li>`,
      )}</ol>`,
    ],
    ...(page.cookPhotos.length > 0
      ? [
          [
            "from the cooks",
            html`${page.cookPhotos.map(
              ({ image: src, stepLabel }) =>
                html`<figure><img src="${src}" alt="${stepLabel ? `${title}, ${stepLabel}` : title}" loading="lazy">${stepLabel && html`<figcaption>${stepLabel}</figcaption>`}</figure>`,
            )}`,
          ] as [string, Markup],
        ]
      : []),
    ...(page.variations.length > 0
      ? [
          [
            "variations",
            html`<ul class="plain">${page.variations.map(
              ({ slug, title: name, handle, basedOn, rating: lines }) =>
                html`<li><a href="/recipes/${slug}">${name}</a>${handle && html` by ${handle}`}${lines.count > 0 && html` · ${ratingLine(lines)}`}${basedOn && html` · ${basedOnLine(basedOn)}`}</li>`,
            )}</ul>`,
          ] as [string, Markup],
        ]
      : []),
    [
      "cook it with your assistant",
      html`<p>Address: <b>${mcp}</b></p>
<ol>${connectSteps.map((step) => html`<li>${step}</li>`)}</ol>
<p><a href="/">Quick start</a></p>`,
    ],
  ];
  const body = html`${panels.map(([name, content], i) => panel(`[${i + 1}] ${name}`, content))}`;
  return renderPage(c, { title, body, scriptSrc: "/assets/recipe.js", turnstile: "on demand", css: stripCss, description: describe(page), canonical, image, jsonLd, imgOrigin: api, cacheSeconds: pageSeconds });
}

const pageKey = (env: Env, slug: string) => `${readHosts(env).site}/recipes/${slug}`;

// The owner's change goes live: the page leaves this data centre's edge. Another data centre's copy, as
// when a cloud assistant adds the photos, lives out its minute. The change is saved either way.
export const forgetRecipePage = (env: Env, slug: string) =>
  caches.default.delete(pageKey(env, slug)).catch((err) => console.error("recipe page: the edge copy was not cleared", slug, err));

// The page at /recipes/<slug>, kept at the edge for a minute; the browser asks again each time. Only a
// page is kept, never a 404, so a recipe the owner publishes is live at once, and forgetRecipePage makes
// their change show at once. Tests may run without the edge cache or a context.
export async function recipeResponse(c: Context<{ Bindings: Env }>, slug: string): Promise<Response> {
  const cache = typeof caches === "undefined" ? undefined : caches.default;
  const key = pageKey(c.env, slug);
  const head = c.req.method === "HEAD";
  const hit = await cache?.match(key);
  if (hit) {
    // A copy: the cache's own answer has headers that later middleware cannot set.
    const copy = new Response(head ? null : hit.body, hit);
    copy.headers.set("x-cache", "hit");
    copy.headers.set("cache-control", askAgain);
    return copy;
  }
  const page = await readRecipePage(c.env, slug);
  if (!page) return notFoundPage(c);
  const res = recipeDocument(c, page);
  if (cache) {
    const stored = cache.put(key, res.clone());
    try {
      c.executionCtx.waitUntil(stored);
    } catch {
      await stored;
    }
  }
  const answer = new Response(head ? null : res.body, res);
  answer.headers.set("cache-control", askAgain);
  return answer;
}
