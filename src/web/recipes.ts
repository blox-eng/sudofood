// The recipes page, and its data on the site's own host: every recipe a query matches, and exact counts.
import type { Context } from "hono";
import { ApiError, onError } from "../api/errors.ts";
import { photosOf, type RecipePhoto } from "../api/photos.ts";
import { countPublished, listPublished, type PublishedRow } from "../api/routes/recipes.ts";
import { photosReady, readHosts } from "../config.ts";
import { featured, type Slot } from "./featured.ts";
import { html, type Markup, panel, renderPage } from "./layout.ts";
import { pageError } from "./pages.ts";

// The page asks again on each key, so one read answers it: past this many, only the total grows.
export const indexCap = 500;
const maxCounts = 8;
const cached = { "cache-control": "public, max-age=60" };

// An empty query, as the page sends before anything is typed, matches everything.
const filterOf = (text: string | undefined) => (text?.trim() ? text : undefined);

// Step 1's first lines: a whole word at the end, so the preview never cuts one.
const firstLines = (text: string, room = 180) => (text.length <= room ? text : `${text.slice(0, text.lastIndexOf(" ", room)).trimEnd()}…`);

export async function recipeIndex(env: Env, text: string | undefined, cap = indexCap) {
  const filter = filterOf(text);
  const [total, rows] = await Promise.all([countPublished(env, filter), listPublished(env, filter, cap)]);
  const api = photosReady(env) ? readHosts(env).api : null;
  // The page's preview of any row: its photos and step 1's first lines.
  const items = rows.map(({ attachment_ids, step_photos, author_handle, ingredient_tags, ...row }) => {
    const strip = photosOf({ attachment_ids }, step_photos, row.title, api).map(({ url, alt, step }) => ({ url, alt, step }));
    const [cover] = strip;
    return {
      id: row.id,
      title: row.title,
      level: row.level,
      main: row.main,
      total_minutes: row.total_minutes,
      by: author_handle,
      cover: cover ? { url: cover.url, alt: cover.alt } : null,
      photos: row.photos,
      cooked: row.cooked,
      technique_ids: row.technique_ids,
      equipment_ids: row.equipment_ids,
      tags: ingredient_tags,
      created_at: row.created_at,
      steps: row.step_count,
      ingredients: row.ingredient_count,
      servings: row.base_servings,
      step1: firstLines(row.step1 ?? ""),
      strip,
    };
  });
  return { total, items };
}

// An answer the same for every visitor, kept at the edge for a minute by its full URL: only a 200,
// never a refusal. Tests may run without the edge cache or a context.
async function keptAMinute(c: Context<{ Bindings: Env }>, make: () => Promise<Response>): Promise<Response> {
  const cache = typeof caches === "undefined" ? undefined : caches.default;
  const head = c.req.method === "HEAD";
  const hit = await cache?.match(c.req.url);
  if (hit) {
    // A copy: the cache's own answer has headers that later middleware cannot set.
    const copy = new Response(head ? null : hit.body, hit);
    copy.headers.set("x-cache", "hit");
    return copy;
  }
  const res = await make();
  if (cache && res.status === 200) {
    const stored = cache.put(c.req.url, res.clone());
    try {
      c.executionCtx.waitUntil(stored);
    } catch {
      await stored;
    }
  }
  return head ? new Response(null, res) : res;
}

// A refusal or a failure in the REST API's own words and shape, the parser's message included.
async function answer(c: Context<{ Bindings: Env }>, read: () => Promise<unknown>): Promise<Response> {
  try {
    return c.json(await read(), 200, cached);
  } catch (err) {
    return onError(err as Error, c);
  }
}

async function countOrNull(env: Env, query: string): Promise<number | null> {
  try {
    return await countPublished(env, filterOf(query));
  } catch (err) {
    if (err instanceof ApiError && err.status === 400) return null;
    throw err;
  }
}

