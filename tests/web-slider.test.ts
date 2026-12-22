import { parseFragment } from "parse5";
import { describe, expect, it } from "vitest";
import type { IndexItem } from "../src/web/recipes.ts";
import { rendition } from "../src/web/renditions.ts";
import { sliderCap, sliderMarkup } from "../src/web/slider.ts";

const api = "https://api.sudo.food/attachments";
type Photo = IndexItem["strip"][number];
const own = (id: string): Photo => ({ url: `${api}/${id}/content`, alt: "a dish", step: null });
const at = (id: string, step: number): Photo => ({ url: `${api}/${id}/content`, alt: `a dish, step ${step}`, step });

// Every field a row carries, the ones no card may show marked so a test can look for them.
const item = (id: string, strip: Photo[] = [], over: Partial<IndexItem> = {}): IndexItem => ({
  id,
  title: `Dish ${id}`,
  level: "easy",
  main: "MAIN-FIELD",
  total_minutes: 35,
  by: "ana",
  cover: strip[0] ? { url: strip[0].url, alt: strip[0].alt } : null,
  photos: strip.length,
  cooked: 987654,
  technique_ids: ["TECHNIQUE-FIELD"],
  equipment_ids: ["EQUIPMENT-FIELD"],
  tags: ["TAG-FIELD"],
  created_at: "2026-01-02T03:04:05Z",
  steps: 7654,
  ingredients: 8765,
  servings: 9876,
  step1: "STEP1-FIELD",
  strip,
  ...over,
});
const items = (n: number) => Array.from({ length: n }, (_, i) => item(`r${i}`, [own(`c${i}`)]));

// The text a browser would show: parse5 drops the tags and decodes the entities.
type Node = { nodeName: string; value?: string; childNodes?: Node[] };
const textOf = (node: Node): string => (node.nodeName === "#text" ? node.value! : (node.childNodes ?? []).map(textOf).join(""));
const text = (markup: string) => textOf(parseFragment(markup) as Node).trim();
const cards = (markup: string) => markup.match(/<article[\s\S]*?<\/article>/g) ?? [];
const opening = (card: string) => card.match(/<article[^>]*>/)![0];
const shown = (markup: string) => cards(markup).filter((card) => !opening(card).includes('aria-hidden="true"'));
const attr = (tag: string, name: string) => {
  const value = tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];
  return value === undefined ? undefined : text(value);
};
const reelOf = (markup: string) => JSON.parse(attr(opening(cards(markup)[0]!), "data-reel")!);

