import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildSite, headers } from "../scripts/build-site.ts";
import { readHosts } from "../src/config.ts";
import type { Recipe } from "../src/domain/recipe.ts";
import { recipes } from "../src/generated/recipes.ts";

// A recipe that skipped the schema: every text field carries markup, template syntax or a plugin tag.
const script = "</title><script>alert(document.domain)</script><title>";
const attribute = '"><img src=x onerror=alert(1)>';
const jinja = "{{ config.site_name }}{% if true %}jinja ran{% endif %}";
const plugin = "[OAD(./.cache/openapi.json)]";
const carbonara = recipes.find((recipe) => recipe.id === "carbonara")!;
const hostile = {
  ...carbonara,
  id: "hostile",
  title: `Carbonara${script}${jinja}`,
  ingredients: carbonara.ingredients.map((ingredient, i) => ({
    ...ingredient,
    name: i === 0 ? `${attribute}${jinja}` : ingredient.name,
    part: i === 0 ? `${script}` : ingredient.part,
    swaps: ingredient.swaps.map((swap) => ({ ...swap, name: attribute, note: script })),
  })),
  equipment: carbonara.equipment.map((item) => ({ ...item, name: attribute })),
  // A fence opened in one step's text and closed in a later one, with backticks and with tildes.
  steps: carbonara.steps.map((step, i) =>
    i === 0
      ? { ...step, label: `${script}${jinja}`, text: `${plugin} ${attribute}\n\`\`\`\n`, done_when: jinja, part: script }
      : i === 1
        ? { ...step, text: `${step.text}\n~~~\n` }
        : i === 3
          ? { ...step, text: `\n\`\`\`\n${step.text}\n~~~\n` }
          : step,
  ),
  failure_modes: carbonara.failure_modes.map((mode) => ({ ...mode, cause: script, fix: plugin, symptoms: [attribute] })),
} as Recipe;

const local = readHosts({ PUBLIC_ORIGIN: "http://localhost:8787" });
const split = readHosts({ PUBLIC_ORIGIN: "https://sudo.food", API_URL: "https://api.sudo.food", MCP_URL: "https://mcp.sudo.food" });

const decode = (text: string) =>
  text.replace(/&(#\d+|lt|gt|quot|amp|#39);/g, (_, code: string) =>
    code.startsWith("#") ? String.fromCharCode(Number(code.slice(1))) : { lt: "<", gt: ">", quot: '"', amp: "&" }[code]!,
  );
// The markup the browser parses: tags with their attributes, never escaped text.
const tags = (page: string) => page.match(/<[a-zA-Z][^>]*>/g) ?? [];

describe("a hostile recipe", () => {
  let dir: string;
  let page: string;
  let cookbook: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "sudofood-site-"));
    await buildSite({ recipes: [hostile], hosts: local, docs: join(dir, "docs"), out: join(dir, "out"), cache: join(dir, "cache") });
    page = readFileSync(join(dir, "out", "recipes", "hostile", "index.html"), "utf8");
    cookbook = readFileSync(join(dir, "out", "recipes", "index.html"), "utf8");
  }, 300_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("adds no tag, attribute or script to the pages", () => {
    for (const html of [page, cookbook]) {
      expect(html).not.toContain("<script>alert");
      expect(tags(html).filter((tag) => /^<img src=x|\son[a-z]+=/i.test(tag))).toEqual([]);
      expect(html.match(/<title>/g)).toHaveLength(1);
    }
  });

  it("shows the title as text in <title> and the heading", () => {
    const title = /<title>([\s\S]*?)<\/title>/.exec(page)![1]!;
    expect(decode(title)).toContain(`Carbonara${script}${jinja}`);
    expect(decode(/<h1>([\s\S]*?)<\/h1>/.exec(page)![1]!)).toBe(`Carbonara${script}${jinja}`);
  });

  it("renders every step heading when step texts open and close code fences", () => {
    expect(page.match(/<h4>/g)).toHaveLength(carbonara.steps.length);
    expect(page).not.toMatch(/<pre|<code/);
  });

  it("runs no template syntax and no plugin tag from recipe text", () => {
    expect(decode(page).replaceAll(jinja, "")).not.toContain("jinja ran");
    expect(page).not.toContain("Endpoints");
    expect(decode(page)).toContain(plugin);
    expect(decode(page)).toContain(jinja);
  });
});

describe("the static pages' headers", () => {
  const pageWith = (html: string, file = "index.html") => {
    const dir = mkdtempSync(join(tmpdir(), "sudofood-headers-"));
    mkdirSync(join(dir, "a"));
    writeFileSync(join(dir, "a", file), file.endsWith(".svg") ? html : `<!doctype html><html><body>${html}</body></html>`);
    return dir;
  };

  it.each([
    ["an unknown inline script", "<script>alert(1)</script>", "index.html", /inline script/],
    ["a script from another origin", '<script src="https://cdn.example.test/x.js"></script>', "index.html", /script source/],
    ["a script outside assets/", '<script src="../photos/x.js"></script>', "index.html", /script source/],
    ["an event handler attribute", '<a href="/" onclick="alert(1)">x</a>', "index.html", /event handler/],
    ["an event handler after a slash", "<svg/onload=alert(1)>", "index.html", /event handler/],
    ["a javascript: URL", '<a href=" javascript:alert(1)">x</a>', "index.html", /javascript: URL/],
    ["an entity-encoded javascript: URL", '<a href="&#106;ava&#x73;cript&colon;alert(1)">x</a>', "index.html", /javascript: URL/],
    ["a data: URL", '<img src="data:image/svg+xml,&lt;svg onload=alert(1)&gt;" alt="">', "index.html", /data: URL/],
    ["a form posting to a script", '<form action="javascript:alert(1)"></form>', "index.html", /javascript: URL/],
    ["an iframe", '<iframe src="/"></iframe>', "index.html", /iframe/],
    ["an object", '<object data="/x"></object>', "index.html", /object/],
    ["an embed", '<embed src="/x">', "index.html", /embed/],
    ["a base", '<base href="https://example.test/">', "index.html", /base/],
    ["a meta refresh", '<meta http-equiv="refresh" content="0;url=/x">', "index.html", /http-equiv/],
    ["an .htm page", "<script>alert(1)</script>", "page.htm", /inline script/],
    ["an .svg file", '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>', "x.svg", /event handler/],
  ])("refuse %s", (_, html, file, message) => {
    const dir = pageWith(html, file);
    try {
      expect(() => headers(dir, local)).toThrow(message);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allow scripts under assets/, JSON data, and escaped text that only looks like markup", () => {
    const dir = pageWith(
      '<script src="/assets/site.js"></script><script src="../assets/javascripts/bundle.js"></script>' +
        '<script id="__config" type="application/json">{}</script>' +
        '<p title="x onclick=alert(1)" data-note="javascript:alert(1)">&lt;svg/onload=alert(1)&gt; javascript:alert(1)</p>' +
        '<img src="/photos/recipes/a/cover.jpg" alt="">',
    );
    try {
      expect(headers(dir, local)).toContain("script-src 'self'");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("let pages connect to the site, and to the API when it has a host of its own, and nowhere else", () => {
    const dir = pageWith("<p>cook logs</p>");
    try {
      expect(headers(dir, local)).toContain("; connect-src 'self'; ");
      expect(headers(dir, split)).toContain("; connect-src 'self' https://api.sudo.food; ");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