// One read per pause in typing: the query's matches, and an exact count for each suggestion's `q`.
// A `q` that does not parse counts null; a filter that does not parse keeps the counts beside its message.
export const recipeIndexResponse = (c: Context<{ Bindings: Env }>) =>
  keptAMinute(c, () => answer(c, async () => {
    const queries = c.req.queries("q") ?? [];
    if (queries.length > maxCounts) throw new ApiError(400, "bad-request", `Give at most ${maxCounts} q.`);
    const [found, counts] = await Promise.allSettled([recipeIndex(c.env, c.req.query("filter")), Promise.all(queries.map((q) => countOrNull(c.env, q)))]);
    if (counts.status === "rejected") throw counts.reason;
    if (found.status === "fulfilled") return { ...found.value, counts: counts.value };
    const err = found.reason;
    if (err instanceof ApiError && queries.length > 0) throw new ApiError(err.status, err.slug, err.message, { ...err.extra, counts: counts.value }, err.headers);
    throw err;
  }));

// --- /recipes: the page, drawn on the server so it works with no script ---

export const pageSize = 60;
const views = ["gallery", "split", "table"] as const;
export type View = (typeof views)[number];

// rows: every recipe the filter matches, in the API's order; matched counts them past the cap, total counts all.
export type Listing = { rows: PublishedRow[]; matched: number; total: number; filter?: string; view: View; page: number; api: string | null };
type Entry = { row: PublishedRow; why?: Slot; photos: RecipePhoto[] };

