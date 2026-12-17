// The /recipes page's keys and search panel, over the page src/web/recipes.ts draws. Bundled by
// scripts/build-site.ts into assets/recipes.js. The page works without it: links and the views control.

import { type IndexRow, type Suggestion, suggest, unfinished, wordAt } from "./suggest.ts";

type Photo = { url: string; alt: string; step: number | null };
type Item = IndexRow & { by: string | null; cover: { url: string; alt: string } | null; steps: number; ingredients: number; servings: number; step1: string; strip: Photo[] };
type Index = { total: number; items: Item[] };
type Answer = Index | { detail: string };

const views = ["gallery", "split", "table"] as const;
type View = (typeof views)[number];
const storageKey = "sudofood:view";
const operators = new Set(["AND", "OR", "NOT"]);
const shownMatches = 8;
const debounceMs = 250;
const maxCounts = 8;

const params = new URLSearchParams(location.search);
const filter = params.get("filter")?.trim() ?? "";
const view: View = views.find((name) => name === params.get("view")) ?? "split";
const mac = /Mac|iPhone|iPad/.test(navigator.platform);
const findKey = mac ? "⌘F" : "Ctrl F";

// Storage can throw (blocked, private mode): then the page stays on the split view.
function stored(): View | undefined {
  try {
    const last = localStorage.getItem(storageKey);
    return views.find((name) => name === last);
  } catch {
    return undefined;
  }
}
function remember(name: View) {
  try {
    localStorage.setItem(storageKey, name);
  } catch {
    // The view just isn't kept.
  }
}

// The same address the server draws its links with.
function address(next: { filter?: string; view: View }): string {
  const query = new URLSearchParams();
  if (next.filter) query.set("filter", next.filter);
  if (next.view !== "split") query.set("view", next.view);
  const text = query.toString();
  return text ? `/recipes?${text}` : "/recipes";
}

type Child = Node | string | null | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
  for (const child of children) if (child) el.append(child);
  return el;
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const duration = (minutes: number) => (minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60}` : ""}`);

// --- data: one read per query typed, which also counts the suggestions shown; both kept per string ---

// A 429: the read limit is spent for now. The seconds come from Retry-After, or a minute without it.
class RateLimited extends Error {
  constructor(readonly seconds: number) {
    super(`Too many searches. Try again in ${seconds} s.`);
  }
}
const retryAfter = (res: Response) => {
  const seconds = Number(res.headers.get("retry-after"));
  return Number.isInteger(seconds) && seconds > 0 ? seconds : 60;
};

const answers = new Map<string, Promise<Answer>>();
const counts = new Map<string, number | null>();
function lookup(query: string, wanted: string[] = []): Promise<Answer> {
  const missing = [...new Set(wanted)].filter((q) => !counts.has(q)).slice(0, maxCounts);
  const known = answers.get(query);
  if (known && missing.length === 0) return known;
  const params = new URLSearchParams({ filter: query });
  for (const q of missing) params.append("q", q);
  const asked = fetch(`/recipes/index.json?${params}`).then(async (res) => {
    if (res.status === 429) throw new RateLimited(retryAfter(res));
    const body = (await res.json()) as Answer & { counts?: (number | null)[] };
    if (!res.ok && !("detail" in body)) throw new Error(`index ${res.status}`);
    if (body.counts) missing.forEach((q, i) => counts.set(q, body.counts![i] ?? null));
    return body;
  });
  answers.set(query, asked);
  asked.catch(() => (known ? answers.set(query, known) : answers.delete(query)));
  return asked;
}

let all: Item[] = [];
let everything: Index | undefined;
const byId = new Map<string, Item>();
const learn = (items: Item[]) => items.forEach((item) => byId.set(item.id, item));

// --- the list: rows, selection, preview ---

const rowSelector: Record<View, string> = { split: ".list .entry", gallery: "a.card", table: "tbody tr" };
const rows = () => [...document.querySelectorAll<HTMLElement>(rowSelector[view])];
const hrefOf = (row: HTMLElement) => (row instanceof HTMLAnchorElement ? row : row.querySelector("a"))?.getAttribute("href") ?? null;
const idOf = (row: HTMLElement) => hrefOf(row)?.split("/").pop() ?? null;
let selected = 0;

function picture(item: Item): HTMLElement {
  const [cover] = item.strip;
  if (cover) return h("img", { class: "hero", src: cover.url, alt: cover.alt });
  return h(
    "div",
    { class: "tile", role: "img", "aria-label": `${item.title}, no photo yet` },
    h("span", { class: "c" }, `$ sudo cook ${item.id}`),
    h("span", { class: "k" }, `✓ ${plural(item.steps, "step")}, ${plural(item.ingredients, "ingredient")}`),
    h("span", { class: "u" }, "▌"),
  );
}

