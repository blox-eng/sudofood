import { describe, expect, it } from "vitest";
import { rendition } from "../src/web/renditions.ts";

const photo = "https://api.sudo.food/attachments/a/content";

describe("rendition", () => {
  it("a card-size photo is the photo route at that width, never the zone's /cdn-cgi", () => {
    expect(rendition(photo, 320)).toBe(`${photo}?w=320`);
    expect(rendition(photo, 640)).toBe(`${photo}?w=640`);
  });

  it("only the two widths exist", () => {
    expect(() => rendition(photo, 480 as 320)).toThrow();
  });
});
