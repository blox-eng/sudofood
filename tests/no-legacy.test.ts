import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { afterEach, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");

const templateImages = [
  "abstract-background.svg",
  "abstract-feature1.svg",
  "abstract-feature2.svg",
  "abstract-feature3.svg",
  "avatar1.svg",
  "avatar2.svg",
  "avatar3.svg",
  "avatar4.svg",
  "avatar5.svg",
  "avatar6.svg",
  "background-grid.svg",
  "contenful-logo.svg",
  "empathy-logo.svg",
  "hero.svg",
  "hero2.svg",
  "hero3.svg",
  "icon1.svg",
  "icon2.svg",
  "icon3.svg",
  "img-placeholder-dark.png",
  "img-placeholder.svg",
  "logo-dark.svg",
  "logo-white.svg",
  "main-hero.jpg",
  "main-hero.svg",
  "person-placeholder-light.png",
  "placeholder-video.mp4",
  "rangle-logo.svg",
  "sanity-logo.svg",
  "takeda-logo.svg",
  "telus-logo.svg",
  "vise-logo.svg",
  "wellster-logo.svg",
];

function findLegacy(dir: string): string[] {
  const topLevel = readdirSync(dir).filter(
    (name) => /^next\.config\./.test(name) || /^stackbit\.config\./.test(name) || name === "netlify.toml" || name === ".stackbit",
  );

  const imagesDir = join(dir, "public", "images");
  const images = existsSync(imagesDir)
    ? readdirSync(imagesDir, { recursive: true, encoding: "utf8" })
        .filter((path) => templateImages.includes(basename(path)))
        .map((path) => `public/images/${path.split(sep).join("/")}`)
    : [];

  const pkgPath = join(dir, "package.json");
  const pkg = existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, "utf8")) : {};
  const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
  const next = "next" in deps ? ["package.json: next"] : [];

  return [...topLevel, ...images, ...next];
}

const planted: string[] = [];

afterEach(() => {
  for (const dir of planted.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function plant(files: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "no-legacy-"));
  planted.push(dir);
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), "");
  }
  return dir;
}

it("has no files, images or dependencies of the old Next.js, Netlify or Stackbit site", () => {
  expect(findLegacy(root)).toEqual([]);
});

it("finds a top-level legacy file", () => {
  expect(findLegacy(plant(["netlify.toml"]))).toEqual(["netlify.toml"]);
});

it("finds a template image nested under public/images", () => {
  expect(findLegacy(plant(["public/images/old/hero.svg"]))).toEqual(["public/images/old/hero.svg"]);
});

const oldModel = ["GITHUB_APP", "cook_sessions", "cook_logs", "/v1/logs", "suggest_recipe"];
// site/docs and site/.cache are build output (scripts/build-site.ts); src/generated comes from recipes/.
const builtDirs = ["site/docs", "site/.cache", "src/generated"];

function filesUnder(dir: string): string[] {
  return readdirSync(join(root, dir), { recursive: true, encoding: "utf8", withFileTypes: false })
    .map((path) => `${dir}/${path.split(sep).join("/")}`)
    .filter((path) => !builtDirs.some((built) => path.startsWith(`${built}/`)) && statSync(join(root, path)).isFile());
}

it("holds nothing of the old cook model or the GitHub App", () => {
  const files = [...["src", "tests", "e2e", "site", "scripts"].flatMap(filesUnder), "wrangler.jsonc", "package.json"].filter(
    (path) => path !== "tests/no-legacy.test.ts",
  );
  const found = files.flatMap((path) => {
    const text = readFileSync(join(root, path), "utf8");
    return oldModel.filter((term) => text.includes(term)).map((term) => `${path}: ${term}`);
  });
  expect(found).toEqual([]);
});
