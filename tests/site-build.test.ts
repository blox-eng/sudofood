import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildSite, headers, llmsTxt } from "../scripts/build-site.ts";
import { MARK } from "../scripts/make-icons.ts";
import { readHosts } from "../src/config.ts";
import { agentPrompt, connectSteps, withClicks } from "../src/web/agent-prompt.ts";

const local = readHosts({ PUBLIC_ORIGIN: "http://localhost:8787" });
const split = readHosts({ PUBLIC_ORIGIN: "https://sudo.food", API_URL: "https://api.sudo.food", MCP_URL: "https://mcp.sudo.food" });

// A PNG's width and height, from its IHDR chunk.
function pngSize(file: string): [number, number] {
  const bytes = readFileSync(file);
  expect(bytes.subarray(1, 4).toString(), file).toBe("PNG");
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
}

const HEADLINE = "Give your agents root access to the kitchen.";
const LEDE = "You cook by feel. Your assistant writes it down, does the grams and swaps what you're out of. sudo.food keeps every version.";
const DESCRIPTION =
  "An open cookbook for cooking by feel. Your AI assistant writes the recipe down, does the grams and swaps what you're out of; sudo.food keeps every version. One MCP address. No app, no subscription, no ads.";

const decode = (text: string) =>
  text.replace(/&(#\d+|lt|gt|quot|amp|#39);/g, (_, code: string) =>
    code.startsWith("#") ? String.fromCharCode(Number(code.slice(1))) : { lt: "<", gt: ">", quot: '"', amp: "&" }[code]!,
  );

// Dependabot's pip updater rewrites a pip-compile output only when its input is *.in and the output is the
// matching *.txt with pip-compile's header; the build installs that output, hashes and all.
describe("the site's Python requirements", () => {
  it("are pip-compile's requirements.in and its hashed requirements.txt, which the build installs with --require-hashes", () => {
    expect(existsSync("site/requirements.in")).toBe(true);
    expect(existsSync("site/requirements.lock")).toBe(false);
    const output = readFileSync("site/requirements.txt", "utf8");
    expect(output).toMatch(/^#\s+pip-compile .*--output-file=requirements\.txt.* requirements\.in$/m);
    expect(output).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    expect(output).toContain("# via -r requirements.in");
    expect(output).not.toMatch(/requirements\.lock|-r requirements\.txt/);
    const build = readFileSync("scripts/build-site.ts", "utf8");
    expect(build).toMatch(/const requirements = join\(site, "requirements\.txt"\);/);
    expect(build).toMatch(/"install", "--quiet", "--require-hashes", "-r", requirements\]/);
    expect(build).not.toContain("requirements.lock");
  });
});

describe("the built site", () => {
  let dir: string;
  let out: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "sudofood-site-"));
    out = join(dir, "out");
    await buildSite({ hosts: local, docs: join(dir, "docs"), out, cache: join(dir, "cache") });
  }, 300_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("writes llms.txt beside the pages", () => {
    expect(readFileSync(join(out, "llms.txt"), "utf8")).toBe(llmsTxt(local));
  });

  it("has no cookbook, recipe or cook folder", () => {
    const folders = readdirSync(out, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => relative(out, join(entry.parentPath, entry.name)));
    expect(folders.filter((folder) => /(^|\/)(recipes|cooks|photos)(\/|$)/.test(folder))).toEqual([]);
  });

  it("serves the favicons, the touch icon and the link-preview card, each the size it claims", () => {
    const ico = readFileSync(join(out, "favicon.ico"));
    expect([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)]).toEqual([0, 1, 3]);
    expect([0, 1, 2].map((i) => ico[6 + 16 * i])).toEqual([16, 32, 48]);
    expect(pngSize(join(out, "favicon-32x32.png"))).toEqual([32, 32]);
    expect(pngSize(join(out, "apple-touch-icon.png"))).toEqual([180, 180]);
    expect(pngSize(join(out, "og.png"))).toEqual([1200, 630]);
    expect(readFileSync(join(out, "favicon.svg"), "utf8")).toContain(`d="${MARK}"`);
  });

  it("has a web app manifest whose every icon is a file of the size it names", () => {
    const manifest = JSON.parse(readFileSync(join(out, "site.webmanifest"), "utf8")) as {
      name: string;
      icons: { src: string; sizes: string; purpose?: string }[];
    };
    expect(manifest).toMatchObject({ name: "sudo.food", start_url: "/", theme_color: "#0f1110", background_color: "#0f1110" });
    expect(manifest.icons.map((icon) => icon.sizes)).toEqual(["192x192", "512x512", "512x512"]);
    expect(manifest.icons.filter((icon) => icon.purpose === "maskable")).toHaveLength(1);
    for (const icon of manifest.icons) expect(pngSize(join(out, icon.src)), icon.src).toEqual(icon.sizes.split("x").map(Number));
  });

  it.each([
    ["the landing page", "index.html"],
    ["the API docs", "docs/index.html"],
  ])("%s names the icons, the manifest and the link-preview card", (_, file) => {
    const page = readFileSync(join(out, file), "utf8");
    expect(page).toMatch(/<link rel="icon" href="(\.\.\/)*favicon\.svg">/);
    expect(page).toContain('<link rel="icon" href="/favicon.ico" sizes="48x48">');
    expect(page).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon.png">');
    expect(page).toContain('<link rel="manifest" href="/site.webmanifest">');
    expect(page).toContain('<meta name="theme-color" content="#0f1110">');
    expect(page).toContain(`<meta property="og:image" content="${local.site}/og.png">`);
    expect(page).toContain('<meta property="og:image:width" content="1200">');
    expect(page).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(page).not.toContain("assets/images/favicon.png");
  });

  it.each([
    ["the landing page", "index.html"],
    ["the API docs", "docs/index.html"],
  ])("%s shows the fork mark beside the name in the header", (_, file) => {
    const header = readFileSync(join(out, file), "utf8").match(/<header class="tui-bar"[\s\S]*?<\/header>/)![0];
    expect(header).toContain(`<path d="${MARK}"`);
    expect(header).toMatch(/<svg class="tui-mark" aria-hidden="true"[^>]*>[\s\S]*<\/svg>\s*<b>sudo\.food<\/b>/);
    expect(header.match(/<nav[^>]*>\s*<a href="([^"]+)"[^>]*>([^<]+)<\/a>/)!.slice(1)).toEqual(["/recipes", "[0] recipes"]);
  });

  it("puts the connector setup on /connect, and leaves the landing page its MCP address only", () => {
    const connect = decode(readFileSync(join(out, "connect", "index.html"), "utf8"));
    expect(connect).toContain(`<code data-copy-text>${local.mcp}</code>`);
    expect(connect).toContain(`data-prompt="${agentPrompt(local.mcp)}"`);
    for (const step of connectSteps) expect(connect).toContain(`<li>${step}</li>`);
    for (const name of withClicks) expect(connect).toContain(`>${name}</button>`);
    expect(connect).toContain('src="../assets/connect.js"');
    const landing = decode(readFileSync(join(out, "index.html"), "utf8"));
    expect(landing).toContain(`<div class="landing" data-mcp="${local.mcp}">`);
    for (const gone of ["data-copy", "data-prompt", 'role="tablist"', "assistants-track", connectSteps[0]!]) expect(landing).not.toContain(gone);
    expect(landing).toContain('src="assets/home.js"');
    expect(landing).not.toContain("assets/hero.js");
  });

  it.each([
    ["the landing page", "index.html"],
    ["the API docs", "docs/index.html"],
  ])("%s links /connect from the header", (_, file) => {
    const nav = readFileSync(join(out, file), "utf8").match(/<nav aria-label="Site">[\s\S]*?<\/nav>/)![0];
    expect(nav).toMatch(/<a href="\/connect\/"[^>]*>[^<]*connect<\/a>/);
  });

  // The headline's bold words are its largest paint: a bold face found only through the CSS cost mobile a round trip.
  it("preloads both faces the headline paints in", () => {
    const page = readFileSync(join(out, "index.html"), "utf8");
    for (const face of ["Regular", "Bold"]) {
      expect(page).toContain(`<link rel="preload" as="font" type="font/woff2" crossorigin href="/assets/fonts/JetBrainsMono-${face}.woff2">`);
    }
  });

  it("titles the landing page with the headline, and every other page with its own name first", () => {
    expect(readFileSync(join(out, "index.html"), "utf8")).toContain(`<title>sudo.food · ${HEADLINE}</title>`);
    expect(readFileSync(join(out, "docs", "filters", "index.html"), "utf8")).toMatch(/<title>[^<]+ · sudo\.food<\/title>/);
  });

  it("gives search and link previews the description and the headline, not the old card's line", () => {
    const page = decode(readFileSync(join(out, "index.html"), "utf8"));
    expect(page).toContain(`<meta name="description" content="${DESCRIPTION}">`);
    expect(page).toContain(`<meta property="og:description" content="${DESCRIPTION}">`);
    expect(page).toContain(`<meta property="og:title" content="sudo.food · ${HEADLINE}">`);
    const alt = page.match(/<meta property="og:image:alt" content="([^"]*)">/)![1];
    expect(alt).toContain(HEADLINE);
    expect(alt).toContain("You cook by feel.");
    expect(alt).not.toContain("Every recipe is a guess");
  });

  it("shows the spec's filter examples at /docs/filters, each a link to the API", () => {
    const page = decode(readFileSync(join(out, "docs", "filters", "index.html"), "utf8"));
    for (const [path, filter] of [
      ["/recipes", "total_minutes:[* TO 40] AND ingredients.tags:egg"],
      ["/recipes/porchetta/failure-modes", "symptom:chewy"],
      ["/cooks", "recipe_id:carbonara"],
    ]) {
      expect(page).toContain(filter);
      expect(page).toContain(`href="${local.api}${path}?filter=${encodeURIComponent(filter!)}"`);
    }
  });

  it("says at /docs/data that contributions are open data and that no personal data is a condition of use", () => {
    const page = decode(readFileSync(join(out, "docs", "data", "index.html"), "utf8"));
    expect(page).toContain("Contributions are open data");
    expect(page).toContain("Done public cooks and their observations are open data");
    expect(page).toContain("A draft is visible by link only until the owner publishes it");
    expect(page).toContain("A cook in progress is private");
    expect(page).not.toContain("published for everyone");
    expect(page).toContain("Open Database License (ODbL) v1.0");
    expect(page).toContain("Database Contents License (DbCL) v1.0");
    expect(page).toContain("Photos are CC BY-SA 4.0");
    expect(page).toContain("No personal data is a condition of use");
    expect(page).toContain("Open Food Facts codes © Open Food Facts contributors, ODbL");
    expect(page).toContain('href="https://opendatacommons.org/licenses/odbl/1-0/"');
    expect(page).toContain('href="/docs/data/"');
  });
});