function preview(item: Item): HTMLElement {
  const strip =
    item.strip.length > 1 &&
    h("div", { class: "strip" }, ...item.strip.map((photo) => h("span", {}, h("img", { src: photo.url, alt: photo.alt, loading: "lazy" }), h("small", {}, photo.step === null ? "cover" : `step ${photo.step}`))));
  const facts = [duration(item.total_minutes), item.level, item.main, plural(item.servings, "serving")].join(" · ") + (item.by ? ` · by ${item.by}` : "");
  return h(
    "div",
    { class: "pv" },
    picture(item),
    strip,
    h("h2", {}, item.title),
    h("p", { class: "facts" }, facts),
    item.step1 && h("p", { class: "lead" }, item.step1),
    h("a", { class: "go", href: `/recipes/${item.id}` }, "↵ open the recipe"),
  );
}

function select(at: number) {
  const list = rows();
  if (list.length === 0) return;
  selected = Math.max(0, Math.min(list.length - 1, at));
  list.forEach((row, i) => row.classList.toggle("sel", i === selected));
  const row = list[selected]!;
  row.scrollIntoView({ block: "nearest" });
  const pane = document.querySelector(".pvbox .pv");
  const item = byId.get(idOf(row) ?? "");
  if (pane && item) pane.replaceWith(preview(item));
}

function openSelected() {
  const row = rows()[selected];
  const href = row && hrefOf(row);
  if (href) location.assign(href);
}

function setView(name: View) {
  remember(name);
  if (name !== view) location.assign(address({ filter, view: name }));
}

// --- the search panel ---

const prompt = h("input", {
  role: "combobox",
  "aria-label": "Search recipes",
  "aria-expanded": "true",
  "aria-controls": "sf-sug",
  "aria-autocomplete": "list",
  "aria-describedby": "sf-err",
  autocomplete: "off",
  autocapitalize: "off",
  spellcheck: "false",
  placeholder: "try: tech… or total_minutes:",
});
const closeButton = h("button", { type: "button", class: "x", "aria-label": "Close search" }, "esc");
const error = h("p", { class: "err", id: "sf-err", "aria-live": "polite" });
const list = h("ul", { class: "sug", id: "sf-sug", role: "listbox", "aria-label": "Suggestions" });
const matches = h("div", { class: "res", "aria-live": "polite" });
const searchPanel = h(
  "div",
  { class: "ov", hidden: "", role: "dialog", "aria-modal": "true", "aria-label": "Search recipes" },
  h(
    "div",
    { class: "pal" },
    h("span", { class: "lg" }, "search · lucene"),
    h("div", { class: "inp" }, h("b", { "aria-hidden": "true" }, ">"), prompt, closeButton),
    error,
    h("div", { class: "cols" }, list, matches),
    h(
      "p",
      { class: "hint" },
      ...[
        ["tab", "complete"],
        ["↑↓", "pick"],
        ["↵", "apply"],
        ["esc", "close"],
        [findKey, "again: the browser's own find"],
      ].map(([key, what]) => h("span", {}, h("kbd", {}, key!), ` ${what}`)),
    ),
  ),
);

const keyList: [string, string][] = [
  [`${findKey} or /`, "search"],
  ["j k or ↑ ↓", "move"],
  ["↵", "open the recipe"],
  ["esc", "back, or clear the search"],
  ["1", "gallery"],
  ["2", "split: list and preview"],
  ["3", "table"],
  ["?", "these keys"],
];
const helpPanel = h(
  "div",
  { class: "ov", hidden: "", role: "dialog", "aria-modal": "true", "aria-label": "Keys" },
  h(
    "div",
    { class: "pal" },
    h("span", { class: "lg" }, "keys"),
    h("ul", { class: "help" }, ...keyList.map(([key, what]) => h("li", {}, h("kbd", {}, key), ` ${what}`))),
    h("p", { class: "hint" }, h("span", {}, h("kbd", {}, "esc"), " close")),
  ),
);

let shown: Suggestion[] = [];
let highlighted = -1;
let returnFocus: Element | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let turn = 0;

const complete = (s: Suggestion) => !s.open && !s.insert.endsWith(":") && !operators.has(s.insert);

function drawSuggestions(typed: string) {
  highlighted = Math.min(highlighted, shown.length - 1);
  list.replaceChildren(
    ...shown.map((s, i) => {
      const lead = s.open ? 0 : Math.min(typed.length, s.label.length);
      const label = h("span", { class: "v" }, lead > 0 && h("em", {}, s.label.slice(0, lead)), s.label.slice(lead));
      const count = counts.get(s.query);
      return h(
        "li",
        { role: "option", id: `sf-s${i}`, "aria-selected": String(i === highlighted), class: i === highlighted ? "hi" : "", "data-i": String(i) },
        label,
        h("span", { class: "h" }, s.meaning),
        h("span", { class: "n" }, complete(s) && typeof count === "number" ? String(count) : ""),
      );
    }),
  );
  if (shown.length === 0) list.append(h("li", { class: "none" }, "No suggestion. ↵ applies what you typed."));
  if (highlighted >= 0) prompt.setAttribute("aria-activedescendant", `sf-s${highlighted}`);
  else prompt.removeAttribute("aria-activedescendant");
}

