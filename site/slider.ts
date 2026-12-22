// The front page's recipe slider, drawn by src/web/slider.ts. The row runs by CSS at 30 px a second and
// stops while a card is open: hovered, focused or tapped. An open card shows its details and plays its
// reel, the step photos then the cover; a step photo is fetched only when its frame first shows. With
// reduced motion nothing runs, and ‹ › step the open card's frames. Without script the row scrolls by hand.

import { cookPrompt } from "../src/web/agent-prompt.ts";
import { h } from "./search.ts";
import { copyWithToast } from "./toast.ts";

const pxPerSecond = 30;
const hoverIntent = 250;
const stepFor = 1800;
const coverFor = 3000;

type Frame = { src: string; srcset: string; label: string };
type Open = { card: HTMLElement; frames: Frame[]; at: number; where: HTMLElement; timer?: number; steps?: HTMLElement };

const cardOf = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLElement>(".slider .card") : null);

function toTile(img: HTMLImageElement) {
  img.replaceWith(h("span", { class: "tile", "aria-hidden": "true" }, "# no photo yet"));
}

function frameImg({ src, srcset }: Frame, at: number) {
  return h("img", { class: "frame", "data-at": String(at), src, srcset, sizes: "280px", width: "280", height: "210", alt: "", decoding: "async" });
}

export function startSlider(section: HTMLElement, mcp: string) {
  const track = section.querySelector<HTMLElement>(".track");
  const pause = section.querySelector<HTMLButtonElement>(".pause");
  if (!track || !pause) return;
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  // The repeats carry no reel of their own: they read the first copy's by recipe.
  const reels = new Map<string, Frame[]>();
  for (const card of track.querySelectorAll<HTMLElement>("[data-reel]")) reels.set(card.dataset.id!, JSON.parse(card.dataset.reel!));

  // One copy's width, the distance the row runs before it starts again.
  const cards = track.children;
  const unique = track.querySelectorAll(".card:not([aria-hidden])").length;
  if (cards[unique] instanceof HTMLElement && cards[0] instanceof HTMLElement) {
    const loop = cards[unique].offsetLeft - cards[0].offsetLeft;
    track.style.setProperty("--loop", `${loop}px`);
    track.style.setProperty("--slide", `${loop / pxPerSecond}s`);
  }

  // A cover that failed before this script ran. A zero width alone is not enough: a tiny photo has one at this size.
  for (const img of track.querySelectorAll<HTMLImageElement>(".photo > img")) if (img.complete && img.naturalWidth === 0) img.decode().catch(() => toTile(img));
  track.addEventListener("error", (event) => event.target instanceof HTMLImageElement && !event.target.classList.contains("frame") && toTile(event.target), true);

  let open: Open | undefined;
  const held = () => pause.getAttribute("aria-pressed") === "true";
  const sync = () => section.toggleAttribute("data-paused", held() || open !== undefined);

  function show(at: number) {
    if (!open) return;
    const { card, frames, where } = open;
    open.at = at;
    const photo = card.querySelector(".photo")!;
    // The last frame is the cover, under the step photos.
    if (at < frames.length - 1 && !photo.querySelector(`img.frame[data-at="${at}"]`)) photo.append(frameImg(frames[at]!, at));
    for (const img of photo.querySelectorAll<HTMLImageElement>("img.frame")) img.hidden = img.dataset.at !== String(at);
    const ticks = h("span", { class: "ticks" }, ...frames.map((_, n) => h("i", n === at ? { class: "on" } : {})));
    where.replaceChildren(h("span", {}, `${frames[at]!.label} · ${at + 1}/${frames.length}`), ticks);
  }

  function play(at: number) {
    if (!open) return;
    show(at);
    const last = at === open.frames.length - 1;
    open.timer = window.setTimeout(() => play(last ? 0 : at + 1), last ? coverFor : stepFor);
  }

  function stepper(): HTMLElement {
    const by = (move: number) => () => open && show((open.at + move + open.frames.length) % open.frames.length);
    const back = h("button", { type: "button", class: "back", "aria-label": "previous photo" }, "‹");
    const next = h("button", { type: "button", class: "next", "aria-label": "next photo" }, "›");
    back.addEventListener("click", by(-1));
    next.addEventListener("click", by(1));
    return h("div", { class: "steps" }, back, next);
  }

  function rest() {
    if (!open) return;
    window.clearTimeout(open.timer);
    for (const img of open.card.querySelectorAll<HTMLImageElement>("img.frame")) img.hidden = true;
    open.where.remove();
    open.steps?.remove();
    open.card.classList.remove("active");
    open = undefined;
    sync();
  }

  function activate(card: HTMLElement) {
    if (open?.card === card) return;
    rest();
    const frames = card.querySelector(".photo > img") ? (reels.get(card.dataset.id!) ?? []) : [];
    const where = h("p", { class: "where", "aria-hidden": "true" });
    card.classList.add("active");
    card.append(where);
    open = { card, frames, at: frames.length - 1, where };
    sync();
    if (frames.length === 1) where.textContent = "1 photo";
    else if (frames.length > 1 && reduced) {
      show(frames.length - 1);
      open.steps = stepper();
      card.append(open.steps);
    } else if (frames.length > 1) open.timer = window.setTimeout(() => play(0), hoverIntent);
  }

  pause.addEventListener("click", () => {
    pause.setAttribute("aria-pressed", String(!held()));
    sync();
  });

  track.addEventListener("pointerover", (event) => {
    const card = cardOf(event.target);
    if (event.pointerType === "mouse" && card) activate(card);
  });
  track.addEventListener("pointerout", (event) => {
    if (event.pointerType === "mouse" && open && !open.card.contains(event.relatedTarget as Node | null)) rest();
  });
  track.addEventListener("focusin", (event) => {
    const card = cardOf(event.target);
    if (card) activate(card);
  });
  track.addEventListener("focusout", (event) => open && !open.card.contains(event.relatedTarget as Node | null) && rest());

  // On touch the first tap opens a card and the second, on the same card, follows its link. A tap
  // focuses the link before its click, so the card open before the touch decides.
  let touch = false;
  let openBeforeTouch: HTMLElement | undefined;
  track.addEventListener("pointerdown", (event) => {
    touch = event.pointerType !== "mouse";
    if (touch) openBeforeTouch = open?.card;
  });
  document.addEventListener("keydown", () => (touch = false));
  document.addEventListener("pointerdown", (event) => event.pointerType !== "mouse" && open && !open.card.contains(event.target as Node) && rest());

  track.addEventListener("click", async (event) => {
    const target = event.target as Element;
    const card = cardOf(target);
    if (!card) return;
    const cook = target.closest<HTMLButtonElement>(".cook");
    if (cook) {
      const toast = await copyWithToast(cookPrompt({ id: cook.dataset.id!, title: cook.dataset.title! }, mcp));
      keepClear(card, toast, reduced);
    } else if (touch && target.closest(".photo") && card !== openBeforeTouch) {
      event.preventDefault();
      activate(card);
    }
  });

  document.addEventListener("visibilitychange", () => document.hidden && rest());
  section.classList.add("live");
}

// On a phone the toast spans the bottom of the screen: the page moves up so it never hides the card.
function keepClear(card: HTMLElement, toast: HTMLElement, reduced: boolean) {
  const a = card.getBoundingClientRect();
  const b = toast.getBoundingClientRect();
  const overlaps = a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  if (overlaps) window.scrollBy({ top: a.bottom - b.top + 8, behavior: reduced ? "instant" : "smooth" });
}