describe("the built pages' own addresses", () => {
  const origin = "https://sudo.food";
  const paths = ["/", "/connect/", "/docs/", "/docs/filters/", "/docs/data/"];
  let dir: string;
  let out: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "sudofood-site-"));
    out = join(dir, "out");
    await buildSite({ hosts: split, docs: join(dir, "docs"), out, cache: join(dir, "cache") });
  }, 300_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const pageAt = (path: string) => decode(readFileSync(join(out, path, "index.html"), "utf8"));

  it("gives each page one canonical link, its own address", () => {
    for (const path of paths) {
      expect(pageAt(path).match(/<link rel="canonical"[^>]*>/g), path).toEqual([`<link rel="canonical" href="${origin}${path}">`]);
    }
  });

  it("gives each page a title and a description of its own", () => {
    const titles = paths.map((path) => /<title>([^<]*)<\/title>/.exec(pageAt(path))![1]);
    const descriptions = paths.map((path) => /<meta name="description" content="([^"]*)">/.exec(pageAt(path))![1]);
    expect(new Set(titles).size).toBe(paths.length);
    expect(new Set(descriptions).size).toBe(paths.length);
  });

  it("keeps the built pages' sitemap as sitemap-pages.xml, and leaves sitemap.xml to the Worker", () => {
    const pages = readFileSync(join(out, "sitemap-pages.xml"), "utf8");
    expect([...pages.matchAll(/<loc>([^<]*)<\/loc>/g)].map((match) => match[1]).sort()).toEqual(paths.map((path) => `${origin}${path}`).sort());
    expect(existsSync(join(out, "sitemap.xml"))).toBe(false);
    expect(existsSync(join(out, "sitemap.xml.gz"))).toBe(false);
  });
});

