// Draws every icon of sudo.food from its one mark, the fork, and writes them into site/overrides/,
// which the site build copies to the site's root. Run it by hand after the mark or the palette
// changes: `pnpm icons`. It renders with the Playwright Chromium the e2e tests use.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Page } from "@playwright/test";

// One block, x 2→22 and y 6→18 on a 24 grid, with two 5 × 5 voids cut from its top: the tines.
// main.html draws the same path in the header; tests/site-build.test.ts checks both.
export const MARK = "M 2 6 H 7 V 11 H 12 V 6 H 17 V 11 H 22 V 18 H 2 Z";

// The site's own colours (tui.css).
const ground = "#0f1110";
const ink = "#d9d4c7";
const green = "#9ccf6e";
const amber = "#e6c06a";

const root = join(import.meta.dirname, "..");
const out = join(root, "site", "overrides");
const fonts = join(out, "assets", "fonts");

// The mark in green on a ground square. `scale` sizes the mark about the square's centre; `radius`
// rounds the square, 0 for icons the device rounds or masks itself.
const tile = (scale: number, radius: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">` +
  `<rect width="24" height="24" rx="${radius}" fill="${ground}"/>` +
  `<path d="${MARK}" fill="${green}" transform="translate(12 12) scale(${scale}) translate(-12 -12)"/></svg>`;

const tabIcon = tile(0.95, 4);
// A maskable icon keeps its mark inside the middle 80 % circle: the mark's corner sits 11.7 units out.
const maskable = tile(0.7, 0);

async function render(page: Page, html: string, width: number, height: number): Promise<Buffer> {
  await page.setViewportSize({ width, height });
  await page.setContent(`<!doctype html><html><body style="margin:0">${html}</body></html>`);
  await page.evaluate("document.fonts.ready");
  return page.screenshot({ clip: { x: 0, y: 0, width, height }, omitBackground: true });
}

const sized = (svg: string, size: number) => svg.replace("<svg ", `<svg width="${size}" height="${size}" style="display:block" `);

// An ICO file that holds PNGs, which every browser since 2010 reads.
function ico(images: { size: number; png: Buffer }[]): Buffer {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, png }, i) => {
    const entry = 6 + 16 * i;
    header.writeUInt8(size % 256, entry);
    header.writeUInt8(size % 256, entry + 1);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...images.map((image) => image.png)]);
}

const card = `
<style>
@font-face { font-family: "JetBrains Mono"; font-weight: 400; src: url("${pathToFileURL(join(fonts, "JetBrainsMono-Regular.woff2"))}"); }
@font-face { font-family: "JetBrains Mono"; font-weight: 700; src: url("${pathToFileURL(join(fonts, "JetBrainsMono-Bold.woff2"))}"); }
</style>
<div style="box-sizing:border-box;width:1200px;height:630px;padding:0 96px;display:flex;align-items:center;gap:72px;background:${ground};color:${ink};font-family:'JetBrains Mono',monospace">
  <svg width="320" height="192" viewBox="2 6 20 12" style="flex:none"><path d="${MARK}" fill="${green}"/></svg>
  <div>
    <div style="font-size:28px;font-weight:700;letter-spacing:0.22em;color:${green}">SUDO.FOOD</div>
    <div style="margin:28px 0;font-size:58px;line-height:1.1;font-weight:700">Give your agents <span style="color:${green}">root access</span> to the kitchen.</div>
    <div style="font-size:30px;line-height:1.35;color:${amber}">You cook by feel.</div>
  </div>
</div>`;

const manifest = {
  name: "sudo.food",
  short_name: "sudo.food",
  description: "An open cookbook for cooking by feel. Your AI assistant writes the recipe down, does the grams and swaps what you're out of; sudo.food keeps every version. One MCP address. No app, no subscription, no ads.",
  start_url: "/",
  display: "browser",
  theme_color: ground,
  background_color: ground,
  icons: [
    { src: "icon-192.png", sizes: "192x192", type: "image/png" },
    { src: "icon-512.png", sizes: "512x512", type: "image/png" },
    { src: "icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
};

async function main() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const png = (svg: string, size: number) => render(page, sized(svg, size), size, size);
    const write = (file: string, data: string | Buffer) => writeFileSync(join(out, file), data);

    write("favicon.svg", `${tabIcon}\n`);
    const tabs = [];
    for (const size of [16, 32, 48]) tabs.push({ size, png: await png(tabIcon, size) });
    write("favicon.ico", ico(tabs));
    write("favicon-32x32.png", await png(tabIcon, 32));
    // iOS rounds the touch icon itself and shows a transparent corner as black.
    write("apple-touch-icon.png", await png(tile(0.8, 0), 180));
    write("icon-192.png", await png(tabIcon, 192));
    write("icon-512.png", await png(tabIcon, 512));
    write("icon-maskable-512.png", await png(maskable, 512));
    write("og.png", await render(page, card, 1200, 630));
    write("site.webmanifest", `${JSON.stringify(manifest, null, 2)}\n`);
  } finally {
    await browser.close();
  }
  console.log(`icons written to ${out}`);
}

if (process.argv[1] === import.meta.filename) await main();
