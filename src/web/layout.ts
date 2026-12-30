// Server-rendered pages in the TUI look of docs/design/tui-reference.html.
// Every value goes through `html`, which escapes it unless it is already markup.
import type { Context } from "hono";
import { repoUrl } from "./agent-prompt.ts";
import { typeScale } from "./type-scale.ts";

export class Markup {
  readonly value: string;
  constructor(value: string) {
    this.value = value;
  }
  toString(): string {
    return this.value;
  }
}

const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escape = (value: string) => value.replace(/[&<>"']/g, (char) => entities[char]!);

type Value = Markup | string | number | null | undefined | false | Value[];

function render(value: Value): string {
  if (value instanceof Markup) return value.value;
  if (Array.isArray(value)) return value.map(render).join("");
  if (value === null || value === undefined || value === false) return "";
  return escape(String(value));
}

export function html(strings: TemplateStringsArray, ...values: Value[]): Markup {
  return new Markup(strings.reduce((out, part, i) => out + part + (i < values.length ? render(values[i]!) : ""), ""));
}

// JetBrains Mono comes from the site build (dist/assets/fonts), so pages fetch nothing from elsewhere.
// Muted text is #959083: the board's #6f6b60 reads below 4.5:1 on the ground, so it only draws lines.
const style = `
@font-face{font-family:'JetBrains Mono fallback';src:local(Menlo),local('DejaVu Sans Mono'),local('Courier New');size-adjust:99.7%;ascent-override:102.3%;descent-override:30.1%;line-gap-override:0%}
@font-face{font-family:'JetBrains Mono';font-weight:400;font-display:swap;src:url(/assets/fonts/JetBrainsMono-Regular.woff2) format('woff2')}
@font-face{font-family:'JetBrains Mono';font-weight:700;font-display:swap;src:url(/assets/fonts/JetBrainsMono-Bold.woff2) format('woff2')}
body{margin:0;min-height:100vh;background:#0f1110;color:#d9d4c7;font:14px/22px 'JetBrains Mono','JetBrains Mono fallback',ui-monospace,Menlo,Consolas,monospace;display:grid;grid-template-rows:auto 1fr;justify-items:center}
main{width:min(560px,calc(100vw - 24px));padding:24px 0;display:grid;gap:22px;align-self:center}
main>*{min-width:0}
main.wide{width:min(1200px,calc(100vw - 24px));align-self:start;container-type:inline-size}
body>header{width:min(1200px,calc(100vw - 24px));display:flex;gap:0 16px}
body>header a{color:#d9d4c7;text-decoration:none;gap:7px}
body>header a:hover,body>header a[aria-current]{color:#9ccf6e}
body>header svg{color:#9ccf6e;flex:none}
body>header b{background:#9ccf6e;color:#0f1110;padding:0 4px}
section{border:1px solid #3b4a3b;padding:18px 14px 14px;position:relative}
.label{position:absolute;top:-11px;left:10px;background:#0f1110;padding:0 6px;color:#9ccf6e;font-weight:700}
${typeScale.trim()}
figure{margin:0 0 10px}
figcaption{color:#959083}
img{display:block;max-width:100%;height:auto;margin:0 0 10px}
label{display:block;color:#959083}
input{width:100%;box-sizing:border-box;margin:2px 0 12px;padding:6px 8px;background:#0f1110;color:#d9d4c7;border:1px solid #3b3b33;font:inherit}
input:focus{outline:1px solid #9ccf6e}
input[type=checkbox]{width:auto;margin:0 6px 0 0;accent-color:#9ccf6e}
fieldset{border:0;padding:0;margin:0 0 12px}
legend{padding:0;color:#e6c06a}
:focus-visible{outline:2px solid #e6c06a;outline-offset:2px}
button,.button{font:inherit;cursor:pointer;border:0;padding:2px 10px;background:#9ccf6e;color:#0f1110;font-weight:700;text-decoration:none;display:inline-block}
button.quiet{background:none;color:#e8845a;padding:0;font-weight:400}
button[disabled]{opacity:.6;cursor:wait}
[hidden]{display:none!important}
form{margin:0}
.row{display:flex;justify-content:space-between;gap:12px;align-items:baseline}
.actions{display:flex;gap:14px;flex-wrap:wrap;align-items:center}
.message{color:#e8845a;margin:0 0 12px}
.dim{color:#959083}
.cf-turnstile{margin:0 0 12px;min-height:65px}
footer{display:flex;gap:18px;color:#959083;flex-wrap:wrap}
footer b{color:#0f1110;background:#9ccf6e;padding:0 4px}
a{color:#9ccf6e}
ul,ol{margin:0 0 10px;padding-left:22px}
ul.plain{list-style:none;padding:0}
`;

// formAction: where a form may send the browser besides sudo.food itself (the consent's redirect).
// For a page a search engine reads: description, canonical, image (for Open Graph) and jsonLd (a schema.org object).
// imgOrigin: where the page's images may come from besides sudo.food. cacheSeconds: kept by browsers and the edge for that long.
// turnstile: its script, or "on demand" the leave for the page's own script to load it.
// scriptSrc: one same-origin script file (the site build's /assets/), run with the page's nonce. Each one imports
// site/menu.ts; a page without its own runs that alone, so the header menu closes alike everywhere.
// For a page the edge keeps: the browser asks again each time, so a change the Worker purges shows at once.
export const askAgain = "public, max-age=0, must-revalidate";

export type Page = {
  title: string;
  body: Markup;
  status?: number;
  scripts?: Markup;
  scriptSrc?: string;
  turnstile?: boolean | "on demand";
  formAction?: string;
  description?: string;
  canonical?: string;
  image?: string;
  jsonLd?: object;
  imgOrigin?: string;
  cacheSeconds?: number;
  wide?: boolean;
  css?: string;
};

// The docs' header, so a visitor moving between the docs and these pages sees one bar.
const sections = [
  ["/recipes", "[0] recipes"],
  ["/docs/", "[1] api docs"],
  ["/docs/filters/", "[2] filters"],
  ["/auth/account", "[3] account"],
  ["/connect/", "[4] connect"],
];
const header = (path: string) =>
  html`<header class="tui-bar"><a class="tui-home" href="/"><svg aria-hidden="true" viewBox="2 6 20 12" width="20" height="12"><path d="M 2 6 H 7 V 11 H 12 V 6 H 17 V 11 H 22 V 18 H 2 Z" fill="currentColor"/></svg><b>sudo.food</b></a><details class="tui-menu"><summary aria-label="Menu">☰</summary><nav aria-label="Site">${sections.map(
    ([href, label]) => html`<a href="${href}"${path === href ? html` aria-current="page"` : ""}>${label}</a>`,
  )}</nav></details></header>`;

// A new nonce per response: the page's own style and scripts run, nothing injected does.
// Turnstile's script changes without notice, so Cloudflare offers no integrity hash for it.
export function renderPage(
  c: Context,
  { title, body, status = 200, scripts, scriptSrc = "/assets/menu.js", turnstile, formAction, description, canonical, image, jsonLd, imgOrigin, cacheSeconds, wide, css = "" }: Page,
): Response {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const challenges = turnstile ? " https://challenges.cloudflare.com" : "";
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'${challenges}`,
    `style-src 'nonce-${nonce}'`,
    `frame-src${challenges || " 'none'"}`,
    "connect-src 'self'",
    `img-src 'self'${imgOrigin ? ` ${imgOrigin}` : ""}`,
    "font-src 'self'",
    `form-action 'self'${formAction ? ` ${formAction}` : ""}`,
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
  const search = html`${description && html`<meta name="description" content="${description}">`}${
    canonical && html`<link rel="canonical" href="${canonical}"><meta property="og:title" content="${title}"><meta property="og:url" content="${canonical}">`
  }${image && html`<meta property="og:image" content="${image}">`}${
    jsonLd && html`<script nonce="${nonce}" type="application/ld+json">${new Markup(JSON.stringify(jsonLd).replaceAll("<", "\\u003c"))}</script>`
  }`;
  const document = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · sudo.food</title>
<link rel="preload" as="font" type="font/woff2" crossorigin href="/assets/fonts/JetBrainsMono-Regular.woff2">
<link rel="preload" as="font" type="font/woff2" crossorigin href="/assets/fonts/JetBrainsMono-Bold.woff2">${search}
<style nonce="${nonce}">${new Markup(style + css)}</style>
${turnstile === true ? html`<script nonce="${nonce}" src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>` : ""}
</head>
<body>
${header(c.req.path)}
<main${wide ? html` class="wide"` : ""}>
${body}
<footer><span><b>sudo.food</b> recipes in grams that scale</span><a href="${repoUrl}">source</a></footer>
</main>
${scripts ? html`<script nonce="${nonce}">${scripts}</script>` : ""}${scriptSrc ? html`<script nonce="${nonce}" src="${scriptSrc}" defer></script>` : ""}
</body>
</html>`;
  c.header("content-security-policy", csp);
  c.header("cache-control", cacheSeconds ? `public, max-age=${cacheSeconds}` : "no-store");
  c.header("referrer-policy", "same-origin");
  c.header("x-content-type-options", "nosniff");
  return c.html(document.value, status as 200);
}

export const panel = (label: string, content: Markup) => html`<section><span class="label">${label}</span>${content}</section>`;
