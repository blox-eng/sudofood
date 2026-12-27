// The front page's recipe slider, drawn by src/web/slider.ts. The row runs at 30 px a second: by CSS, or
// on a touch screen by scrolling, so a finger can swipe it. It stops while a card is open: hovered,
// focused or tapped. An open card shows its details and plays its reel, the step photos then the cover;
// a step photo is fetched only when its frame first shows. With reduced motion nothing runs, and ‹ ›
// step the open card's frames. Without script the row scrolls by hand.

import { cookPrompt } from "../src/web/agent-prompt.ts";
import { h } from "./search.ts";
import { copyWithToast } from "./toast.ts";

const pxPerSecond = 30;
const restAfterTouch = 2000;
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
  const loop = cards[unique] instanceof HTMLElement && cards[0] instanceof HTMLElement ? cards[unique].offsetLeft - cards[0].offsetLeft : 0;
  if (loop > 0) {
    track.style.setProperty("--loop", `${loop}px`);
    track.style.setProperty("--slide", `${loop / pxPerSecond}s`);
    if (!reduced && window.matchMedia("(hover: none)").matches) runByScroll(section, track, loop);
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
      const toast = await copyWithToast(cookPrompt(cook.dataset.id!, mcp));
      keepClear(card, toast, reduced);
    } else if (touch && target.closest(".photo") && card !== openBeforeTouch) {
      event.preventDefault();
      activate(card);
    }
  });

  document.addEventListener("visibilitychange", () => document.hidden && rest());
  section.classList.add("live");
}

// A touch screen has no hover, and a finger swipes: there the row is a scroller that this moves, not
// the CSS animation. A touch or a swipe stops it for restAfterTouch; an open card stops it too.
function runByScroll(section: HTMLElement, track: HTMLElement, loop: number) {
  section.setAttribute("data-scroll", "");
  // scrollLeft rounds to whole pixels; pos keeps the fraction, and a gap over 2 px is the finger's.
  let pos = track.scrollLeft;
  let last = performance.now();
  let restUntil = 0;
  const hold = () => (restUntil = performance.now() + restAfterTouch);
  track.addEventListener("touchstart", hold, { passive: true });
  track.addEventListener("touchmove", hold, { passive: true });
  track.addEventListener(
    "scroll",
    () => {
      if (Math.abs(track.scrollLeft - pos) <= 2) return;
      pos = track.scrollLeft;
      hold();
    },
    { passive: true },
  );
  const tick = (now: number) => {
    const elapsed = Math.min(now - last, 100);
    last = now;
    if (now >= restUntil && !section.hasAttribute("data-paused")) {
      pos += (pxPerSecond * elapsed) / 1000;
      // Past one copy the row starts again; swiped back to the start, it moves on a copy.
      if (pos >= loop) pos -= loop;
      if (pos <= 0) pos += loop;
      track.scrollLeft = pos;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

// On a phone the toast spans the bottom of the screen: the page moves up so it never hides the card.
function keepClear(card: HTMLElement, toast: HTMLElement, reduced: boolean) {
  const a = card.getBoundingClientRect();
  const b = toast.getBoundingClientRect();
  const overlaps = a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  if (overlaps) window.scrollBy({ top: a.bottom - b.top + 8, behavior: reduced ? "instant" : "smooth" });
}
