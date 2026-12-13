// The landing page: the brick hero of docs/design/hero-reference.html, the typed hero line, the address
// and Quick start copy buttons, the site's totals, the assistant tabs and the assistant line's pause button. Bundled by
// scripts/build-site.ts into assets/hero.js.

import { mantras } from "./mantras.ts";

type Mask = (x: number, y: number) => boolean;
// A layer is a name, a colour, a height in cells, the cells it covers on a 7x7 grid, and a brick size
// (under 1 is a small piece).
type Layer = [name: string, colour: string, height: number, mask: Mask, size?: number];
type Piece = { x: number; y: number; z: number; hz: number; s: number; rgb: number[]; delay: number };

const C = 3;
const d2 = (x: number, y: number) => Math.hypot(x - C, y - C);
const disc = (r: number): Mask => (x, y) => d2(x, y) <= r;
const ring = (a: number, b: number): Mask => (x, y) => d2(x, y) > a && d2(x, y) <= b;
const square = (r: number): Mask => (x, y) => Math.abs(x - C) <= r && Math.abs(y - C) <= r;
const at = (cells: [number, number][]): Mask => (x, y) => cells.some(([i, j]) => i === x && j === y);

const plate: Layer = ["plate", "#cfcabd", 0.16, disc(3.4)];
const dishes: Record<string, Layer[]> = {
  burger: [
    plate,
    ["bun_bottom", "#d9a05b", 0.42, disc(2.3)],
    ["patty", "#5a3523", 0.4, disc(2.5)],
    ["cheese", "#f2c14e", 0.1, square(2)],
    ["lettuce", "#7fbf4a", 0.12, disc(2.5)],
    ["tomato", "#d9473a", 0.12, disc(2.1)],
    ["bun_top", "#d9a05b", 0.5, disc(2.3)],
    ["bun_dome", "#e0ad6a", 0.34, disc(1.5)],
    ["sesame", "#f4ecd8", 0.08, at([[2, 3], [3, 2], [4, 3], [3, 4]]), 0.4],
  ],
  steak: [
    plate,
    ["potatoes", "#e6b65a", 0.4, at([[1, 2], [1, 3], [2, 1], [5, 3], [5, 4], [4, 5]]), 0.7],
    ["green_beans", "#6fae4a", 0.18, at([[1, 4], [2, 5], [3, 5], [5, 2], [4, 1]]), 0.8],
    ["steak", "#7a3b2a", 0.46, (x, y) => x >= 2 && x <= 4 && y >= 2 && y <= 4 && !(x === 4 && y === 4)],
    ["sear", "#4a2418", 0.06, at([[2, 3], [3, 2], [3, 3], [3, 4], [4, 3]])],
    ["herb_butter", "#f2d675", 0.16, at([[3, 3]]), 0.6],
  ],
  pizza: [
    plate,
    ["dough", "#e8c48a", 0.16, disc(3.0)],
    ["crust", "#c98d4a", 0.14, ring(2.4, 3.0)],
    ["tomato_sauce", "#c8382b", 0.05, disc(2.4)],
    ["mozzarella", "#f3e6b5", 0.06, (x, y) => d2(x, y) <= 2.3 && (x * 7 + y * 3) % 4 !== 0],
    ["pepperoni", "#a3262a", 0.08, at([[2, 2], [4, 2], [3, 3], [2, 4], [4, 4]]), 0.72],
    ["basil", "#4f9a3c", 0.06, at([[3, 2], [2, 3], [4, 4]]), 0.5],
  ],
  spaghetti: [
    plate,
    ["spaghetti", "#f0d78c", 0.3, disc(2.4)],
    ["spaghetti", "#f3dc95", 0.3, disc(1.7)],
    ["spaghetti", "#f6e2a2", 0.3, disc(1.0)],
    ["ragu", "#c8382b", 0.12, disc(1.3)],
    ["meatballs", "#6b3b2a", 0.5, at([[2, 3], [3, 2], [4, 4]]), 0.62],
    ["parmigiano", "#f4f1ea", 0.06, at([[3, 3], [2, 2], [4, 3]]), 0.4],
  ],
};

// Milliseconds: between bricks of a layer, a brick's fall, between layers, and the finished dish's
// stay before the next one builds.
const STAGGER = 16;
const FALL = 480;
const GAP = 240;
const HOLD = 3000;
// The empty margin around a finished dish, as a share of the canvas width.
const MARGIN = 0.04;

