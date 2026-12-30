// A recipe page's keys and controls: esc goes back to the list it came from, or to /recipes (an esc that
// closes the header menu only closes it); h and l
// move along the photo strip; − and + change the servings and every gram with them; its author adds photos (step-photos.ts).
import { forDisplay } from "../src/domain/scale.ts";
import "./menu.ts";
import "./step-photos.ts";

const strip = [...document.querySelectorAll<HTMLAnchorElement>(".strip a")];
const shown = document.querySelector<HTMLImageElement>(".shown img");
let current = 0;

function show(n: number) {
  const link = strip[n];
  const thumb = link?.querySelector("img");
  if (!link || !thumb || !shown) return;
  strip[current]!.removeAttribute("aria-current");
  link.setAttribute("aria-current", "true");
  shown.setAttribute("src", thumb.getAttribute("src")!);
  shown.alt = thumb.alt;
  link.scrollIntoView({ block: "nearest", inline: "nearest" });
  current = n;
}

strip.forEach((link, n) =>
  link.addEventListener("click", (event) => {
    if (!shown) return;
    event.preventDefault();
    show(n);
  }),
);

// The same weights as the API's scaledIngredients, base grams × servings ÷ base servings, shown as
// src/domain/scale.ts's forDisplay rounds them.
const servingsLabel = document.querySelector<HTMLElement>(".servings[data-servings]");
const base = Number(servingsLabel?.dataset.servings);
const grams = [...document.querySelectorAll<HTMLElement>("[data-grams]")];
let servings = base;

function serve(next: number) {
  if (!servingsLabel || next < 1 || next > 100) return;
  servings = next;
  servingsLabel.textContent = `${servings} serving${servings === 1 ? "" : "s"}`;
  for (const line of grams) line.textContent = String(forDisplay((Number(line.dataset.grams) * servings) / base));
}

if (servingsLabel && base > 0) {
  for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-add]")) {
    button.hidden = false;
    button.addEventListener("click", () => serve(servings + Number(button.dataset.add)));
  }
}

document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
  if ((event.target as Element | null)?.closest?.("input, textarea, select")) return;
  if (event.key === "h") return show(current - 1);
  if (event.key === "l") return show(current + 1);
  if (event.key !== "Escape") return;
  const from = document.referrer ? new URL(document.referrer) : null;
  if (from?.origin === location.origin && from.pathname === "/recipes") history.back();
  else location.assign("/recipes");
});
