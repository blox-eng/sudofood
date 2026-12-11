// The landing page: the brick hero of docs/design/hero-reference.html, the copy box and the assistant
// line's pause button. Bundled by scripts/build-site.ts into assets/hero.js.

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
  const lines = document.querySelector<HTMLElement>(".build-log .lines")!;
  const title = document.querySelector<HTMLElement>(".build-log-title")!;
  const tabs = [...document.querySelectorAll<HTMLButtonElement>(".dish-tabs button")];
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  const names = Object.keys(dishes);

  let dish = 0;
  let pieces: Piece[] = [];
  let marks: number[] = [];
  let end = 0;
  let shown = 0;
  // The first round builds each dish once and rests on the last; a picked dish stops the round.
  let auto = true;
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

  function logLine(className: string, ...content: (string | Node)[]) {
    const line = document.createElement("div");
    line.className = `ln ${className}`;
    line.append(...content);
    return line;
  }

  function build(index: number) {
    const name = names[index]!;
    const top = new Map<string, number>();
    pieces = [];
    marks = [];
    let t = 0;
    const log: HTMLElement[] = [];
    for (const [layer, colour, hz, mask, s = 1] of dishes[name]!) {
      const cells: [number, number][] = [];
      for (let k = 0; k <= 12; k++) for (let x = 0; x < 7; x++) if (k - x >= 0 && k - x < 7 && mask(x, k - x)) cells.push([x, k - x]);
      cells.forEach(([x, y], n) => {
        const z = top.get(`${x},${y}`) ?? 0;
        pieces.push({ x, y, z, hz, s, rgb: hex(colour), delay: t + n * STAGGER });
        top.set(`${x},${y}`, z + hz);
      });
      t += Math.max(GAP, cells.length * STAGGER);
      marks.push(t - GAP + FALL);
      const swatch = document.createElement("i");
      swatch.style.background = colour;
      const label = document.createElement("span");
      label.append(swatch, `+ ${layer}`);
      const count = document.createElement("span");
      count.className = "gr";
      count.textContent = `${cells.length} ${cells.length === 1 ? "brick" : "bricks"}`;
      log.push(logLine("", label, count));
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

    title.textContent = `cooking ${name}`;
    const command = document.createElement("b");
    command.textContent = `cook me a ${name} with sudo.food`;
    lines.replaceChildren(logLine("cmd on", "you: ", command), ...log, logLine("ok", `✓ served · ${pieces.length} bricks, plate first`));
    shown = 0;
    elapsed = 0;
    landed = false;
    tabs.forEach((tab, n) => tab.setAttribute("aria-pressed", String(n === index)));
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

    const done = still || t >= end ? marks.length + 1 : marks.filter((mark) => t >= mark).length;
    for (let i = shown; i < done; i++) lines.children[i + 1]?.classList.add("on");
    shown = Math.max(shown, done);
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
    else if (auto && dish < names.length - 1) hold = window.setTimeout(next, HOLD);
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

  tabs.forEach((tab, n) =>
    tab.addEventListener("click", () => {
      auto = false;
      dish = n;
      build(dish);
    }),
  );
  figure.querySelector(".rebuild")!.addEventListener("click", () => build(dish));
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

function startCopy(box: HTMLElement) {
  const address = box.querySelector("code")!;
  const status = box.querySelector<HTMLElement>("[role=status]")!;
  box.querySelector("button")!.addEventListener("click", async () => {
    // Cleared first, so a screen reader announces a second copy too.
    status.textContent = "";
    let message = "Copied";
    try {
      await navigator.clipboard.writeText(address.textContent!);
    } catch {
      getSelection()?.selectAllChildren(address);
      message = "Press Ctrl+C or ⌘C to copy";
    }
    setTimeout(() => (status.textContent = message), 100);
  });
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
const copy = document.querySelector<HTMLElement>(".mcp");
if (copy) startCopy(copy);
const line = document.querySelector<HTMLElement>(".assistants");
if (line) startAssistantLine(line);
