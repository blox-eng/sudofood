// The front page's one script: the dish, the typed hero line, the hero's search box and the recipe slider. Bundled by
// scripts/build-site.ts into assets/home.js.

import { cookPrompt } from "../src/web/agent-prompt.ts";
import { SANDWICH, startHero, startMantra } from "./hero.ts";
import { findKey } from "./keys.ts";
import { h, searchBox } from "./search.ts";
import { startSlider } from "./slider.ts";
import { copyWithToast } from "./toast.ts";

const shownMatches = 5;

// The palette's search box, mounted in the page: its list opens under the chips while the box holds a
// query, and the sandwich phrase keeps it shut. ↵ opens the first match; without one, or without
// script, the form applies the query on /recipes. ⌘F or Ctrl F comes here, and again is the browser's.
function startFind(form: HTMLFormElement, input: HTMLInputElement, mcp: string) {
  const error = h("p", { class: "err", id: "find-err", "aria-live": "polite" });
  const list = h("ul", { class: "sug", id: "find-sug", role: "listbox", "aria-label": "Suggestions" });
  const matches = h("div", { class: "res", "aria-live": "polite" });
  const drop = h("div", { class: "find-drop", hidden: "" }, error, list, matches);
  form.append(drop);
  input.setAttribute("aria-controls", "find-sug");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-describedby", "find-err");

  // The CSP lets only this site's photos in, and the index names the photo host's originals.
  const box = searchBox({ input, list, matches, error, limit: shownMatches, photos: false, copy: (item) => void copyWithToast(cookPrompt(item.id, mcp)) });
  const query = () => input.value.trim();
  const show = () => (drop.hidden = !query() || query().toLowerCase() === SANDWICH);

  input.addEventListener("input", show);
  input.addEventListener("focus", show);
  input.addEventListener("keydown", (event) => event.key === "Escape" && (drop.hidden = true));
  form.addEventListener("focusout", (event) => !form.contains(event.relatedTarget as Node | null) && (drop.hidden = true));

  for (const chip of form.querySelectorAll<HTMLButtonElement>("[data-term]")) {
    chip.addEventListener("click", () => {
      const term = chip.dataset.term!;
      if (!query().includes(term)) input.value = query() ? `${query()} AND ${term}` : term;
      input.focus();
      box.refresh();
      show();
    });
  }

  form.addEventListener("submit", (event) => {
    const picked = box.picked();
    const recipe = picked ? picked.open : box.first()?.id;
    if (recipe) {
      event.preventDefault();
      location.assign(`/recipes/${recipe}`);
    } else if (picked) input.value = picked.query;
  });

  document.addEventListener("keydown", (event) => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== "f" || document.activeElement === input) return;
    event.preventDefault();
    input.focus();
  });
}

const figure = document.querySelector<HTMLElement>(".hero-figure");
const find = document.querySelector<HTMLInputElement>("#find");
if (figure) startHero(figure, find);
const mantra = document.querySelector<HTMLElement>(".mantra");
if (mantra) startMantra(mantra);
const hint = document.querySelector<HTMLElement>(".find-key");
if (hint) hint.textContent = findKey;
const landing = document.querySelector<HTMLElement>(".landing");
if (find?.form && landing?.dataset.mcp) startFind(find.form, find, landing.dataset.mcp);
const slider = document.querySelector<HTMLElement>(".slider");
if (slider && landing?.dataset.mcp) startSlider(slider, landing.dataset.mcp);
