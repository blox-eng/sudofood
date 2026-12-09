// The site's one script: the scale control and the keys of a recipe page. Bundled by scripts/build-site.ts.
import type { Recipe } from "../src/domain/recipe.ts";
import { scale, servingsMessage } from "../src/domain/scale.ts";

function setUpScale(recipe: Recipe) {
  const input = document.querySelector<HTMLInputElement>("#serves")!;
  const message = document.querySelector<HTMLElement>(".scale-message")!;
  const show = (selector: string, grams: number | null) => {
    for (const node of document.querySelectorAll<HTMLElement>(selector)) node.textContent = `${grams} g`;
  };

  const update = () => {
    const serves = Number(input.value);
    if (input.value === "" || !Number.isInteger(serves) || serves < 1 || serves > 100) {
      message.textContent = servingsMessage;
      return;
    }
    message.textContent = "";
    for (const ingredient of scale(recipe, serves).ingredients) {
      show(`[data-ingredient="${ingredient.id}"] .grams, [data-use="${ingredient.id}"]`, ingredient.grams);
      const pct = document.querySelector(`[data-ingredient="${ingredient.id}"] .pct`);
      if (pct) pct.textContent = `${ingredient.pct}%`;
      for (const swap of ingredient.swaps) show(`[data-swap="${ingredient.id}/${swap.id}"] .grams`, swap.grams);
    }
  };

  input.addEventListener("input", update);
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-scale]")) {
    button.addEventListener("click", () => {
      const next = Math.round(Number(input.value) * Number(button.dataset.scale));
      input.value = String(Math.min(100, Math.max(1, next)));
      update();
    });
  }
  return () => {
    input.focus();
    input.select();
  };
}

// Single-key shortcuts can be switched off (WCAG 2.1.4), and the choice is kept where storage works.
const keysOff = "sudofood-keys-off";

function setUpKeys(focusScale: () => void) {
  const toggle = document.querySelector<HTMLButtonElement>('[data-key="toggle"]')!;
  try {
    if (localStorage.getItem(keysOff)) toggle.setAttribute("aria-pressed", "false");
  } catch {}
  toggle.addEventListener("click", () => {
    const on = toggle.getAttribute("aria-pressed") !== "true";
    toggle.setAttribute("aria-pressed", String(on));
    try {
      if (on) localStorage.removeItem(keysOff);
      else localStorage.setItem(keysOff, "1");
    } catch {}
  });

  const steps = [...document.querySelectorAll<HTMLElement>(".step")];
  const debug = document.querySelector<HTMLDetailsElement>("#debug")!;

  const nextStep = () => {
    const current = steps.findIndex((step) => step.getAttribute("aria-current") === "step");
    const next = steps[Math.min(current + 1, steps.length - 1)];
    if (!next) return;
    steps[current]?.removeAttribute("aria-current");
    next.setAttribute("aria-current", "step");
    next.focus();
    next.scrollIntoView({ block: "center" });
  };
  const openDebug = () => {
    debug.open = true;
    debug.querySelector("summary")!.focus();
    debug.scrollIntoView({ block: "start" });
  };

  document.querySelector('[data-key="next"]')!.addEventListener("click", nextStep);
  document.querySelector('[data-key="scale"]')!.addEventListener("click", focusScale);
  document.querySelector('[data-key="debug"]')!.addEventListener("click", (event) => {
    event.preventDefault();
    openDebug();
  });

  const keys: Record<string, (() => void) | undefined> = {
    Enter: nextStep,
    s: focusScale,
    d: openDebug,
    // q leaves the recipe, so it asks first.
    q: () => confirm("Leave this recipe and order pizza?") && location.assign("/order-pizza"),
  };
  document.addEventListener("keydown", (event) => {
    if (toggle.getAttribute("aria-pressed") !== "true") return;
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement;
    // Typing, and Enter on a link or a button, keep their own meaning.
    if (target.closest("input, textarea, select, [contenteditable]")) return;
    if (event.key === "Enter" && target.closest("a, button, summary")) return;
    const action = keys[event.key];
    if (!action) return;
    event.preventDefault();
    action();
  });
}

// The recipe page carries only the fields scale() reads: servings, the main ingredient and the weights.
const data = document.querySelector<HTMLElement>("[data-weights]")?.dataset.weights;
if (data) setUpKeys(setUpScale(JSON.parse(atob(data)) as Recipe));
