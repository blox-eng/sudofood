// The /recipes page's keys and search panel, over the page src/web/recipes.ts draws. Bundled by
// scripts/build-site.ts into assets/recipes.js. The page works without it: links and the views control.

import { address, duration, plural, type View, views } from "../src/web/recipe-text.ts";
import { findKey } from "./keys.ts";
import "./menu.ts";
import { byId, h, type Index, type Item, learn, loadAll, lookup, RateLimited, searchBox } from "./search.ts";

type Child = Node | string | null | undefined | false;

const storageKey = "sudofood:view";
const shownMatches = 8;

const params = new URLSearchParams(location.search);
const filter = params.get("filter")?.trim() ?? "";
const view: View = views.find((name) => name === params.get("view")) ?? "split";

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

let returnFocus: Element | null = null;
let everything: Index | undefined;

const box = searchBox({ input: prompt, list, matches, error, limit: shownMatches });

async function apply(text: string) {
  const query = text.trim();
  if (query) {
    let answer: Awaited<ReturnType<typeof lookup>> | undefined;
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
  error.textContent = "";
  prompt.focus();
  box.refresh();
  if (everything && !matches.hasChildNodes()) box.draw(everything);
}

function closeOverlay(overlay: HTMLElement) {
  overlay.hidden = true;
  (returnFocus as HTMLElement | null)?.focus?.();
}

prompt.addEventListener("keydown", (event) => {
  if (event.defaultPrevented) return;
  if (event.key === "Enter") {
    event.preventDefault();
    const s = box.picked();
    if (s?.open) location.assign(`/recipes/${s.open}`);
    else void apply(s ? s.query : prompt.value);
  } else if (event.key === "Escape") {
    event.preventDefault();
    closeOverlay(searchPanel);
  }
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
  // Handled already: by the search prompt, or by the header menu closing on Escape.
  if (event.defaultPrevented) return;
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

  void loadAll()
    .then(async (answer) => {
      if (!answer) return;
      everything = answer;
      if (!searchPanel.hidden && !matches.hasChildNodes()) box.draw(answer);
      // Past the index's cap, a filtered page can list rows the unfiltered read does not hold.
      if (filter && rows().some((row) => !byId.has(idOf(row) ?? ""))) {
        const own = await lookup(filter);
        if (!("detail" in own)) learn(own.items);
      }
      // A row picked before the data came shows its preview now.
      if (selected > 0) select(selected);
    })
    .catch(() => undefined);
}

start();
