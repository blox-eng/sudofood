// Builds the marketing site into dist/: writes site/docs/ (the landing page, /connect, the API docs from the
// OpenAPI spec, the filter guide and the data licence), bundles the browser scripts (the landing page, /connect,
// /recipes, a recipe page and the header menu), runs MkDocs Material in a venv of its own, then adds the static
// pages' headers.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { type DefaultTreeAdapterTypes, parse, parseFragment } from "parse5";
import { unstable_readConfig } from "wrangler";
import { type Hosts, isPlaceholder, readHosts } from "../src/config.ts";
import { agentPrompt, assistants, connectSteps, repoUrl, withClicks } from "../src/web/agent-prompt.ts";
import { html, type Markup } from "../src/web/layout.ts";
import { cycle, dishLabel, dishSvg } from "../site/dishes.ts";
import { mantras } from "../site/mantras.ts";

const root = resolve(dirname(new URL(import.meta.url).pathname), "..");
const site = join(root, "site");
const venv = join(root, ".venv");

// The venv is made once and refreshed when site/requirements.txt changes. It pins every package
// with its hashes (pip-compile --generate-hashes from site/requirements.in, Python 3.12), and pip
// refuses anything that does not match them.
function mkdocs(): string {
  const requirements = join(site, "requirements.txt");
  const pinned = readFileSync(requirements, "utf8");
  const stamp = join(venv, "sudofood-requirements.txt");
  // Read once, a missing stamp as stale: no gap between a check and its use (CodeQL js/file-system-race).
  let installed: string | undefined;
  try {
    installed = readFileSync(stamp, "utf8");
  } catch {
    installed = undefined;
  }
  if (installed !== pinned) {
    execFileSync("python3", ["-m", "venv", "--clear", venv], { stdio: "inherit" });
    execFileSync(join(venv, "bin", "pip"), ["install", "--quiet", "--require-hashes", "-r", requirements], { stdio: "inherit" });
    writeFileSync(stamp, pinned);
  }
  return join(venv, "bin", "mkdocs");
}

