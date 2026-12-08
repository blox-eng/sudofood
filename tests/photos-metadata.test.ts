import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const photosDir = join(root, "recipes", "photos");
const MAX_SIDE = 2000;

type Problem = string;

function jpegProblems(bytes: Uint8Array): Problem[] {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return ["is not a JPEG"];
  const problems: Problem[] = [];
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return [...problems, `has a broken marker at byte ${at}`];
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) break;
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
    const body = bytes.subarray(at + 4, at + 2 + length);
    if (marker === 0xe1) {
      const head = new TextDecoder("latin1").decode(body.subarray(0, 29));
      problems.push(head.startsWith("http://ns.adobe.com/xap") ? "has an XMP block" : "has an EXIF/APP1 block");
    }
    if (marker === 0xed) problems.push("has an IPTC/APP13 block");
    if (marker === 0xfe) problems.push("has a comment block");
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isFrame) {
      const height = (body[1]! << 8) | body[2]!;
      const width = (body[3]! << 8) | body[4]!;
      if (Math.max(width, height) > MAX_SIDE) problems.push(`is ${width}x${height}, over ${MAX_SIDE} px`);
    }
    at += 2 + length;
  }
  return problems;
}

function photoFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

it("spots an EXIF block in a JPEG", () => {
  const exif = [0xff, 0xe1, 0x00, 0x08, ...new TextEncoder().encode("Exif\0\0")];
  const jpeg = Uint8Array.from([0xff, 0xd8, ...exif, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]);
  expect(jpegProblems(jpeg)).toEqual(["has an EXIF/APP1 block"]);
});

function referencedPhotos(): Set<string> {
  const paths = readdirSync(join(root, "recipes"))
    .filter((file) => file.endsWith(".json"))
    .flatMap((file) => {
      const recipe = JSON.parse(readFileSync(join(root, "recipes", file), "utf8"));
      return [recipe.cover, ...(recipe.steps ?? []).map((step: { photo?: string }) => step.photo)];
    })
    .filter((path): path is string => typeof path === "string");
  return new Set(paths);
}

it("spots IPTC and comment blocks in a JPEG", () => {
  const iptc = [0xff, 0xed, 0x00, 0x04, 0x00, 0x00];
  const comment = [0xff, 0xfe, 0x00, 0x04, 0x68, 0x69];
  const jpeg = Uint8Array.from([0xff, 0xd8, ...iptc, ...comment, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]);
  expect(jpegProblems(jpeg)).toEqual(["has an IPTC/APP13 block", "has a comment block"]);
});

it("keeps only photos that a recipe uses", () => {
  const used = referencedPhotos();
  const unused = photoFiles(photosDir)
    .map((file) => relative(root, file))
    .filter((path) => !used.has(path));
  expect(unused).toEqual([]);
});

it("keeps every recipe photo a metadata-free JPEG of at most 2000 px", () => {
  const files = photoFiles(photosDir);
  expect(files.length).toBeGreaterThan(0);
  const problems = files.flatMap((file) =>
    jpegProblems(readFileSync(file)).map((problem) => `${relative(root, file)} ${problem}`),
  );
  expect(problems).toEqual([]);
});

// The API links recipe photos as <origin>/photos/recipes/<id>/<file>; static assets serve them from dist/.
it("puts every recipe photo in the static assets at photos/recipes/<id>/<file>", () => {
  execFileSync("node", ["scripts/ensure-dist.mjs"], { cwd: root });
  for (const file of photoFiles(photosDir)) {
    const served = join(root, "dist", "photos", "recipes", relative(photosDir, file));
    expect(readFileSync(served).equals(readFileSync(file)), relative(root, served)).toBe(true);
  }
});
