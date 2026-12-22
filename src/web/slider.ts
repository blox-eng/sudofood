// The front page's recipe slider, drawn on the server so crawlers and visitors with no script get real links.
// Titles and handles are cooks' words: they only ever pass through `html`, which escapes them.
import { html, type Markup } from "./layout.ts";
import { duration, plural } from "./recipe-text.ts";
import type { IndexItem } from "./recipes.ts";
import { rendition } from "./renditions.ts";

export const sliderCap = 24;
const cardWidth = 280 + 18;
const widestFrame = 1680;
const eagerCovers = 6;

type Photo = IndexItem["strip"][number];

const srcset = (url: string, env: Env) => `${rendition(url, 320, env)} 320w, ${rendition(url, 640, env)} 640w`;

// The cover is the recipe's own first photo, else its first photo of all. The reel plays each step photo
// once, in step order, then the cover; a photo never plays twice.
function coverAndReel(strip: Photo[]) {
  const cover = strip.find((photo) => photo.step === null) ?? strip[0];
  if (!cover) return undefined;
  const seen = new Set([cover.url]);
  const steps = [];
  for (const photo of strip.filter((photo) => photo.step !== null).sort((a, b) => a.step! - b.step!)) {
    if (seen.has(photo.url)) continue;
    seen.add(photo.url);
    steps.push(photo);
  }
  return { cover, reel: [...steps.map((photo) => ({ photo, label: `step ${photo.step}` })), { photo: cover, label: "done" }] };
}

export function sliderMarkup(items: IndexItem[], total: number, env: Env): Markup {
  const shown = items.slice(0, sliderCap);
  if (shown.length === 0) return html``;
  // The row loops only when it overflows the widest frame; then it repeats enough to fill two frames, so the loop has no gap.
  const still = shown.length * cardWidth < widestFrame;
  const copies = still ? 1 : Math.ceil((2 * widestFrame) / (shown.length * cardWidth)) + 1;
  let images = 0;

  const card = (item: IndexItem, repeat: boolean) => {
    const photos = coverAndReel(item.strip);
    const skip = repeat && html` tabindex="-1"`;
    const reel = photos?.reel.map(({ photo, label }) => ({ src: rendition(photo.url, 320, env), srcset: srcset(photo.url, env), label }));
    const lazy = photos && images++ >= eagerCovers && html` loading="lazy"`;
    const picture = photos
      ? html`<img src="${rendition(photos.cover.url, 320, env)}" srcset="${srcset(photos.cover.url, env)}" sizes="280px" width="280" height="210" alt="" decoding="async"${lazy}>`
      : html`<span class="tile" aria-hidden="true"># no photo yet</span>`;
    return html`<article class="card" data-id="${item.id}"${repeat ? html` aria-hidden="true"` : reel && html` data-reel="${JSON.stringify(reel)}"`}><a class="photo" href="/recipes/${item.id}"${skip}>${picture}<span class="name">${item.title}</span></a><p class="facts">${duration(item.total_minutes)} · ${item.level}${item.by && html` · by ${item.by}`}</p><button type="button" class="cook" data-id="${item.id}" data-title="${item.title}"${skip}>&gt;_ cook</button><a class="open" href="/recipes/${item.id}"${skip}>open →</a></article>`;
  };

  const track = Array.from({ length: copies }, (_, copy) => shown.map((item) => card(item, copy > 0)));
  return html`<section class="slider" data-slider${still && html` data-still`} aria-labelledby="cooking-now"><header><h2 id="cooking-now">── cooking now on sudo.food · ${plural(total, "recipe")}</h2><a class="all" href="/recipes">all recipes →</a><button type="button" class="pause" aria-pressed="false" aria-label="pause the slider">[❚❚]</button></header><div class="track">${track}</div></section>`;
}