function drawMatches({ total, items }: Index) {
  matches.replaceChildren(
    h("p", { class: "lbl" }, `── ${total} match${total === 1 ? "" : "es"}`),
    ...items.slice(0, shownMatches).map((item) =>
      h(
        "a",
        { class: "row", href: `/recipes/${item.id}` },
        item.cover ? h("img", { class: "th", src: item.cover.url, alt: "" }) : h("span", { class: "nt", "aria-hidden": "true" }, "--"),
        h("span", { class: "rt" }, h("b", {}, item.title), h("small", {}, item.level + (item.by ? ` · by ${item.by}` : ""))),
        h("span", { class: "tm" }, duration(item.total_minutes)),
      ),
    ),
  );
}

// The word under the cursor without its leading - + or (: the part a suggestion's label starts with.
const typedWord = () => wordAt(prompt.value, prompt.selectionStart ?? prompt.value.length).text.replace(/^[-+(]*/, "");

// Suggestions at once, from what is held; the matches and counts after the typing pauses.
function update() {
  const text = prompt.value;
  const cursor = prompt.selectionStart ?? text.length;
  shown = suggest(text, cursor, all);
  const typed = typedWord();
  drawSuggestions(typed);
  clearTimeout(timer);
  timer = setTimeout(() => void ask(text, typed, unfinished(text, cursor)), debounceMs);
}

// A word still being typed holds back the parser's error; Enter shows it (apply).
async function ask(text: string, typed: string, halfTyped: boolean) {
  const mine = ++turn;
  const wanted = shown.filter(complete).map((s) => s.query);
  let answer: Answer | RateLimited | undefined;
  try {
    answer = await lookup(text.trim(), wanted);
  } catch (err) {
    if (err instanceof RateLimited) answer = err;
  }
  if (mine !== turn) return;
  // The last good matches stay while the error line says what went wrong.
  if (answer instanceof RateLimited) error.textContent = answer.message;
  else if (answer && "detail" in answer) error.textContent = halfTyped ? "" : `✗ ${answer.detail}`;
  else if (answer) {
    error.textContent = "";
    learn(answer.items);
    drawMatches(answer);
  }
  drawSuggestions(typed);
}

function take(at: number) {
  const s = shown[at];
  if (!s) return;
  if (s.open) return location.assign(`/recipes/${s.open}`);
  const text = prompt.value;
  const word = wordAt(text, prompt.selectionStart ?? text.length);
  prompt.value = s.query;
  const end = s.query.length - (text.length - word.end);
  prompt.setSelectionRange(end, end);
  highlighted = -1;
  update();
}

async function apply(text: string) {
  const query = text.trim();
  if (query) {
    let answer: Answer | undefined;
    try {
      answer = await lookup(query);
    } catch (err) {
      if (err instanceof RateLimited) {
        error.textContent = err.message;
        return;
      }
    }
    if (answer && "detail" in answer) {
      error.textContent = `✗ ${answer.detail}`;
      return;
    }
  }
  location.assign(address({ filter: query || undefined, view }));
}

function openSearch() {
  if (!searchPanel.hidden) return;
  returnFocus = document.activeElement;
  searchPanel.hidden = false;
  prompt.value = filter ? `${filter} ` : "";
  highlighted = -1;
  error.textContent = "";
  if (everything && !matches.hasChildNodes()) drawMatches(everything);
  prompt.focus();
  update();
}

function closeOverlay(overlay: HTMLElement) {
  overlay.hidden = true;
  (returnFocus as HTMLElement | null)?.focus?.();
}

prompt.addEventListener("input", () => {
  highlighted = -1;
  update();
});
prompt.addEventListener("click", update);
prompt.addEventListener("keydown", (event) => {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    highlighted = event.key === "ArrowDown" ? Math.min(highlighted + 1, shown.length - 1) : Math.max(highlighted - 1, -1);
    drawSuggestions(typedWord());
  } else if (event.key === "Tab" && shown.length > 0 && !event.shiftKey) {
    event.preventDefault();
    take(highlighted < 0 ? 0 : highlighted);
  } else if (event.key === "Enter") {
    event.preventDefault();
    const s = shown[highlighted];
    if (s?.open) location.assign(`/recipes/${s.open}`);
    else void apply(s ? s.query : prompt.value);
  } else if (event.key === "Escape") {
    event.preventDefault();
    closeOverlay(searchPanel);
  }
});
list.addEventListener("mousedown", (event) => event.preventDefault());
list.addEventListener("click", (event) => {
  const option = (event.target as Element).closest<HTMLElement>("[data-i]");
  if (option) take(Number(option.dataset.i));
});
closeButton.addEventListener("click", () => closeOverlay(searchPanel));
for (const overlay of [searchPanel, helpPanel]) overlay.addEventListener("click", (event) => event.target === overlay && closeOverlay(overlay));