const hex = (colour: string) => {
  const n = parseInt(colour.slice(1), 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
};
const shade = (rgb: number[], k: number) => `rgb(${rgb.map((v) => Math.round(Math.min(255, v * k))).join(",")})`;
// Isometric projection in cells: one cell is T pixels wide on screen.
const project = (x: number, y: number, z: number): [number, number] => [x - y, (x + y - 7) * 0.5 - z];

function startHero(figure: HTMLElement) {
  const canvas = figure.querySelector("canvas")!;
  const ctx = canvas.getContext("2d")!;
  const says = figure.querySelector<HTMLElement>(".says b")!;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  const names = Object.keys(dishes);

  let dish = 0;
  let pieces: Piece[] = [];
  let end = 0;
  // Milliseconds into the current dish's build, and when that build started on the frame clock.
  let elapsed = 0;
  let start: number | null = null;
  let landed = false;
  // The pending animation frame and the timer before the next dish; 0 when none.
  let request = 0;
  let hold = 0;
  let paused = false;
  let visible = true;
  // The finished dish's extent in cells, which frames it.
  let bounds = { left: 0, right: 0, top: 0, bottom: 0 };
  let width = 0;
  let height = 0;
  let cell = 0;
  let ratio = 1;

  function build(index: number) {
    const name = names[index]!;
    const top = new Map<string, number>();
    pieces = [];
    let t = 0;
    for (const [, colour, hz, mask, s = 1] of dishes[name]!) {
      const cells: [number, number][] = [];
      for (let k = 0; k <= 12; k++) for (let x = 0; x < 7; x++) if (k - x >= 0 && k - x < 7 && mask(x, k - x)) cells.push([x, k - x]);
      cells.forEach(([x, y], n) => {
        const z = top.get(`${x},${y}`) ?? 0;
        pieces.push({ x, y, z, hz, s, rgb: hex(colour), delay: t + n * STAGGER });
        top.set(`${x},${y}`, z + hz);
      });
      t += Math.max(GAP, cells.length * STAGGER);
    }
    end = t + FALL;

    bounds = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity };
    for (const piece of pieces) {
      const o = (1 - piece.s) / 2;
      const [x0, y0, x1, y1] = [piece.x + o, piece.y + o, piece.x + o + piece.s, piece.y + o + piece.s];
      bounds.left = Math.min(bounds.left, x0 - y1);
      bounds.right = Math.max(bounds.right, x1 - y0);
      bounds.top = Math.min(bounds.top, project(x0, y0, piece.z + piece.hz)[1]);
      bounds.bottom = Math.max(bounds.bottom, project(x1, y1, piece.z)[1]);
    }

    says.textContent = `cook me ${name === "spaghetti" ? name : `a ${name}`} with sudo.food`;
    delete figure.dataset.served;
    elapsed = 0;
    landed = false;
    fit();
    play();
  }

  // The canvas is as tall as the dish it shows, so a flat pizza sits as centred as a tall burger.
  function fit() {
    width = canvas.getBoundingClientRect().width;
    if (!width) return;
    cell = (width * (1 - 2 * MARGIN)) / (bounds.right - bounds.left);
    height = Math.round((bounds.bottom - bounds.top) * cell + 2 * MARGIN * width);
    canvas.style.height = `${height}px`;
    ratio = Math.min(devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }

  function polygon(points: [number, number][], fill: string) {
    ctx.beginPath();
    ctx.moveTo(points[0]![0] * cell, points[0]![1] * cell);
    for (const [x, y] of points.slice(1)) ctx.lineTo(x * cell, y * cell);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = "#0f1110";
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  function brick(piece: Piece, z: number, hz: number, alpha: number) {
    const o = (1 - piece.s) / 2;
    const [x0, y0, x1, y1, top] = [piece.x + o, piece.y + o, piece.x + o + piece.s, piece.y + o + piece.s, z + hz];
    ctx.globalAlpha = alpha;
    polygon([project(x0, y1, z), project(x1, y1, z), project(x1, y1, top), project(x0, y1, top)], shade(piece.rgb, 0.74));
    polygon([project(x1, y0, z), project(x1, y1, z), project(x1, y1, top), project(x1, y0, top)], shade(piece.rgb, 0.56));
    polygon([project(x0, y0, top), project(x1, y0, top), project(x1, y1, top), project(x0, y1, top)], shade(piece.rgb, 1.08));
    ctx.globalAlpha = 1;
  }

  // Draws the dish at t milliseconds into its build; a still dish is the finished one.
  function draw(t: number, still: boolean) {
    if (!width) return;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.save();
    ctx.translate(width / 2 - ((bounds.left + bounds.right) / 2) * cell, height / 2 - ((bounds.top + bounds.bottom) / 2) * cell);
    const items = pieces
      .map((piece) => {
        const p = still ? 1 : Math.max(0, Math.min(1, (t - piece.delay) / FALL));
        const landed = t - piece.delay - FALL;
        const squash = !still && landed >= 0 && landed < 160 ? 1 - 0.25 * (1 - landed / 160) : 1;
        return { piece, z: piece.z + (1 - p * p) * 9, hz: piece.hz * squash, alpha: Math.min(1, p * 2) };
      })
      .filter((item) => item.alpha > 0.01)
      .sort((m, n) => m.piece.x + m.piece.y - (n.piece.x + n.piece.y) || m.piece.z - n.piece.z);
    for (const item of items) brick(item.piece, item.z, item.hz, item.alpha);
    ctx.restore();

    if (still || t >= end) figure.dataset.served = "true";
  }

  function stop() {
    cancelAnimationFrame(request);
    clearTimeout(hold);
    request = 0;
    hold = 0;
    start = null;
  }

  // Frames are asked for only while a dish builds on screen and unpaused. A landed dish waits for the
  // next on a timer, and under reduced motion each dish is drawn once, finished.
  function play() {
    stop();
    if (reduce.matches) return draw(0, true);
    if (paused) {
      // A dish picked while paused shows finished.
      if (elapsed === 0) {
        landed = true;
        draw(0, true);
      }
      return;
    }
    if (!visible) return;
    if (!landed) request = requestAnimationFrame(tick);
    else if (dish < names.length - 1) hold = window.setTimeout(next, HOLD);
  }

  function tick(now: number) {
    request = 0;
    start ??= now - elapsed;
    elapsed = now - start;
    draw(elapsed, false);
    if (elapsed > end + 200) {
      landed = true;
      play();
      return;
    }
    request = requestAnimationFrame(tick);
  }

  function next() {
    hold = 0;
    dish += 1;
    build(dish);
  }

  const pause = figure.querySelector<HTMLButtonElement>(".hero-pause")!;
  pause.addEventListener("click", () => {
    paused = !paused;
    pause.setAttribute("aria-pressed", String(paused));
    play();
  });
  reduce.addEventListener("change", () => build(dish));
  new IntersectionObserver(([entry]) => {
    visible = entry!.isIntersecting;
    play();
  }).observe(canvas);
  new ResizeObserver(() => {
    if (canvas.getBoundingClientRect().width === width) return;
    fit();
    if (!request) draw(landed ? 0 : elapsed, landed || reduce.matches);
  }).observe(canvas);

  build(dish);
}

// Milliseconds: a typed line's stay, an erased key, the range of a typed key, and the wait while
// hidden or paused. Timers, not animation frames, so the hero asks for no frame while a dish holds.
const LINE_HOLD = 5000;
const ERASE_KEY = 18;
const [KEY_MIN, KEY_MAX] = [55, 115];
const IDLE = 250;

// The markup shows the first line in full. After the hold it is erased and a random other line is
// typed, one key at a time. A screen reader reads the whole line from the hidden span; the typed
// half is aria-hidden, so the line is never read a letter at a time.
function startMantra(mantra: HTMLElement, isPaused: () => boolean) {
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
    if (document.hidden || isPaused() || reduce.matches) return later(IDLE);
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
    if (length < line.length) return later(key());
    erasing = true;
    return later(LINE_HOLD);
  }

  later(LINE_HOLD);
}

// True when the clipboard took the text; false when it is blocked or missing.
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

const blockedMessage = "Press Ctrl+C or ⌘C to copy";

// Cleared first, so a screen reader announces a second copy too. A blocked copy's message also shows.
function announce(status: HTMLElement, message: string, blocked: boolean) {
  status.textContent = "";
  status.classList.toggle("sr-only", !blocked);
  setTimeout(() => (status.textContent = message), 100);
}

// A copy button turns green with "✓ copied" for a while, then reads as before. Every click resets it
// first, so a blocked copy right after a success never reads "✓ copied".
function copied(button: HTMLButtonElement, ms: number) {
  const label = button.textContent!;
  let timer = 0;
  const reset = () => {
    clearTimeout(timer);
    button.textContent = label;
    button.classList.remove("copied");
  };
  const done = () => {
    button.textContent = "✓ copied";
    button.classList.add("copied");
    timer = window.setTimeout(reset, ms);
  };
  return { reset, done };
}

function startAddressCopy(box: HTMLElement) {
  const text = box.querySelector<HTMLElement>("[data-copy-text]")!;
  const status = box.querySelector<HTMLElement>("[role=status]")!;
  const button = box.querySelector("button")!;
  const { reset, done } = copied(button, 2500);
  button.addEventListener("click", async () => {
    reset();
    if (await copyText(text.textContent!)) {
      done();
      announce(status, "Copied", false);
    } else {
      getSelection()?.selectAllChildren(text);
      announce(status, blockedMessage, true);
    }
  });
}

// Milliseconds: per typed character, between lines, and the toast's stay.
const TYPE = 8;
const LINE = 120;
const TOAST = 5000;
const quickStartLines = ["$ sudo food quick-start", "[sudo] password for chef: ********"];

function startPromptCopy(button: HTMLButtonElement, toast: HTMLElement) {
  const prompt = button.dataset.prompt!;
  const hero = button.parentElement!;
  const box = hero.querySelector<HTMLTextAreaElement>(".prompt-box")!;
  const status = hero.querySelector<HTMLElement>(".prompt-status")!;
  const lines = toast.querySelector<HTMLElement>(".toast-lines")!;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  const { reset, done } = copied(button, TOAST);
  let timers: number[] = [];

  function show(texts: string[]) {
    timers.forEach(clearTimeout);
    timers = [];
    lines.replaceChildren();
    toast.hidden = false;
    timers.push(window.setTimeout(() => (toast.hidden = true), TOAST));
    if (reduce.matches) {
      for (const text of texts) lines.append(line(text));
      return;
    }
    let at = 0;
    for (const text of texts) {
      const node = line("");
      timers.push(window.setTimeout(() => lines.append(node), at));
      for (let i = 1; i <= text.length; i++) timers.push(window.setTimeout(() => (node.textContent = text.slice(0, i)), at + i * TYPE));
      at += text.length * TYPE + LINE;
    }
  }

  function line(text: string) {
    const node = document.createElement("div");
    node.className = "toast-line";
    node.textContent = text;
    return node;
  }

  button.hidden = false;
  button.addEventListener("click", async () => {
    reset();
    if (await copyText(prompt)) {
      box.hidden = true;
      done();
      show([...quickStartLines, "✓ copied. paste it into your assistant."]);
      announce(status, "Copied. Paste it into your assistant.", false);
    } else {
      show([...quickStartLines, "clipboard: permission denied", "✗ press Ctrl+C or ⌘C, then paste it into your assistant."]);
      box.value = prompt;
      box.hidden = false;
      box.focus();
      box.select();
      announce(status, blockedMessage, true);
    }
  });
}

type Stats = { since: string | null; chefs: number; recipes: number; cooking: number; done: number; kitchens: number; per_hour: number[] };

const DAY = 86_400_000;
const two = (n: number) => String(n).padStart(2, "0");
const clockText = (now: Date) => `${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}`;

// Only an answer with every number in place shows: the block never makes one up.
function readStats(value: unknown): Stats | undefined {
  const s = value as Stats;
  const counts = [s?.chefs, s?.recipes, s?.cooking, s?.done, s?.kitchens];
  if (!counts.every(Number.isInteger) || !Array.isArray(s.per_hour) || s.per_hour.length !== 3) return undefined;
  if (!s.per_hour.every(Number.isFinite) || (s.since !== null && Number.isNaN(Date.parse(`${s.since}T00:00:00Z`)))) return undefined;
  return s;
}

const bold = (value: string | number) => Object.assign(document.createElement("b"), { textContent: String(value) });

function statsLine(...parts: (string | Node)[]) {
  const line = document.createElement("div");
  line.className = "stats-line";
  line.append(...parts);
  return line;
}

// The site's totals under Quick start, like the header of top. Asked for once; the clock ticks on the
// second, and under reduced motion it shows the time the page loaded. A failed answer leaves it hidden.
async function startStats(block: HTMLElement) {
  let stats: Stats | undefined;
  try {
    const res = await fetch("/stats.json");
    stats = res.ok ? readStats(await res.json()) : undefined;
  } catch {
    return;
  }
  if (!stats) return;

  const now = new Date();
  // With no account yet, since is null: up 0 days.
  const days = stats.since === null ? 0 : Math.max(0, Math.floor((now.getTime() - Date.parse(`${stats.since}T00:00:00Z`)) / DAY));
  const [hour, day, week] = stats.per_hour.map((n) => bold(n.toFixed(2)));
  const clock = document.createElement("span");
  clock.textContent = clockText(now);
  block.replaceChildren(
    statsLine("top - ", clock, " up ", bold(days), days === 1 ? " day, " : " days, ", bold(stats.chefs), " chefs, load average: ", hour!, ", ", day!, ", ", week!),
    statsLine("Recipes: ", bold(stats.recipes), " published · Cooks: ", bold(stats.cooking), " cooking, ", bold(stats.done), " done · Kitchens: ", bold(stats.kitchens)),
  );
  block.hidden = false;

  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  const tick = () => {
    if (reduce.matches) return;
    clock.textContent = clockText(new Date());
    window.setTimeout(tick, 1000 - (Date.now() % 1000));
  };
  if (!reduce.matches) window.setTimeout(tick, 1000 - (Date.now() % 1000));
}

// The WAI-ARIA tabs pattern with automatic activation. In markup the tablist is hidden and every panel
// shows under its own heading; the script shows the tablist, drops the headings and hides all panels
// but the selected one.
function startTabs(list: HTMLElement) {
  const tabs = [...list.querySelectorAll<HTMLButtonElement>("[role=tab]")];
  const panel = (tab: HTMLElement) => document.getElementById(tab.getAttribute("aria-controls")!)!;

  function select(chosen: HTMLButtonElement, focus: boolean) {
    for (const tab of tabs) {
      const on = tab === chosen;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
      panel(tab).hidden = !on;
    }
    if (focus) chosen.focus();
  }

  const keys: Record<string, (i: number) => number> = {
    ArrowRight: (i) => (i + 1) % tabs.length,
    ArrowLeft: (i) => (i - 1 + tabs.length) % tabs.length,
    Home: () => 0,
    End: () => tabs.length - 1,
  };
  list.addEventListener("keydown", (event) => {
    const move = keys[event.key];
    const index = tabs.indexOf(event.target as HTMLButtonElement);
    if (!move || index < 0) return;
    event.preventDefault();
    select(tabs[move(index)]!, true);
  });
  for (const tab of tabs) tab.addEventListener("click", () => select(tab, false));
  for (const tab of tabs) panel(tab).querySelector<HTMLElement>(".vendor-title")!.hidden = true;
  list.hidden = false;
  select(tabs.find((tab) => tab.getAttribute("aria-selected") === "true") ?? tabs[0]!, false);
}

function startAssistantLine(line: HTMLElement) {
  const pause = line.querySelector("button")!;
  pause.addEventListener("click", () => {
    const paused = pause.getAttribute("aria-pressed") !== "true";
    pause.setAttribute("aria-pressed", String(paused));
    line.classList.toggle("paused", paused);
  });
}

const figure = document.querySelector<HTMLElement>(".hero-figure");
if (figure) startHero(figure);
const mantra = document.querySelector<HTMLElement>(".mantra");
const pauses = [...document.querySelectorAll(".hero-pause, .assistants-pause")];
const paused = () => pauses.some((pause) => pause.getAttribute("aria-pressed") === "true");
if (mantra) {
  startMantra(mantra, paused);
}
const copy = document.querySelector<HTMLElement>("[data-copy]");
if (copy) startAddressCopy(copy);
const quickStart = document.querySelector<HTMLButtonElement>(".quick-start");
const toast = document.querySelector<HTMLElement>(".toast");
if (quickStart && toast) startPromptCopy(quickStart, toast);
const stats = document.querySelector<HTMLElement>("section.stats");
if (stats) void startStats(stats);
const tabs = document.querySelector<HTMLElement>("[role=tablist]");
if (tabs) startTabs(tabs);
const line = document.querySelector<HTMLElement>(".assistants");
if (line) startAssistantLine(line);
// The cursor stops blinking too: a paused line holds still (WCAG 2.2.2). Set up last, so each pause
// button's own handler has toggled aria-pressed before this one reads it.
if (mantra) for (const pause of pauses) pause.addEventListener("click", () => mantra.classList.toggle("paused", paused()));
