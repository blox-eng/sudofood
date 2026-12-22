// The brick dishes of docs/design/hero-reference.html as isometric SVG: one slab of bricks per layer,
// which tui.css drops in one after another. scripts/build-site.ts prints the burger into the page, so it
// stands without script; site/hero.ts swaps the dish on a click and for the sandwich.

type Mask = (x: number, y: number) => boolean;
// A layer is a name, a colour, a height in cells, the cells it covers on a 7x7 grid, and a brick size
// (under 1 is a small piece).
type Layer = [name: string, colour: string, height: number, mask: Mask, size?: number];

const C = 3;
const d2 = (x: number, y: number) => Math.hypot(x - C, y - C);
const disc = (r: number): Mask => (x, y) => d2(x, y) <= r;
const ring = (a: number, b: number): Mask => (x, y) => d2(x, y) > a && d2(x, y) <= b;
const square = (r: number): Mask => (x, y) => Math.abs(x - C) <= r && Math.abs(y - C) <= r;
const at = (cells: [number, number][]): Mask => (x, y) => cells.some(([i, j]) => i === x && j === y);

const plate: Layer = ["plate", "#cfcabd", 0.16, disc(3.4)];

// A click builds the next one, in this order; the sandwich is only for the one who asks.
export const cycle = ["burger", "steak", "pizza", "spaghetti"] as const;
export type Dish = (typeof cycle)[number] | "sandwich";

export const dishes: Record<Dish, Layer[]> = {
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
  sandwich: [
    plate,
    ["bread_bottom", "#e8c48a", 0.34, square(2)],
    ["lettuce", "#7fbf4a", 0.1, square(2)],
    ["ham", "#e59a9a", 0.14, square(2)],
    ["cheese", "#f2c14e", 0.08, square(2)],
    ["tomato", "#d9473a", 0.1, at([[2, 2], [4, 2], [2, 4], [4, 4], [3, 3]]), 0.8],
    ["bread_top", "#e8c48a", 0.34, square(2)],
    ["toast", "#c98d4a", 0.06, square(1)],
  ],
};

export const dishLabel = (name: Dish) => `Brick ${name}: build the next dish`;

// Screen units per cell, and the empty margin around a dish as a share of its width.
const U = 20;
const MARGIN = 0.04;

const hex = (colour: string) => {
  const n = parseInt(colour.slice(1), 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
};
const shade = (colour: string, k: number) => `rgb(${hex(colour).map((v) => Math.round(Math.min(255, v * k))).join(",")})`;
const num = (n: number) => String(Math.round(n * U * 10) / 10);
// Isometric projection in cells.
const project = (x: number, y: number, z: number): [number, number] => [x - y, (x + y - 7) * 0.5 - z];
const point = ([x, y]: [number, number]) => `${num(x)} ${num(y)}`;

// The dish as an <svg>: each layer a <g class="slab">, back bricks first. A brick's side that a
// neighbour of its slab hides is left out, and faces of one colour in a row share a <path>.
export function dishSvg(name: Dish): string {
  const top = new Map<string, number>();
  const bounds = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity };
  const slabs = dishes[name].map(([, colour, hz, mask, s = 1]) => {
    const cells: [number, number][] = [];
    for (let k = 0; k <= 12; k++) for (let x = 0; x < 7; x++) if (k - x >= 0 && k - x < 7 && mask(x, k - x)) cells.push([x, k - x]);
    const bricks = cells.map(([x, y]) => ({ x, y, z: top.get(`${x},${y}`) ?? 0 }));
    for (const { x, y, z } of bricks) top.set(`${x},${y}`, z + hz);
    const hides = (x: number, y: number, z: number) => s === 1 && bricks.some((other) => other.x === x && other.y === y && other.z === z);

    const faces: [fill: string, d: string][] = [];
    for (const { x, y, z } of bricks) {
      const o = (1 - s) / 2;
      const [x0, y0, x1, y1] = [x + o, y + o, x + o + s, y + o + s];
      const [h, w] = [num(-hz), [num(s), num(s / 2)]];
      if (!hides(x, y + 1, z)) faces.push([shade(colour, 0.74), `M${point(project(x0, y1, z))}l${w[0]} ${w[1]}v${h}l-${w[0]} -${w[1]}z`]);
      if (!hides(x + 1, y, z)) faces.push([shade(colour, 0.56), `M${point(project(x1, y0, z))}l-${w[0]} ${w[1]}v${h}l${w[0]} -${w[1]}z`]);
      faces.push([shade(colour, 1.08), `M${point(project(x0, y0, z + hz))}l${w[0]} ${w[1]}l-${w[0]} ${w[1]}l-${w[0]} -${w[1]}z`]);

      bounds.left = Math.min(bounds.left, x0 - y1);
      bounds.right = Math.max(bounds.right, x1 - y0);
      bounds.top = Math.min(bounds.top, project(x0, y0, z + hz)[1]);
      bounds.bottom = Math.max(bounds.bottom, project(x1, y1, z)[1]);
    }
    const paths: [string, string][] = [];
    for (const [fill, d] of faces) {
      const last = paths.at(-1);
      if (last?.[0] === fill) last[1] += d;
      else paths.push([fill, d]);
    }
    return `<g class="slab">${paths.map(([fill, d]) => `<path fill="${fill}" d="${d}"/>`).join("")}</g>`;
  });

  const margin = (MARGIN / (1 - 2 * MARGIN)) * (bounds.right - bounds.left);
  const view = [bounds.left - margin, bounds.top - margin, bounds.right - bounds.left + 2 * margin, bounds.bottom - bounds.top + 2 * margin];
  return `<svg viewBox="${view.map(num).join(" ")}" aria-hidden="true" focusable="false" stroke="#0f1110" stroke-width=".5" stroke-linejoin="round">${slabs.join("")}</svg>`;
}