// Markdown plugins act on tags such as [OAD(...)] and on code fences anywhere in a page, so the
// generated HTML carries brackets, braces, backticks and tildes as character references: the
// browser shows the same text, and no plugin or template sees syntax. The title is plain YAML
// data; main.html escapes it into <title>. The description is each page's own for search results.
const inert = (body: Markup) => body.value.replace(/[[\]{}`~]/g, (char) => `&#${char.charCodeAt(0)};`);
const page = (title: string, description: string, body: Markup, tail = "") =>
  `---\ntitle: ${JSON.stringify(title)}\ndescription: ${JSON.stringify(description)}\n---\n\n${inert(body)}\n${tail}`;

const HEADLINE = "Give your agents root access to the kitchen.";

// The landing page is site/overrides/home.html. Its MCP address is the token audience (readHosts), and
// its hero line without script is the first approved line, and its dish the first one's slabs. Its
// headline titles the page.
const home = (hosts: Hosts) =>
  `---\ntemplate: home.html\nheadline: ${JSON.stringify(HEADLINE)}\nmcp_url: ${JSON.stringify(hosts.mcp)}\nmantra: ${JSON.stringify(mantras[0])}\ndish: ${JSON.stringify({ name: cycle[0], label: dishLabel(cycle[0]), svg: dishSvg(cycle[0]) })}\n---\n`;

// The connector setup is site/overrides/connect.html, at /connect: the same address, and the prompt,
// the steps and the assistants from src/web/agent-prompt.ts.
const connect = (hosts: Hosts) =>
  `---\ntemplate: connect.html\ntitle: "Connect"\ndescription: "Connect your AI assistant to sudo.food over MCP: the address, a prompt to paste, and the exact clicks per assistant."\nmcp_url: ${JSON.stringify(hosts.mcp)}\nprompt: ${JSON.stringify(agentPrompt(hosts.mcp))}\nsteps: ${JSON.stringify(connectSteps)}\nassistants: ${JSON.stringify(assistants)}\ntabbed: ${JSON.stringify(withClicks)}\n---\n`;

// What an agent reads at /llms.txt: the prompt that connects it, and where to read without an account.
export const llmsTxt = (hosts: Hosts): string => `# sudo.food

> You cook by feel. Your assistant writes it down, does the grams and swaps what you're out of. sudo.food keeps every version.

## Connect

${agentPrompt(hosts.mcp)}

## Read without an account

- REST API: ${hosts.api}
- OpenAPI: ${hosts.api}/openapi.json
`;

// The spec's filter examples, each a link that runs it on the API.
const filterExamples = [
  ["/recipes", "total_minutes:[* TO 40] AND ingredients.tags:egg", "recipes of 40 minutes or less that use eggs"],
  ["/recipes/porchetta/failure-modes", "symptom:chewy", "what makes the porchetta chewy, and the fix"],
  ["/cooks", "recipe_id:carbonara", "everyone's public carbonara cooks"],
] as const;

const filterSyntax = [
  ["egg", "a word, anywhere in the list's text"],
  ['"cast iron"', "a phrase"],
  ["level:easy", "a field's value; text matches without regard to case"],
  ["title:carbo*", "* stands for any characters, ? for one"],
  ["total_minutes:[* TO 40]", "a range, both ends included; * leaves an end open"],
  ["total_minutes:>=10", "a comparison: >, >=, < or <="],
  ["main:null", "a field with no value"],
  ["egg parmesan", "both words: a space means AND"],
  ["level:easy AND NOT main:pork", "AND, OR and NOT, in capitals"],
  ["(egg OR cheese) AND level:easy", "parentheses group"],
] as const;

function filtersDoc(hosts: Hosts): string {
  return page(
    "Filters",
    "Find recipes, cooks and more with Lucene filters: the syntax, worked examples, and what a filter that fails answers.",
    html`<section class="panel" aria-labelledby="filters-title"><h1 class="panel-title" id="filters-title">[2] filters</h1>
<p>Every list of the API takes a Lucene filter in <code>filter</code>, a <code>sort</code> (fields, comma-separated; a leading - sorts descending), a <code>limit</code> and <code>next</code>, the address of the page after. It answers <code>{"items": [...], "next": "..."}</code>; <code>next</code> is empty on the last page.</p>
<ul class="examples">${filterExamples.map(
      ([path, filter, what]) =>
        html`<li><a href="${hosts.api}${path}?filter=${encodeURIComponent(filter)}"><code>${filter}</code></a> on <code>${path}</code>: ${what}</li>`,
    )}</ul>
</section>
<section class="panel" aria-labelledby="syntax-title"><h2 class="panel-title" id="syntax-title">syntax</h2>
<table><thead><tr><th>filter</th><th>finds</th></tr></thead><tbody>${filterSyntax.map(([filter, what]) => html`<tr><td><code>${filter}</code></td><td>${what}</td></tr>`)}</tbody></table>
<p>Each list says the fields it filters on in its <code>filter</code> parameter, in the API docs. A filter is at most 1,000 characters and 8 levels deep.</p>
</section>
<section class="panel" aria-labelledby="errors-title"><h2 class="panel-title" id="errors-title">when a filter fails</h2>
<p>A filter that is not valid answers 400 with a problem that names the place, counted from 0: <code>The filter \`total_minutes:[* TO\` is not valid Lucene: missing \`]\` at position 19.</code> A field the list does not filter on answers 400 with the fields it does. A filter that runs over 2 seconds stops and answers 422. Drafts and hidden cooks never match a stranger's filter: the list is only shorter.</p>
</section>`,
  );
}

function dataDoc(): string {
  return page(
    "Data licence",
    "Using sudo.food is free. Recipes, cooks and photos are open data under ODbL, DbCL and CC BY-SA 4.0, and no personal data is a condition of use.",
    html`<section class="panel" aria-labelledby="data-title"><h1 class="panel-title" id="data-title">data licence</h1>
<p>Using sudo.food is free. Anyone reads every published recipe, technique, piece of equipment and public cook through the API, with no account.</p>
<p>Contributions are open data. Done public cooks and their observations are open data, as are the prices seen that people add, under the same licences as the rest of the data. A draft is visible by link only until the owner publishes it. A cook in progress is private.</p>
<p>The database is under the <a href="https://opendatacommons.org/licenses/odbl/1-0/">Open Database License (ODbL) v1.0</a>, and its individual contents under the <a href="https://opendatacommons.org/licenses/dbcl/1-0/">Database Contents License (DbCL) v1.0</a>, as Open Food Facts and OpenStreetMap do. Photos are CC BY-SA 4.0 (<a href="https://creativecommons.org/licenses/by-sa/4.0/">Attribution-ShareAlike 4.0</a>). Credit "sudo.food contributors" and link <a href="/docs/data/">this page</a>.</p>
<p>Ingredients, pantries, cooks and recipes can carry Open Food Facts codes: a category such as en:eggs, or a barcode. sudo.food keeps the codes only, never a product's data. They come from <a href="https://world.openfoodfacts.org/">Open Food Facts</a> under the same ODbL; every answer that shows one credits it: "Open Food Facts codes © Open Food Facts contributors, ODbL".</p>
</section>
<section class="panel" aria-labelledby="personal-title"><h2 class="panel-title" id="personal-title">personal data</h2>
<p>No personal data is a condition of use. Reading on the website and the REST API needs no account; the MCP needs one. An account needs an email address, which stays private. Your handle is public, your kitchen is yours alone, and a location sent for a shopping list is used for that request and never stored. For 90 days sudo.food keeps a record of each MCP tool call: the account, the tool, the time, the outcome, the duration and the name the client gives itself. It never keeps a call&#39;s arguments, an email or a token.</p>
<p>The numbers under Quick start are totals: accounts, recipes with a published version, cooks by status, saved kitchens, and cooks started per hour over the last hour, day and week. They name nobody.</p>
</section>`,
  );
}

function apiDocs(instructions: string, specPath: string, hosts: Hosts): string {
  return page(
    "API docs",
    "Connect an assistant to sudo.food over MCP, or read recipes with no account through the REST API. Every tool and endpoint, with its fields.",
    html`<section class="panel" aria-labelledby="docs-title"><h1 class="panel-title" id="docs-title">[1] api docs</h1><p>Assistants connect over MCP at <code>${hosts.mcp}</code>; every MCP tool needs a free sudo.food sign-in. Reading without an account, and everything else, is the REST API under <code>${hosts.api}</code>, described by <a href="${hosts.api}/openapi.json">${hosts.api}/openapi.json</a>. Each MCP tool is one operation below, with the same words. Every list takes a Lucene filter: see <a href="/docs/filters/">filters</a>.</p></section>
<section class="panel instructions" aria-labelledby="instructions-title"><h2 class="panel-title" id="instructions-title">mcp instructions</h2><p>${instructions}</p></section>`,
    `\n[OAD(${specPath})]\n`,
  );
}

// The OpenAPI document and the MCP instructions, read from the Worker's own code. esbuild bundles
// them for Node, since the Worker's TypeScript uses syntax that Node's type stripping refuses.
async function fromWorker(): Promise<{ spec: object; instructions: string }> {
  const out = join(tmpdir(), `sudofood-docs-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: [
        'import { api, openApiInfo } from "./src/api/app.ts";',
        'import { instructions } from "./src/mcp/server.ts";',
        'export const spec = api.getOpenAPI31Document({ openapi: "3.1.0", info: openApiInfo });',
        "export { instructions };",
      ].join("\n"),
      resolveDir: root,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: out,
    external: ["cloudflare:workers"],
    logLevel: "warning",
  });
  try {
    return await import(pathToFileURL(out).href);
  } finally {
    rmSync(out, { force: true });
  }
}

// Every file a browser would render as a page or a document: HTML and SVG.
function documents(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.(html?|svg)$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name));
}

// The theme's own inline scripts, by the sha256 of their exact text: the storage scope at each page
// depth (the site root, one and two folders down) and the script that opens an anchor's target. A
// theme update that changes one fails the build here, so a new hash is looked at before it runs.
const themeScripts = new Set([
  "'sha256-apoQPHefCNWjxbCm+HzVDOAW4CSVWhY7VylQjgOFyfk='",
  "'sha256-/K9p2JtEqCycL2fSbEonMakkteWpAHv57x2wndLqMNo='",
  "'sha256-/nhm8p50KJxvwWLggwJ1OF8Xgq5W/b3iKECITLASfOg='",
  "'sha256-/8wPdzX9q0NNJXyA5lzsLojXFpkeaXVxhbfkUOQaWy8='",
]);

const urlAttributes = new Set(["href", "src", "action", "formaction", "xlink:href", "data", "poster", "background", "srcset"]);
const forbiddenElements = new Set(["iframe", "frame", "frameset", "object", "embed", "base"]);

type Node = DefaultTreeAdapterTypes.Node;
const isElement = (node: Node): node is DefaultTreeAdapterTypes.Element => "tagName" in node;

// Static pages get their headers from dist/_headers. Each page is parsed as a browser would (parse5),
// so attribute values are entity-decoded and escaped text is never mistaken for markup. A build
// fails on any script but the theme's known inline ones and files under assets/, any event handler
// attribute, any javascript: or data: URL, and any frame, object, embed, base or meta http-equiv.
export function headers(dist: string, hosts: Hosts): string {
  const assets = join(dist, "assets") + sep;
  const hashes = new Set<string>();
  for (const file of documents(dist)) {
    const text = readFileSync(file, "utf8");
    const refuse = (what: string, element: DefaultTreeAdapterTypes.Element) => {
      throw new Error(`${file}: ${what} in <${element.tagName}>`);
    };
    const visit = (node: Node) => {
      if (isElement(node)) {
        const attributes = new Map(node.attrs.map(({ name, value }) => [name.toLowerCase(), value]));
        if (forbiddenElements.has(node.tagName)) refuse(node.tagName, node);
        if (node.tagName === "meta" && attributes.has("http-equiv")) refuse("meta http-equiv", node);
        for (const [name, value] of attributes) {
          if (name.startsWith("on")) refuse(`event handler attribute ${name}`, node);
          if (!urlAttributes.has(name)) continue;
          // Browsers drop spaces and control characters around and inside a URL's scheme.
          const url = value.replace(/[\u0000-\u0020]/g, "").toLowerCase();
          if (url.startsWith("javascript:")) refuse("javascript: URL", node);
          if (url.startsWith("data:")) refuse("data: URL", node);
        }
        if (node.tagName === "script") {
          const src = attributes.get("src");
          if (src !== undefined) {
            const path = src.split(/[?#]/)[0]!;
            const local = !/^[a-z][a-z0-9+.-]*:|^\/\//i.test(src) && (path.startsWith("/") ? join(dist, path) : resolve(dirname(file), path));
            if (!local || !local.startsWith(assets)) refuse(`script source ${src}`, node);
          } else if (attributes.get("type") !== "application/json") {
            const body = node.childNodes.map((child) => ("value" in child ? child.value : "")).join("");
            const hash = `'sha256-${createHash("sha256").update(body).digest("base64")}'`;
            if (!themeScripts.has(hash)) refuse(`unknown inline script ${hash}: ${body.slice(0, 80)}`, node);
            hashes.add(hash);
          }
        }
        if ("content" in node) visit(node.content);
      }
      if ("childNodes" in node) for (const child of node.childNodes) visit(child);
    };
    visit(file.endsWith(".svg") ? parseFragment(text) : parse(text));
  }
  const apiOrigin = new URL(hosts.api).origin;
  const csp = [
    "default-src 'none'",
    `script-src 'self' ${[...hashes].sort().join(" ")}`,
    "style-src 'self'",
    `img-src 'self' data: ${apiOrigin}`,
    "font-src 'self'",
    "manifest-src 'self'",
    `connect-src 'self' ${apiOrigin}`,
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
  return `/*\n  Content-Security-Policy: ${csp}\n  Referrer-Policy: same-origin\n  X-Content-Type-Options: nosniff\n`;
}

const photosRegion = "SUPABASE_S3_REGION";

// The Worker's vars as wrangler reads them for one environment (CLOUDFLARE_ENV; none is the local
// Worker). The copy box, the API docs and the CSP name their hosts, so a build stops while a
// go-live placeholder is left, and the deploy after it never runs. The photos' region alone may wait:
// photos stay off until it is set.
export function siteVars(config: string, env: string | undefined): Record<string, string> {
  const vars = unstable_readConfig({ config, env }).vars as Record<string, string>;
  const where = env ? `env.${env}` : "vars";
  const left = Object.keys(vars).filter((name) => isPlaceholder(vars[name]!));
  if (left.includes(photosRegion)) {
    console.warn(`${where} still holds the go-live placeholder of ${photosRegion}: photos stay off until it is set (docs/runbooks/go-live.md, Switch photos on).`);
  }
  const blocking = left.filter((name) => name !== photosRegion);
  if (blocking.length > 0) throw new Error(`${where} still holds go-live placeholders: ${blocking.join(", ")}.`);
  return vars;
}

// Where a build writes its files: the real ones by default, temporary ones in tests.
export type SiteBuild = { hosts: Hosts; docs: string; out: string; cache: string };

export async function buildSite({ hosts, docs, out, cache }: SiteBuild): Promise<void> {
  const bin = mkdocs();

  rmSync(docs, { recursive: true, force: true });
  mkdirSync(join(docs, "docs"), { recursive: true });
  writeFileSync(join(docs, "index.md"), home(hosts));
  writeFileSync(join(docs, "connect.md"), connect(hosts));
  writeFileSync(join(docs, "docs", "filters.md"), filtersDoc(hosts));
  writeFileSync(join(docs, "docs", "data.md"), dataDoc());

  const { spec, instructions } = await fromWorker();
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "openapi.json"), JSON.stringify(spec, null, 2));
  writeFileSync(join(docs, "docs", "index.md"), apiDocs(instructions, join(cache, "openapi.json"), hosts));

  await build({
    entryPoints: { home: join(site, "home.ts"), connect: join(site, "connect.ts"), recipes: join(site, "recipes.ts"), recipe: join(site, "recipe.ts"), menu: join(site, "menu.ts") },
    bundle: true,
    format: "iife",
    target: "es2022",
    minify: true,
    outdir: join(docs, "assets"),
    logLevel: "warning",
  });

  execFileSync(bin, ["build", "--quiet"], {
    cwd: site,
    stdio: "inherit",
    env: { ...process.env, NO_MKDOCS_2_WARNING: "1", SITE_DOCS: docs, SITE_OUT: out, SITE_ORIGIN: hosts.site, SITE_REPO: repoUrl },
  });

  // The Worker answers unknown paths with its own 404 page, and /sitemap.xml with the pages below and every published recipe.
  for (const file of ["404.html", "sitemap.xml.gz"]) rmSync(join(out, file), { force: true });
  renameSync(join(out, "sitemap.xml"), join(out, "sitemap-pages.xml"));
  writeFileSync(join(out, "llms.txt"), llmsTxt(hosts));
  writeFileSync(join(out, "_headers"), headers(out, hosts));
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const hosts = readHosts(siteVars(join(root, "wrangler.jsonc"), process.env.CLOUDFLARE_ENV));
  await buildSite({ hosts, docs: join(site, "docs"), out: join(root, "dist"), cache: join(site, ".cache") });
  console.log("site built in dist/");
}