describe("sliderMarkup", () => {
  it("a recipe title is text, not markup", () => {
    const title = "<img src=x onerror=alert(1)>";
    const out = sliderMarkup([item("evil", [own("c"), at("s", 1)], { title, by: '"><script>' })], 1).value;
    expect(out).not.toContain("<img src=x");
    expect(out).not.toContain("<script>");
    const link = out.match(/<a [^>]*href="\/recipes\/evil"[^>]*>[\s\S]*?<\/a>/)![0];
    expect(text(link)).toBe(title);
    expect(text(out)).toContain('"><script>');
  });

  it("each recipe is a real link", () => {
    const out = sliderMarkup([item("a"), item("b"), item("c")], 3).value;
    const links = shown(out).flatMap((card) => card.match(/<a [^>]*href="\/recipes\/[^"]+"/g) ?? []);
    for (const id of ["a", "b", "c"]) expect(links.some((link) => link.includes(`href="/recipes/${id}"`))).toBe(true);
    expect(shown(out)).toHaveLength(3);
  });

  it("the reel is the step photos in order, then the cover", () => {
    const out = sliderMarkup([item("a", [own("c"), at("s2", 2), at("s1", 1), at("s2b", 2)])], 1).value;
    const reel = reelOf(out);
    expect(reel.map((frame: { label: string }) => frame.label)).toEqual(["step 1", "step 2", "step 2", "done"]);
    expect(reel.map((frame: { src: string }) => frame.src)).toEqual(["s1", "s2", "s2b", "c"].map((id) => rendition(`${api}/${id}/content`, 320)));
    expect(reel.map((frame: { srcset: string }) => frame.srcset)).toEqual(
      ["s1", "s2", "s2b", "c"].map((id) => `${rendition(`${api}/${id}/content`, 320)} 320w, ${rendition(`${api}/${id}/content`, 640)} 640w`),
    );
  });

  it("the cover is the first own photo, and other own photos are not in the reel", () => {
    const out = sliderMarkup([item("a", [at("s1", 1), own("c1"), own("c2"), at("s2", 2)])], 1).value;
    expect(reelOf(out).map((frame: { src: string }) => frame.src)).toEqual(["s1", "s2", "c1"].map((id) => rendition(`${api}/${id}/content`, 320)));
    expect(out).not.toContain("/c2/");
    expect(cards(out)[0]).toContain(`src="${rendition(`${api}/c1/content`, 320)}"`);
  });

  it("with no own photo, the first photo is the cover and plays once", () => {
    const out = sliderMarkup([item("a", [at("s1", 1), at("s2", 2), at("s2", 2)])], 1).value;
    const reel = reelOf(out);
    expect(reel.map((frame: { label: string }) => frame.label)).toEqual(["step 2", "done"]);
    expect(reel.at(-1).src).toBe(rendition(`${api}/s1/content`, 320));
  });

  it("no step photo is in an img", () => {
    const out = sliderMarkup([item("a", [own("c"), at("s1", 1), at("s2", 2)]), item("b", [own("d")])], 2).value;
    const sources = (out.match(/<img [^>]*>/g) ?? []).map((tag) => attr(tag, "src"));
    expect(new Set(sources)).toEqual(new Set(["c", "d"].map((id) => rendition(`${api}/${id}/content`, 320))));
  });

  it("a card shows only public fields", () => {
    const out = sliderMarkup([item("a", [own("c"), at("s1", 1)])], 1).value;
    for (const hidden of ["MAIN-FIELD", "987654", "TECHNIQUE-FIELD", "EQUIPMENT-FIELD", "TAG-FIELD", "2026-01-02", "7654", "8765", "9876", "STEP1-FIELD"]) {
      expect(out).not.toContain(hidden);
    }
    expect(text(out)).toContain("Dish a");
    expect(text(out)).toContain("35 min");
    expect(text(out)).toContain("easy");
    expect(text(out)).toContain("ana");
  });

  it("a card without photos is a titled tile", () => {
    const out = sliderMarkup([item("a")], 1).value;
    expect(text(cards(out)[0]!)).toContain("Dish a");
    expect(text(cards(out)[0]!)).toContain("# no photo yet");
    expect(out).not.toContain("data-reel");
    expect(out).not.toContain("<img");
  });

  it("each card is an article with the link, >_ cook and open → as siblings, nothing nested", () => {
    const card = cards(sliderMarkup([item("a", [own("c")])], 1).value)[0]!;
    const inner = card.replace(/^<article[^>]*>|<\/article>$/g, "");
    const top = inner.replace(/<a [\s\S]*?<\/a>|<button[\s\S]*?<\/button>/g, "");
    expect(top).not.toMatch(/<a |<button/);
    const links = inner.match(/<a [\s\S]*?<\/a>/g)!;
    expect(links).toHaveLength(2);
    for (const link of links) expect(link.slice(2)).not.toMatch(/<a |<button/);
    expect(text(links[1]!)).toBe("open →");
    const button = inner.match(/<button[^>]*>[\s\S]*?<\/button>/)![0];
    expect(text(button)).toBe(">_ cook");
    expect(attr(button, "data-id")).toBe("a");
    expect(button).not.toContain("data-title");
  });

  it("few recipes stand still", () => {
    const out = sliderMarkup(items(5), 5).value;
    expect(out).toMatch(/<section [^>]*data-still/);
    expect(cards(out)).toHaveLength(5);
    expect(cards(out).map(opening).join("")).not.toContain("aria-hidden");
  });

  it("more recipes loop", () => {
    const out = sliderMarkup(items(8), 8).value;
    expect(out).not.toMatch(/<section [^>]*data-still/);
    const all = cards(out);
    expect(all).toHaveLength(24);
    all.forEach((card, i) => {
      const open = opening(card);
      expect(attr(open, "data-id")).toBe(`r${i % 8}`);
      if (i < 8) {
        expect(open).not.toContain("aria-hidden");
        expect(open).toContain("data-reel=");
        expect(card).not.toContain("tabindex");
        return;
      }
      expect(open).toContain('aria-hidden="true"');
      expect(open).not.toContain("data-reel");
      const focusable = card.match(/<(a|button) [^>]*>/g)!;
      for (const tag of focusable) expect(tag).toContain('tabindex="-1"');
    });
  });

  it("the slider holds at most 24 recipes", () => {
    expect(sliderCap).toBe(24);
    const out = sliderMarkup(items(30), 30).value;
    expect(shown(out).map((card) => attr(opening(card), "data-id"))).toEqual(items(24).map(({ id }) => id));
    expect(text(out)).toContain("30 recipes");
    expect(text(out)).not.toContain("24 recipes");
  });

  it("the section is the slider, with its heading, its link to all recipes and its pause", () => {
    const out = sliderMarkup(items(3), 3).value;
    expect(out).toMatch(/^<section [^>]*data-slider/);
    expect(text(out)).toContain("── cooking now on sudo.food · 3 recipes");
    expect(out).toMatch(/<a [^>]*href="\/recipes"[^>]*>all recipes →<\/a>/);
    expect(out).toMatch(/<button [^>]*aria-pressed="false"[^>]*>\[❚❚\]<\/button>/);
  });

  it("no recipe, no slider", () => {
    expect(sliderMarkup([], 0).value).toBe("");
  });

  it("covers have a size", () => {
    const tags = sliderMarkup(items(8), 8).value.match(/<img [^>]*>/g)!;
    expect(tags).toHaveLength(24);
    tags.forEach((tag, i) => {
      expect(tag).toContain('width="280" height="210"');
      expect(tag).toContain('decoding="async"');
      expect(tag.includes('loading="lazy"')).toBe(i >= 6);
    });
  });
});
