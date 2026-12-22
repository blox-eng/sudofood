// The landing page's hero: the brick dish and the typed hero line. site/home.ts starts them.

import { cycle, type Dish, dishLabel, dishSvg } from "./dishes.ts";
import { mantras } from "./mantras.ts";

export const SANDWICH = "sudo make me a sandwich";

// The page shows the burger. A click builds the next dish in the cycle; the sandwich phrase in the search
// box builds the sandwich, and the dish before comes back when the phrase leaves the box. The slabs
// drop by CSS, once per dish.
export function startHero(figure: HTMLElement, find: HTMLInputElement | null) {
  const button = figure.querySelector<HTMLButtonElement>(".dish")!;
  let index = 0;
  let sandwich = false;

  const show = (name: Dish) => {
    figure.dataset.dish = name;
    button.setAttribute("aria-label", dishLabel(name));
    button.innerHTML = dishSvg(name);
  };

  button.addEventListener("click", () => {
    sandwich = false;
    index = (index + 1) % cycle.length;
    show(cycle[index]!);
  });
  find?.addEventListener("input", () => {
    const asked = find.value.trim().toLowerCase() === SANDWICH;
    if (asked === sandwich) return;
    sandwich = asked;
    show(asked ? "sandwich" : cycle[index]!);
  });
}

// Milliseconds: the first line's stay, an erased key, the range of a typed key, and the wait while
// hidden. The erasing and the typing take under 5 s together, so the line needs no stop control
// (WCAG 2.2.2).
const LINE_HOLD = 5000;
const ERASE_KEY = 18;
const [KEY_MIN, KEY_MAX] = [40, 80];
const IDLE = 250;

// The markup shows the first line in full. After the hold it is erased and a random other line is
// typed, one key at a time, once; then it stays. Reduced motion shows the whole line at once. A screen
// reader reads the whole line from the hidden span; the typed half is aria-hidden, so the line is never
// read a letter at a time.
export function startMantra(mantra: HTMLElement) {
  const spoken = mantra.querySelector<HTMLElement>(".sr-only")!;
  const typed = mantra.querySelector<HTMLElement>(".typed")!;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  if (reduce.matches) return;
  let line = spoken.textContent!;
  let length = line.length;
  let erasing = true;

  const later = (ms: number) => window.setTimeout(tick, ms);
  const key = () => KEY_MIN + Math.random() * (KEY_MAX - KEY_MIN);

  function tick() {
    if (reduce.matches) return void (typed.textContent = line);
    if (document.hidden) return later(IDLE);
    if (erasing && length > 0) {
      typed.textContent = line.slice(0, --length);
      return later(ERASE_KEY);
    }
    if (erasing) {
      const others = mantras.filter((other) => other !== line);
      line = others[Math.floor(Math.random() * others.length)]!;
      spoken.textContent = line;
      erasing = false;
      return later(key());
    }
    typed.textContent = line.slice(0, ++length);
    if (length < line.length) later(key());
  }

  later(LINE_HOLD);
}