const css = `
.bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px}
.qline{flex:1 1 260px;margin:0;color:#959083;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qline b{color:#9ccf6e}.qline span{color:#d9d4c7}
.views{display:flex}
.views a,.clear,.more,.go{min-height:44px;display:inline-flex;align-items:center;padding:0 12px;border:1px solid #3b4a3b;color:#959083;text-decoration:none;box-sizing:border-box}
.views a{margin-left:-1px}
.views a[aria-current]{color:#9ccf6e;border-color:#9ccf6e;position:relative}
.more{margin-top:12px}
.box{position:relative;border:1px solid #232b23;padding:18px 14px 14px}
.box.on{border-color:#9ccf6e}
.lg{position:absolute;top:-11px;left:12px;background:#0f1110;padding:0 6px;color:#959083}
.box.on>.lg{color:#9ccf6e}
.split{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,6fr);gap:20px;align-items:start}
.list{display:flex;flex-direction:column}
.entry{display:grid;grid-template-columns:56px minmax(0,1fr) auto;gap:12px;align-items:center;padding:6px 8px;min-height:52px;border-bottom:1px solid #1a1f1a;color:inherit;text-decoration:none}
.entry:hover{background:#151a15}.entry.sel{background:#1c2a1a;box-shadow:inset 2px 0 #9ccf6e}
.th{width:56px;height:42px;object-fit:cover;margin:0}
.nt{width:56px;height:42px;border:1px solid #232b23;color:#3b4a3b;display:grid;place-items:center;font-size:12px;box-sizing:border-box}
.rt{min-width:0}.rt b{display:block;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rt small{display:block;font-size:12px;color:#959083}
.tm{color:#9ccf6e;font-size:13px;white-space:nowrap}
.pin{color:#e6c06a}
.hero{width:100%;aspect-ratio:4/3;object-fit:cover;margin:0}
.tile{aspect-ratio:4/3;border:1px solid #232b23;background:#141816;padding:18px;display:flex;flex-direction:column;justify-content:flex-end;gap:4px;font-size:13px;box-sizing:border-box}
.tile .c{color:#959083}.tile .k{color:#9ccf6e}.tile .u{color:#e6c06a}
.pv h2{margin:14px 0 2px;font-size:24px;line-height:1.15}
.facts{color:#959083;font-size:13px;margin:0}
.lead{font-size:13px;margin:12px 0 0}
.strip{display:flex;gap:8px;overflow-x:auto;margin-top:14px;padding-bottom:4px}
.strip span{flex:none}.strip img{width:96px;height:64px;object-fit:cover;margin:0}
.strip small{display:block;font-size:11px;color:#959083}
.go{margin-top:14px;border-color:#9ccf6e;color:#9ccf6e}
.lbl{color:#959083;font-size:12px;margin:0 0 12px}
.feat{display:grid;grid-template-columns:2fr 1fr;gap:20px;margin-bottom:28px}
.feat .side{display:flex;flex-direction:column;gap:20px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:28px 20px}
.card{color:inherit;text-decoration:none;display:block}
.card:hover b{text-decoration:underline;text-underline-offset:4px}
.card .tag{display:block;margin-top:10px;font-size:12px;color:#e6c06a}
.card b{display:block;margin-top:6px;font-size:15px}.card.big b{font-size:22px}.card b span{color:#9ccf6e}
.card small{display:block;color:#959083;font-size:12px}
.scroll{overflow-x:auto}
table{width:100%;border-collapse:collapse}
th{background:#9ccf6e;color:#0f1110;text-align:left;font-size:12px;padding:6px 10px}
td{padding:5px 10px;border-bottom:1px solid #1a1f1a;font-size:13px}
td a{color:inherit}
kbd{font:inherit;font-size:12px;border:1px solid #3b4a3b;padding:0 4px;color:#d9d4c7}
.card.sel{outline:1px solid #9ccf6e;outline-offset:6px}tr.sel td{background:#1c2a1a}
body.js{padding-bottom:48px}
.sbtn{margin-left:auto;min-height:44px;display:inline-flex;align-items:center;gap:8px;background:none;border:1px solid #3b4a3b;color:#959083;font-weight:400;padding:0 10px}
.keys{position:fixed;left:0;right:0;bottom:0;display:flex;justify-content:center;flex-wrap:wrap;gap:4px 14px;background:#0f1110;border-top:1px solid #232b23;padding:4px 12px;z-index:4}
.keys button{background:none;color:#959083;font-weight:400;padding:0;min-height:32px}.keys kbd{margin-right:4px;color:#9ccf6e}
.phone{display:none}
.ov{position:fixed;inset:0;background:rgb(8 9 8/.8);display:flex;justify-content:center;align-items:flex-start;padding:64px 16px 16px;z-index:5}
.pal{width:min(920px,100%);box-sizing:border-box;background:#0f1110;border:1px solid #9ccf6e;padding:22px 16px 12px;position:relative;max-height:100%;display:flex;flex-direction:column}
.pal>.lg{color:#9ccf6e}
.inp{display:flex;align-items:center;gap:10px;border-bottom:1px solid #232b23;padding-bottom:10px}
.inp b{color:#9ccf6e;font-size:18px}
.inp input{flex:1;min-width:0;margin:0;background:none;border:0;outline:0;font-size:17px;height:40px;padding:0}
.inp .x{background:none;border:1px solid #3b4a3b;color:#959083;font-weight:400;min-height:44px}
.err{color:#e8845a;font-size:12px;min-height:18px;margin:6px 0 0}
.cols{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:16px;overflow:auto;margin-top:6px}
.sug{list-style:none;margin:0;padding:0}
.sug li{display:grid;grid-template-columns:minmax(0,auto) minmax(0,1fr) auto;gap:12px;align-items:center;padding:7px 8px;min-height:36px;box-sizing:border-box;cursor:pointer}
.sug li:hover,.sug li.hi{background:#1c2a1a}.sug li.none{color:#959083;cursor:default}
.sug .v{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.sug .v em{font-style:normal;color:#9ccf6e}
.sug .h{color:#959083;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sug .n{color:#e6c06a;font-size:12px}
.res .row{display:grid;grid-template-columns:56px minmax(0,1fr) auto;gap:12px;align-items:center;padding:4px 8px;color:inherit;text-decoration:none}
.res .row:hover{background:#151a15}
.hint{color:#959083;font-size:12px;margin:10px 0 0;display:flex;gap:14px;flex-wrap:wrap}
.help{columns:2;font-size:13px;margin:0;padding:0;list-style:none}.help li{padding:4px 0}
@media (max-width:700px){
body>header{flex-wrap:nowrap}body>header nav a:not([href="/recipes"]){display:none}
.sbtn{width:44px;justify-content:center;padding:0}.sbtn .t,.sbtn kbd{display:none}
.sbtn::before{content:"⌕";font-size:18px;color:#9ccf6e}
body.js{padding-bottom:56px}body.js .views{display:none}
.keys{display:none}
.phone{display:grid;grid-template-columns:1fr 1fr;position:fixed;left:0;right:0;bottom:0;background:#0f1110;border-top:1px solid #232b23;z-index:4}
.phone button{background:none;color:#959083;font-weight:400;min-height:52px}
.ov{padding:0}.pal{height:100%;border:0}.cols{grid-template-columns:minmax(0,1fr)}.res{display:none}
.sug li{grid-template-columns:minmax(0,1fr) auto}.sug .h{display:none}
.help{columns:1}
}
@container (max-width:700px){
.split{grid-template-columns:minmax(0,1fr)}.pvbox{display:none}
.feat{display:flex;overflow-x:auto;scroll-snap-type:x mandatory;gap:16px}.feat .side{display:contents}.feat .card{flex:0 0 85%;scroll-snap-align:start}
.grid{grid-template-columns:minmax(0,1fr)}
.extra{display:none}
}
`;

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
export const duration = (minutes: number) => (minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60}` : ""}`);
const byLine = (row: PublishedRow) => row.author_handle && html` · by ${row.author_handle}`;

