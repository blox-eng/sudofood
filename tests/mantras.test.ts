import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { mantras } from "../site/mantras.ts";

// The bulleted lines under spec 1b, the hero lines the owner approved.
function approved(): string[] {
  const spec = readFileSync("docs/specs/2026-12-13-sudo-food-open-door.md", "utf8");
  const section = spec.split("**1b. The hero line rotates.**")[1]!.split("\n\n")[0]!;
  return section
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2));
}

describe("the hero lines", () => {
  it("are the 18 lines of spec 1b, in order", () => {
    expect(approved()).toHaveLength(18);
    expect(mantras).toEqual(approved());
  });

  it("each end with a full stop, and none repeats", () => {
    for (const line of mantras) expect(line).toMatch(/\.$/);
    expect(new Set(mantras).size).toBe(mantras.length);
  });
});
