// The search box the /recipes palette and the front page's hero share: suggestions at once, the matches
// once the typing pauses, Tab and the arrows. Its data is /recipes/index.json; the caller owns Enter and Escape.

import { duration } from "../src/web/recipe-text.ts";
import { type IndexRow, type Suggestion, suggest, unfinished, wordAt } from "./suggest.ts";

type Photo = { url: string; alt: string; step: number | null };
export type Item = IndexRow & { by: string | null; cover: { url: string; alt: string } | null; steps: number; ingredients: number; servings: number; step1: string; strip: Photo[] };
export type Index = { total: number; items: Item[] };
type Answer = Index | { detail: string };

const operators = new Set(["AND", "OR", "NOT"]);
const debounceMs = 250;
const maxCounts = 8;

type Child = Node | string | null | undefined | false;
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
  for (const child of children) if (child) el.append(child);
  return el;
}

// --- data: one read per query typed, which also counts the suggestions shown; both kept per string ---

// A 429: the read limit is spent for now. The seconds come from Retry-After, or a minute without it.
export class RateLimited extends Error {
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
export function lookup(query: string, wanted: string[] = []): Promise<Answer> {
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

// Every recipe the unfiltered read holds: what the suggestions offer, read once per page.
let all: Item[] = [];
export const byId = new Map<string, Item>();
export const learn = (items: Item[]) => items.forEach((item) => byId.set(item.id, item));
let loading: Promise<Index | undefined> | undefined;
export function loadAll(): Promise<Index | undefined> {
  loading ??= lookup("")
    .then((answer) => {
      if ("detail" in answer) return undefined;
      all = answer.items;
      learn(all);
      return answer;
    })
    .catch(() => undefined);
  return loading;
}

// --- the box ---

type Options = {
  input: HTMLInputElement;
  list: HTMLElement;
  matches: HTMLElement;
  error: HTMLElement;
  limit: number;
  // Cover thumbnails, where the page's CSP lets the photo host in.
  photos?: boolean;
  // A `>_` button beside each match, which hands the caller its recipe.
  copy?: (item: Item) => void;
};

export type SearchBox = {
  // Suggestions for what the box holds now, then its matches after the pause.
  refresh(): void;
  // Draws matches already held, as the palette does before its first answer.
  draw(index: Index): void;
  // The suggestion the arrows picked, and the first match drawn for what the box holds now.
  picked(): Suggestion | undefined;
  first(): Item | undefined;
};

const complete = (s: Suggestion) => !s.open && !s.insert.endsWith(":") && !operators.has(s.insert);

export function searchBox({ input, list, matches, error, limit, photos = true, copy }: Options): SearchBox {
  let shown: Suggestion[] = [];
  let drawn: Item[] = [];
  let drawnFor = "";
  let highlighted = -1;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let turn = 0;

  function drawSuggestions(typed: string) {
    highlighted = Math.min(highlighted, shown.length - 1);
    list.replaceChildren(
      ...shown.map((s, i) => {
        const lead = s.open ? 0 : Math.min(typed.length, s.label.length);
        const label = h("span", { class: "v" }, lead > 0 && h("em", {}, s.label.slice(0, lead)), s.label.slice(lead));
        const count = counts.get(s.query);
        return h(
          "li",
          { role: "option", id: `${list.id}-${i}`, "aria-selected": String(i === highlighted), class: i === highlighted ? "hi" : "", "data-i": String(i) },
          label,
          h("span", { class: "h" }, s.meaning),
          h("span", { class: "n" }, complete(s) && typeof count === "number" ? String(count) : ""),
        );
      }),
    );
    if (shown.length === 0) list.append(h("li", { class: "none" }, "No suggestion. ↵ applies what you typed."));
    if (highlighted >= 0) input.setAttribute("aria-activedescendant", `${list.id}-${highlighted}`);
    else input.removeAttribute("aria-activedescendant");
  }

  function row(item: Item): HTMLElement {
    const thumb = photos && item.cover ? h("img", { class: "th", src: item.cover.url, alt: "" }) : h("span", { class: "nt", "aria-hidden": "true" }, "--");
    const link = h(
      "a",
      { class: "row", href: `/recipes/${item.id}` },
      thumb,
      h("span", { class: "rt" }, h("b", {}, item.title), h("small", {}, item.level + (item.by ? ` · by ${item.by}` : ""))),
      h("span", { class: "tm" }, duration(item.total_minutes)),
    );
    if (!copy) return link;
    const button = h("button", { type: "button", class: "cook", "aria-label": `Copy a prompt to cook ${item.title}` }, ">_");
    button.addEventListener("click", () => copy(item));
    return h("div", { class: "match" }, link, button);
  }

  // The recipes a half-typed title word names come first: the index's word search wants whole words.
  function draw({ total, items }: Index, text = "") {
    drawnFor = text;
    const named = shown.flatMap((s) => (s.open && byId.has(s.open) ? [byId.get(s.open)!] : []));
    const extra = named.filter((item) => !items.some((other) => other.id === item.id));
    drawn = [...extra, ...items].slice(0, limit);
    const found = total + extra.length;
    matches.replaceChildren(
      h("p", { class: "lbl" }, `── ${found} match${found === 1 ? "" : "es"}`),
      ...(found === 0 ? [h("p", { class: "none" }, "Nothing matches. Ask your assistant to write it, and save it here.")] : drawn.map(row)),
    );
  }

  // The word under the cursor without its leading - + or (: the part a suggestion's label starts with.
  const typedWord = () => wordAt(input.value, input.selectionStart ?? input.value.length).text.replace(/^[-+(]*/, "");

  function refresh() {
    highlighted = -1;
    const text = input.value;
    const cursor = input.selectionStart ?? text.length;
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
      draw(answer, text.trim());
    }
    drawSuggestions(typed);
  }

  function take(at: number) {
    const s = shown[at];
    if (!s) return;
    if (s.open) return location.assign(`/recipes/${s.open}`);
    const text = input.value;
    const word = wordAt(text, input.selectionStart ?? text.length);
    input.value = s.query;
    const end = s.query.length - (text.length - word.end);
    input.setSelectionRange(end, end);
    refresh();
  }

  input.addEventListener("input", refresh);
  input.addEventListener("click", refresh);
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      highlighted = event.key === "ArrowDown" ? Math.min(highlighted + 1, shown.length - 1) : Math.max(highlighted - 1, -1);
      drawSuggestions(typedWord());
    } else if (event.key === "Tab" && shown.length > 0 && !event.shiftKey) {
      event.preventDefault();
      take(highlighted < 0 ? 0 : highlighted);
    }
  });
  list.addEventListener("mousedown", (event) => event.preventDefault());
  list.addEventListener("click", (event) => {
    const option = (event.target as Element).closest<HTMLElement>("[data-i]");
    if (option) take(Number(option.dataset.i));
  });
  // The suggestions come from the whole index, read when the box is first used, not with the page.
  input.addEventListener("focus", () => void loadAll().then(() => document.activeElement === input && refresh()), { once: true });

  return { refresh, draw, picked: () => shown[highlighted], first: () => (drawnFor === input.value.trim() ? drawn[0] : undefined) };
}