function address({ filter, view, page }: { filter?: string; view: View; page: number }): string {
  const query = new URLSearchParams();
  if (filter) query.set("filter", filter);
  if (view !== "split") query.set("view", view);
  if (page > 1) query.set("page", String(page));
  const text = query.toString();
  return text ? `/recipes?${text}` : "/recipes";
}

const thumb = ({ photos: [cover] }: Entry) =>
  cover ? html`<img class="th" src="${cover.url}" alt="" loading="lazy">` : html`<span class="nt" aria-hidden="true">--</span>`;

// A recipe with no photo yet: never a grey box, never a stock image.
const tile = ({ row }: Entry) =>
  html`<div class="tile" role="img" aria-label="${row.title}, no photo yet"><span class="c">$ sudo cook ${row.id}</span><span class="k">✓ ${plural(row.step_count, "step")}, ${plural(row.ingredient_count, "ingredient")}</span><span class="u">▌</span></div>`;

const picture = (entry: Entry) => {
  const [cover] = entry.photos;
  return cover ? html`<img class="hero" src="${cover.url}" alt="${cover.alt}" loading="lazy">` : tile(entry);
};

const mark = (entry: Entry) => entry.why && html`<span class="pin">▲ </span>`;

const listEntry = (entry: Entry, at: number) =>
  html`<a class="entry${at === 0 ? " sel" : ""}" href="/recipes/${entry.row.id}">${thumb(entry)}<span class="rt"><b>${mark(entry)}${entry.row.title}</b><small>${entry.row.level} · ${entry.row.main}${byLine(entry.row)}</small></span><span class="tm">${duration(entry.row.total_minutes)}</span></a>`;

function preview(entry: Entry | undefined): Markup {
  if (!entry) return html`<p class="facts">No recipe matches. Change the search with <kbd>⌘F</kbd> or <kbd>/</kbd>.</p>`;
  const { row, photos } = entry;
  return html`<div class="pv">${picture(entry)}
${photos.length > 1 && html`<div class="strip">${photos.map((photo) => html`<span><img src="${photo.url}" alt="${photo.alt}" loading="lazy"><small>${photo.step === null ? "cover" : `step ${photo.step}`}</small></span>`)}</div>`}
<h2>${row.title}</h2><p class="facts">${duration(row.total_minutes)} · ${row.level} · ${row.main} · ${plural(row.base_servings, "serving")}${byLine(row)}</p>
${row.step1 !== null && html`<p class="lead">${firstLines(row.step1)}</p>`}
<a class="go" href="/recipes/${row.id}">↵ open the recipe</a></div>`;
}

const card = (entry: Entry, big = false) =>
  html`<a class="card${big ? " big" : ""}" href="/recipes/${entry.row.id}">${picture(entry)}${entry.why && html`<span class="tag">▲ ${entry.why}</span>`}<b>${entry.row.title} <span>→</span></b><small>${duration(entry.row.total_minutes)} · ${entry.row.level}${byLine(entry.row)}</small></a>`;

const tableRow = (entry: Entry) =>
  html`<tr><td>${thumb(entry)}</td><td>${mark(entry)}<a href="/recipes/${entry.row.id}">${entry.row.title}</a></td><td class="tm">${duration(entry.row.total_minutes)}</td><td class="extra">${entry.row.level}</td><td class="extra">${entry.row.main}</td><td class="extra">${entry.row.author_handle ?? "sudo.food"}</td><td class="extra">${entry.row.photos}</td></tr>`;

