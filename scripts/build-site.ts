// Builds the site into dist/: writes site/docs/ from the catalog and the OpenAPI spec, bundles the
// site script (scale.ts included, so the browser and the API scale alike), runs MkDocs Material in a
// venv of its own, then adds the recipe photos and the static pages' headers.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { type DefaultTreeAdapterTypes, parse, parseFragment } from "parse5";
import { unstable_readConfig } from "wrangler";
import { type Hosts, readHosts } from "../src/config.ts";
import type { Recipe } from "../src/domain/recipe.ts";
import { scale } from "../src/domain/scale.ts";
import { html, Markup } from "../src/web/layout.ts";

const root = resolve(dirname(new URL(import.meta.url).pathname), "..");
const site = join(root, "site");
const venv = join(root, ".venv");

// The venv is made once and refreshed when site/requirements.lock changes. The lock pins every
// package with its hashes (pip-compile --generate-hashes from site/requirements.txt, Python 3.12),
// and pip refuses anything that does not match them.
function mkdocs(): string {
  const lock = readFileSync(join(site, "requirements.lock"), "utf8");
  const stamp = join(venv, "sudofood-requirements.lock");
  if (!existsSync(stamp) || readFileSync(stamp, "utf8") !== lock) {
    execFileSync("python3", ["-m", "venv", "--clear", venv], { stdio: "inherit" });
    execFileSync(join(venv, "bin", "pip"), ["install", "--quiet", "--require-hashes", "-r", join(site, "requirements.lock")], { stdio: "inherit" });
    writeFileSync(stamp, lock);
  }
  return join(venv, "bin", "mkdocs");
}

// Equipment icons are Material Design icons shipped with mkdocs-material, inlined as SVG.
const iconNames: Record<string, string> = {
  bowl: "bowl",
  box: "package-variant",
  colander: "filter",
  fork: "silverware-fork",
  grater: "cheese",
  grill: "grill",
  knife: "knife",
  mallet: "hammer",
  masher: "pot-mix",
  oven: "toaster-oven",
  pan: "pan",
  paper: "paper-roll",
  pot: "pot",
  rack: "grid",
  saucepan: "pot-steam",
  sieve: "filter",
  slicer: "saw-blade",
  snowflake: "snowflake",
  spoon: "silverware-spoon",
  thermometer: "thermometer",
  towel: "hand-wash",
  twine: "link-variant",
};

function iconReader(): (name: string) => Markup {
  const material = execFileSync(join(venv, "bin", "python"), ["-c", "import material, os; print(os.path.dirname(material.__file__))"], {
    encoding: "utf8",
  }).trim();
  return (name) => {
    const file = iconNames[name];
    if (!file) throw new Error(`Equipment icon '${name}' has no Material icon. Add it to iconNames in scripts/build-site.ts.`);
    const svg = readFileSync(join(material, "templates", ".icons", "material", `${file}.svg`), "utf8").trim();
    return new Markup(svg.replace("<svg ", '<svg aria-hidden="true" focusable="false" '));
  };
}

function duration(minutes: number): string {
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  const day = hours === 0 && rest === 0 ? "" : hours === 0 ? `${rest}m` : `${hours}h${rest === 0 ? "" : String(rest).padStart(2, "0")}`;
  return [days > 0 ? `${days}d` : "", day].filter(Boolean).join(" ");
}

const photo = (path: string) => `/photos/recipes/${path.replace(/^recipes\/photos\//, "")}`;
const placeholder = (label?: string) =>
  label
    ? html`<div class="placeholder" role="img" aria-label="${label}"><span aria-hidden="true">no photo yet</span></div>`
    : html`<div class="placeholder" aria-hidden="true"><span>no photo yet</span></div>`;
const unverified = (flagged: boolean) =>
  flagged ? html`<span class="unverified" title="not yet verified"><span aria-hidden="true">?</span><span class="sr-only">not yet verified</span></span>` : "";
const grams = (value: number | null) => `${value} g`;
const meterWidth = 16;

