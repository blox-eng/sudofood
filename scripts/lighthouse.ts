// Usage: node scripts/lighthouse.ts <url>. Needs the network for `npx lighthouse` and the Playwright Chromium.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Form, median, misses, targets } from "./lighthouse-median.ts";

const runs = 3;
const [, , url = ""] = process.argv;
if (!url) {
  console.error("Usage: node scripts/lighthouse.ts <url>");
  process.exit(2);
}

const browsers = join(homedir(), ".cache/ms-playwright");
const chromium = readdirSync(browsers)
  .filter((dir) => /^chromium-\d+$/.test(dir))
  .sort()
  .at(-1);
if (!chromium) {
  console.error(`No Playwright Chromium in ${browsers}. Run: pnpm exec playwright install chromium`);
  process.exit(2);
}
const chrome = join(browsers, chromium, "chrome-linux64/chrome");
const out = join("node_modules/.cache/sudofood/lighthouse");
mkdirSync(out, { recursive: true });

function runOnce(form: Form, n: number) {
  const file = join(out, `${form}-${n}.json`);
  const args = [
    "-y",
    "lighthouse@12",
    url,
    "--output=json",
    `--output-path=${file}`,
    '--chrome-flags=--headless=new --no-sandbox',
    "--only-categories=performance,accessibility,best-practices,seo",
    "--quiet",
    ...(form === "desktop" ? ["--preset=desktop"] : []),
  ];
  const run = spawnSync("npx", args, { env: { ...process.env, CHROME_PATH: chrome }, stdio: ["ignore", "inherit", "inherit"] });
  if (run.status !== 0) {
    console.error(`Lighthouse failed on ${form} run ${n}.`);
    process.exit(2);
  }
  return JSON.parse(readFileSync(file, "utf8"));
}

const medians = {
  mobile: median(Array.from({ length: runs }, (_, i) => runOnce("mobile", i + 1))),
  desktop: median(Array.from({ length: runs }, (_, i) => runOnce("desktop", i + 1))),
};
console.log(`Lighthouse 12, median of ${runs}, ${url}`);
console.table(medians);
const missed = misses(medians, targets);
for (const line of missed) console.log(`miss: ${line}`);
process.exit(missed.length ? 1 : 0);