const columns = [
  ["PHOTO", ""],
  ["NAME", ""],
  ["TIME", ""],
  ["LEVEL", "extra"],
  ["MAIN", "extra"],
  ["BY", "extra"],
  ["PHOTOS", "extra"],
];

export function recipesMarkup({ rows, matched, total, filter, view, page, api }: Listing, size = pageSize): Markup {
  const entry = (row: PublishedRow, why?: Slot): Entry => ({ row, why, photos: photosOf(row, row.step_photos, row.title, api) });
  // Featured with no search only, first and not repeated; the rest stay in the API's order.
  const top = filter ? [] : featured(rows);
  const picked = new Set(top.map(({ row }) => row.id));
  const ordered = [...top.map(({ row, why }) => entry(row, why)), ...rows.filter(({ id }) => !picked.has(id)).map((row) => entry(row))];
  const shown = ordered.slice((page - 1) * size, page * size);
  const count = `${matched} of ${total}`;
  const more = ordered.length > page * size && html`<a class="more" href="${address({ filter, view, page: page + 1 })}">more</a>`;
  const empty = shown.length === 0 && html`<p class="facts">${page > 1 ? "No recipe on this page." : "No recipe matches."}</p>`;
  const bar = html`<div class="bar"><p class="qline"><b>&gt;</b> <span>${filter ?? `all recipes · ${total}`}</span></p>${
    filter && html`<a class="clear" href="${address({ view, page: 1 })}">clear</a>`
  }<nav class="views" aria-label="View">${views.map(
    (name, i) => html`<a href="${address({ filter, view: name, page: 1 })}"${name === view ? html` aria-current="page"` : ""}>${i + 1} ${name}</a>`,
  )}</nav></div>`;
  if (view === "gallery") {
    const pinned = shown.filter(({ why }) => why);
    const [lead, ...side] = pinned;
    return html`${bar}${
      lead && html`<div><p class="lbl">── featured</p><div class="feat">${card(lead, true)}<div class="side">${side.map((one) => card(one))}</div></div></div>`
    }<div><p class="lbl">── ${filter ? "matches" : "all recipes"} · ${count}</p>${empty}<div class="grid">${shown.filter(({ why }) => !why).map((one) => card(one))}</div>${more}</div>`;
  }
  if (view === "table") {
    return html`${bar}<div class="box on"><span class="lg">recipes ─ ${count}</span>${empty}<div class="scroll"><table><thead><tr>${columns.map(
      ([name, kind]) => html`<th scope="col"${kind ? html` class="${kind}"` : ""}>${name}</th>`,
    )}</tr></thead><tbody>${shown.map(tableRow)}</tbody></table></div>${more}</div>`;
  }
  return html`${bar}<div class="split"><div class="box on"><span class="lg">recipes ─ ${count}</span><div class="list">${empty}${shown.map(listEntry)}</div>${more}</div><div class="box pvbox"><span class="lg">preview</span>${preview(shown[0])}</div></div>`;
}

// The page at /recipes, kept by browsers and the edge for a minute, as its data is.
export const recipesResponse = (c: Context<{ Bindings: Env }>) => keptAMinute(c, () => recipesPage(c));

async function recipesPage(c: Context<{ Bindings: Env }>): Promise<Response> {
  const filter = filterOf(c.req.query("filter"));
  const asked = c.req.query("view");
  const view = views.find((name) => name === asked) ?? "split";
  const page = Math.max(1, Number.parseInt(c.req.query("page") ?? "", 10) || 1);
  const api = photosReady(c.env) ? readHosts(c.env).api : null;
  const frame = { title: "recipes", wide: true, css, scriptSrc: "/assets/recipes.js", imgOrigin: api ?? undefined, cacheSeconds: 60 };
  try {
    const [rows, total, matched] = await Promise.all([
      listPublished(c.env, filter, indexCap),
      countPublished(c.env, undefined),
      filter ? countPublished(c.env, filter) : undefined,
    ]);
    return renderPage(c, { ...frame, body: recipesMarkup({ rows, matched: matched ?? total, total, filter, view, page, api }) });
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 400) return pageError(err as Error, c);
    return renderPage(c, { ...frame, status: 400, cacheSeconds: undefined, body: panel("[?] search", html`<p class="message">${err.message}</p><p><a href="/recipes">all recipes</a></p>`) });
  }
}
