import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildSite, headers } from "../scripts/build-site.ts";
import { readHosts } from "../src/config.ts";

const local = readHosts({ PUBLIC_ORIGIN: "http://localhost:8787" });
const split = readHosts({ PUBLIC_ORIGIN: "https://sudo.food", API_URL: "https://api.sudo.food", MCP_URL: "https://mcp.sudo.food" });

const decode = (text: string) =>
  text.replace(/&(#\d+|lt|gt|quot|amp|#39);/g, (_, code: string) =>
    code.startsWith("#") ? String.fromCharCode(Number(code.slice(1))) : { lt: "<", gt: ">", quot: '"', amp: "&" }[code]!,
  );

describe("the built site", () => {
  let dir: string;
  let out: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "sudofood-site-"));
    out = join(dir, "out");
    await buildSite({ hosts: local, docs: join(dir, "docs"), out, cache: join(dir, "cache") });
  }, 300_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("has no cookbook, recipe or cook folder", () => {
    const folders = readdirSync(out, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => relative(out, join(entry.parentPath, entry.name)));
    expect(folders.filter((folder) => /(^|\/)(recipes|cooks|photos)(\/|$)/.test(folder))).toEqual([]);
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
    expect(page).toContain('href="/docs/data/"');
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