// Markdown plugins act on tags such as [OAD(...)] and on code fences anywhere in a page, so the
// generated HTML carries brackets, braces, backticks and tildes as character references: the
// browser shows the same text, and no plugin or template sees syntax. The title is plain YAML
// data; main.html escapes it into <title>.
const inert = (body: Markup) => body.value.replace(/[[\]{}`~]/g, (char) => `&#${char.charCodeAt(0)};`);
const page = (title: string, body: Markup, tail = "") => `---\ntitle: ${JSON.stringify(title)}\n---\n\n${inert(body)}\n${tail}`;

function recipePage(recipe: Recipe, icon: (name: string) => Markup, api: string): string {
  const scaled = scale(recipe, recipe.base_servings).ingredients;
  const main = recipe.ingredients.find((ingredient) => ingredient.id === recipe.main)!;
  const names = new Map(recipe.ingredients.map((ingredient) => [ingredient.id, ingredient.name]));
  const flagged = (field: Recipe["verify_fields"][number]) => recipe.verify_fields.includes(field);
  const parts = [...new Set(recipe.ingredients.map((ingredient) => ingredient.part))];

  const rows = parts.map((part) => {
    const items = recipe.ingredients.flatMap((ingredient, i) => {
      if (ingredient.part !== part) return [];
      const weight = scaled[i]!;
      const filled = Math.max(1, Math.min(meterWidth, Math.round(Math.sqrt((ingredient.grams ?? 0) / (main.grams ?? 1)) * meterWidth)));
      return [
        html`<li class="row" data-ingredient="${ingredient.id}"><span class="name">${ingredient.name}</span><span class="meter" aria-hidden="true">[<span class="bar">${"|".repeat(filled)}</span>${" ".repeat(meterWidth - filled)}]</span><span class="figure"><span class="grams">${grams(weight.grams)}</span>${unverified(ingredient.verify)}</span><span class="pct">${weight.pct}%</span></li>`,
        ingredient.swaps.map(
          (swap, j) =>
            html`<li class="swap" data-swap="${ingredient.id}/${swap.id}"><span class="name">or ${swap.name}</span><span class="figure"><span class="grams">${grams(weight.swaps[j]!.grams)}</span>${unverified(swap.verify)}</span>${swap.note ? html`<span class="note">${swap.note}</span>` : ""}</li>`,
        ),
      ];
    });
    return html`${parts.length > 1 ? html`<h3 class="part">${part}</h3>` : ""}<ul class="rows">${items}</ul>`;
  });

  const steps = (["preparation", "integration"] as const).map((group) => {
    const items = recipe.steps.flatMap((step, i) => {
      if (step.group !== group) return [];
      const n = i + 1;
      const facts = [
        step.heat_c === undefined ? "" : `heat ${step.heat_c}°C`,
        step.minutes === undefined ? "" : `time ${duration(step.minutes)}`,
        step.wait_hours === undefined ? "" : `wait ${step.wait_hours.min}–${step.wait_hours.max}h`,
      ].filter(Boolean);
      const uses = step.uses.map(
        (id, k) => html`${k > 0 ? ", " : ""}${names.get(id)} <span class="grams" data-use="${id}">${grams(scaled[recipe.ingredients.findIndex((x) => x.id === id)]!.grams)}</span>`,
      );
      return [
        html`<li class="step" id="step-${n}" tabindex="-1"><div class="visual">${step.photo ? html`<img src="${photo(step.photo)}" alt="Step ${n}: ${step.label}" loading="lazy">` : placeholder(`No photo of step ${n} yet`)}</div><div class="text"><h4><span class="num">${n}/${recipe.steps.length}</span> ${step.label}${unverified(step.verify)}</h4><p>${step.text}</p>${facts.length ? html`<p class="facts">${facts.join(" · ")}</p>` : ""}${step.done_when ? html`<p class="done">done when: ${step.done_when}</p>` : ""}${step.checkpoint ? html`<p class="check">check: ${step.checkpoint.question}</p>` : ""}${uses.length ? html`<p class="uses">uses: ${uses}</p>` : ""}</div></li>`,
      ];
    });
    return items.length ? html`<h3 class="group">${group}</h3><ol class="step-list">${items}</ol>` : "";
  });

  const modes = recipe.failure_modes.map(
    (mode) =>
      html`<li class="mode"><p class="symptoms">${mode.symptoms.join(", ")}${unverified(mode.verify)}</p><p>cause: ${mode.cause}</p><p>fix: ${mode.fix}</p><p><a href="#step-${mode.step}">see step ${mode.step}</a></p></li>`,
  );

  // What the site script needs to scale in the browser, as base64 so it holds no markup or brackets.
  const forScale = {
    base_servings: recipe.base_servings,
    main: recipe.main,
    ingredients: recipe.ingredients.map(({ id, grams, swaps }) => ({ id, grams, swaps: swaps.map(({ id, grams }) => ({ id, grams })) })),
  };

  const body = html`<div class="recipe" data-weights="${Buffer.from(JSON.stringify(forScale)).toString("base64")}">
<h1>${recipe.title}</h1>
<p class="meta"><span>serves ${recipe.base_servings}${unverified(flagged("base_servings"))}</span> · <span>${recipe.level}${unverified(flagged("level"))}</span> · <span class="time">${duration(recipe.total_minutes)} total, ${duration(recipe.active_minutes)} active${unverified(flagged("times"))}</span> · <span class="legend"><span aria-hidden="true">?</span> not yet verified</span></p>
<div class="recipe-grid">
<section class="panel cover" aria-labelledby="photo-title"><h2 class="panel-title" id="photo-title">[4] photo</h2>${recipe.cover ? html`<img src="${photo(recipe.cover)}" alt="${recipe.title}">` : placeholder(`No photo of ${recipe.title} yet`)}</section>
<div class="side">
<section class="panel ingredients" aria-labelledby="ingredients-title"><h2 class="panel-title" id="ingredients-title">[2] ingredients · % of ${main.name}${unverified(flagged("main"))}</h2>
<div class="scale"><label for="serves">serves</label><button type="button" data-scale="0.5">halve</button><input id="serves" type="number" min="1" max="100" step="1" inputmode="numeric" value="${recipe.base_servings}"><button type="button" data-scale="2">double</button><p class="scale-message" role="status"></p></div>
${rows}
</section>
<section class="panel equipment" aria-labelledby="equipment-title"><h2 class="panel-title" id="equipment-title">[5] equipment</h2><ul>${recipe.equipment.map((item) => html`<li>${icon(item.icon)}<span>${item.name}</span>${unverified(item.verify)}</li>`)}</ul></section>
</div>
</div>
<section class="panel steps" aria-labelledby="steps-title"><h2 class="panel-title" id="steps-title">[3] steps</h2>${steps}</section>
<details class="panel debug" id="debug"><summary class="panel-title">[d] debug it</summary>${modes.length ? html`<ul>${modes}</ul>` : html`<p>No failure modes written yet.</p>`}</details>
<section class="panel" aria-labelledby="logs-title"><h2 class="panel-title" id="logs-title">[6] cook logs</h2><div class="logs" data-logs="${api}/recipes/${recipe.id}/logs?limit=20" data-empty="No cooks yet. Be the first: cook('${recipe.id}')." aria-live="polite">loading cook logs…</div></section>
<nav class="keys" aria-label="Keys"><button type="button" data-key="next"><b>⏎</b> next step</button><button type="button" data-key="scale"><b>s</b> scale</button><a href="#debug" data-key="debug"><b>d</b> debug my dinner</a><a href="/order-pizza"><b>q</b> order pizza</a><button type="button" data-key="toggle" aria-pressed="true">shortcut keys</button></nav>
</div>`;
  return page(recipe.title, body);
}

function cookbook(list: Recipe[]): string {
  const cards = list.map(
    (recipe) =>
      html`<li><a class="card" href="/recipes/${recipe.id}/">${recipe.cover ? html`<img src="${photo(recipe.cover)}" alt="" loading="lazy">` : placeholder()}<span class="caption"><span class="name">${recipe.title}</span> <span class="t">${duration(recipe.total_minutes)}</span></span></a></li>`,
  );
  return page(
    "Cookbook",
    html`<section class="panel" aria-labelledby="cookbook-title"><h1 class="panel-title" id="cookbook-title">[1] cookbook</h1><ul class="cookbook">${cards}</ul><p class="more">Missing a dish? <a href="/forms/suggest">Suggest a recipe</a>.</p></section>`,
  );
}

const latestCooks = (api: string) =>
  page(
    "Latest cooks",
    html`<section class="panel" aria-labelledby="latest-title"><h1 class="panel-title" id="latest-title">[2] latest cooks</h1><div class="logs feed" data-logs="${api}/logs?limit=20" data-empty="No cooks yet. Be the first: cook('carbonara')." aria-live="polite">loading cook logs…</div></section>`,
  );

// Where the pages' script reads cook logs: the site's own /v1, or the API's host when it has one.
const apiBase = (hosts: Hosts) => (new URL(hosts.api).origin === hosts.site ? "/v1" : hosts.api);

// The landing page is site/overrides/home.html. Its MCP address is the token audience (readHosts).
const home = (hosts: Hosts) => `---\ntemplate: home.html\nmcp_url: ${JSON.stringify(hosts.mcp)}\n---\n`;

function apiDocs(instructions: string, specPath: string, hosts: Hosts): string {
  return page(
    "API docs",
    html`<section class="panel" aria-labelledby="docs-title"><h1 class="panel-title" id="docs-title">[3] api docs</h1><p>Assistants connect over MCP at <code>${hosts.mcp}</code>. Everything else is the REST API under <code>${hosts.api}</code>, described by <a href="${hosts.api}/openapi.json">${hosts.api}/openapi.json</a>. Each MCP tool is one operation below, with the same words.</p></section>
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
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self'${apiOrigin === hosts.site ? "" : ` ${apiOrigin}`}`,
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
  return `/*\n  Content-Security-Policy: ${csp}\n  Referrer-Policy: same-origin\n  X-Content-Type-Options: nosniff\n`;
}

// A value wrangler.jsonc leaves for go-live to fill in (docs/runbooks/go-live.md).
export const isPlaceholder = (value: string) => value.startsWith("GO-LIVE");

// The Worker's vars as wrangler reads them for one environment (CLOUDFLARE_ENV; none is the local
// Worker). The copy box, the API docs and the CSP name their hosts, so a build stops while a
// go-live placeholder is left, and the deploy after it never runs.
export function siteVars(config: string, env: string | undefined): Record<string, string> {
  const vars = unstable_readConfig({ config, env }).vars as Record<string, string>;
  const left = Object.keys(vars).filter((name) => isPlaceholder(vars[name]!));
  if (left.length > 0) throw new Error(`${env ? `env.${env}` : "vars"} still holds go-live placeholders: ${left.join(", ")}.`);
  return vars;
}

// Where a build reads its recipes and writes its files: the real ones by default, temporary ones in tests.
export type SiteBuild = { recipes: Recipe[]; hosts: Hosts; docs: string; out: string; cache: string };

export async function buildSite({ recipes, hosts, docs, out, cache }: SiteBuild): Promise<void> {
  const bin = mkdocs();
  const icon = iconReader();
  const published = recipes.filter((recipe) => recipe.status === "published");
  const api = apiBase(hosts);

  rmSync(docs, { recursive: true, force: true });
  mkdirSync(join(docs, "recipes"), { recursive: true });
  mkdirSync(join(docs, "cooks"));
  mkdirSync(join(docs, "docs"));
  writeFileSync(join(docs, "index.md"), home(hosts));
  writeFileSync(join(docs, "recipes", "index.md"), cookbook(published));
  for (const recipe of published) writeFileSync(join(docs, "recipes", `${recipe.id}.md`), recipePage(recipe, icon, api));
  writeFileSync(join(docs, "cooks", "index.md"), latestCooks(api));

  const { spec, instructions } = await fromWorker();
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "openapi.json"), JSON.stringify(spec, null, 2));
  writeFileSync(join(docs, "docs", "index.md"), apiDocs(instructions, join(cache, "openapi.json"), hosts));

  await build({
    entryPoints: { site: join(site, "script.ts"), hero: join(site, "hero.ts") },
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
    env: { ...process.env, NO_MKDOCS_2_WARNING: "1", SITE_DOCS: docs, SITE_OUT: out },
  });

  // The Worker answers unknown paths with its own 404 page; a sitemap needs a site_url, set at go-live.
  for (const file of ["404.html", "sitemap.xml", "sitemap.xml.gz"]) rmSync(join(out, file), { force: true });
  // The API links recipe photos as <origin>/photos/recipes/<id>/<file>.
  cpSync(join(root, "recipes", "photos"), join(out, "photos", "recipes"), { recursive: true });
  writeFileSync(join(out, "_headers"), headers(out, hosts));
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const { recipes } = await import("../src/generated/recipes.ts");
  const hosts = readHosts(siteVars(join(root, "wrangler.jsonc"), process.env.CLOUDFLARE_ENV));
  await buildSite({ recipes, hosts, docs: join(site, "docs"), out: join(root, "dist"), cache: join(site, ".cache") });
  console.log(`site built: ${recipes.filter((recipe) => recipe.status === "published").length} recipes in dist/`);
}