// --- the page's keys, the key bar and the phone's bottom bar ---

function key(name: string, event?: KeyboardEvent) {
  const handled = () => event?.preventDefault();
  if (name === "/") {
    handled();
    openSearch();
  } else if (name === "j" || name === "ArrowDown") {
    handled();
    select(selected + 1);
  } else if (name === "k" || name === "ArrowUp") {
    handled();
    select(selected - 1);
  } else if (name === "Enter") {
    handled();
    openSelected();
  } else if (name === "Escape") {
    if (filter) location.assign(address({ view }));
  } else if (name === "1" || name === "2" || name === "3") {
    setView(views[Number(name) - 1]!);
  } else if (name === "?") {
    returnFocus = document.activeElement;
    helpPanel.hidden = false;
  }
}

document.addEventListener("keydown", (event) => {
  // ⌘F or Ctrl+F opens the panel; with it open, it closes it and the browser's own find runs.
  if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "f") {
    if (searchPanel.hidden) {
      event.preventDefault();
      helpPanel.hidden = true;
      openSearch();
    } else closeOverlay(searchPanel);
    return;
  }
  if (!helpPanel.hidden) {
    if (event.key === "Escape") closeOverlay(helpPanel);
    return;
  }
  if (!searchPanel.hidden || event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target as Element | null;
  if (target?.closest?.("input, textarea, select, [contenteditable]")) return;
  // On a focused link or button, Enter is the browser's.
  if (event.key === "Enter" && target?.closest?.("a, button")) return;
  key(event.key, event);
});

const button = (label: string, act: () => void, attrs: Record<string, string> = {}, ...children: Child[]) => {
  const el = h("button", { type: "button", ...attrs }, ...(children.length ? children : [label]));
  el.addEventListener("click", act);
  return el;
};

const nextView: View = ({ split: "gallery", gallery: "table", table: "split" } satisfies Record<View, View>)[view];
const keyBar = h(
  "nav",
  { class: "keys", "aria-label": "Shortcuts" },
  ...[
    [findKey, "search", "/"],
    ["j k", "move", "j"],
    ["↵", "open", "Enter"],
    ["esc", "back", "Escape"],
    ["1 2 3", "view", ""],
    ["?", "keys", "?"],
  ].map(([keys, what, name]) => button(what!, () => (name ? key(name) : setView(nextView)), {}, h("kbd", {}, keys!), ` ${what}`)),
);

const phoneBar = h(
  "nav",
  { class: "phone", "aria-label": "Phone controls" },
  button("search", openSearch),
  button(`view: ${view}`, () => setView(nextView), { "aria-label": `view: ${view}, next ${nextView}` }),
);

const headerSearch = button(
  "search",
  openSearch,
  { class: "sbtn", "aria-label": "Search recipes" },
  h("span", { class: "t" }, "search"),
  h("kbd", {}, findKey),
);

function start() {
  // The last view, when the address names none.
  if (params.has("view")) remember(view);
  else {
    const last = stored();
    if (last && last !== view) {
      location.replace(address({ filter, view: last }));
      return;
    }
  }
  document.body.classList.add("js");
  document.querySelector("body > header")?.append(headerSearch);
  document.body.append(keyBar, phoneBar, searchPanel, helpPanel);
  for (const link of document.querySelectorAll<HTMLAnchorElement>(".views a")) {
    link.addEventListener("click", () => remember(views.find((name) => name === new URL(link.href).searchParams.get("view")) ?? "split"));
  }
  select(0);

  void lookup("")
    .then(async (answer) => {
      if ("detail" in answer) return;
      everything = answer;
      all = answer.items;
      learn(all);
      if (!searchPanel.hidden && !matches.hasChildNodes()) drawMatches(answer);
      // Past the index's cap, a filtered page can list rows the unfiltered read does not hold.
      if (filter && rows().some((row) => !byId.has(idOf(row) ?? ""))) {
        const own = await lookup(filter);
        if (!("detail" in own)) learn(own.items);
      }
      // A row picked before the data came shows its preview now.
      if (selected > 0) select(selected);
      if (!searchPanel.hidden) update();
    })
    .catch(() => undefined);
}

start();