describe("llms.txt", () => {
  it("llmsTxt names the prompt, the REST base and the OpenAPI address", () => {
    const text = llmsTxt({ site: "https://s.test", api: "https://a.test", mcp: "https://m.test" });
    expect(text.startsWith("# sudo.food\n")).toBe(true);
    expect(text).toContain(agentPrompt("https://m.test"));
    expect(text).toContain("https://a.test");
    expect(text).toContain("https://a.test/openapi.json");
    expect(text).not.toContain("<");
  });

  it("sums sudo.food up with the intent line", () => {
    const text = llmsTxt({ site: "https://s.test", api: "https://a.test", mcp: "https://m.test" });
    expect(text).toContain(`\n> ${LEDE}\n`);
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

  it("the site CSP lets the page load its own manifest", () => {
    const dir = pageWith("<p>cook logs</p>");
    try {
      expect(headers(dir, local)).toContain("; manifest-src 'self'; ");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("let pages show images from the site and the API's photo route, and nowhere else", () => {
    const dir = pageWith("<p>cook logs</p>");
    try {
      expect(headers(dir, local)).toContain("; img-src 'self' data: http://api.localhost:8787; ");
      expect(headers(dir, split)).toContain("; img-src 'self' data: https://api.sudo.food; ");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("let pages connect to the site and the API host, and nowhere else", () => {
    const dir = pageWith("<p>cook logs</p>");
    try {
      expect(headers(dir, local)).toContain("; connect-src 'self' http://api.localhost:8787; ");
      expect(headers(dir, split)).toContain("; connect-src 'self' https://api.sudo.food; ");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
