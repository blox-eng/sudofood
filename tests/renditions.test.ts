import { describe, expect, it } from "vitest";
import { rendition } from "../src/web/renditions.ts";

const photo = "https://api.sudo.food/attachments/a/content";
const on = { PUBLIC_ORIGIN: "https://sudo.food", IMAGE_TRANSFORMS: "on" } as Env;
const off = { PUBLIC_ORIGIN: "https://sudo.food" } as Env;

describe("rendition", () => {
  it("with transformations on, a photo goes through the zone", () => {
    expect(rendition(photo, 320, on)).toBe(`https://sudo.food/cdn-cgi/image/width=320,format=auto/${photo}`);
    expect(rendition(photo, 640, on)).toBe(`https://sudo.food/cdn-cgi/image/width=640,format=auto/${photo}`);
  });

  it("with transformations off, the original stays", () => {
    expect(rendition(photo, 320, off)).toBe(photo);
    expect(rendition(photo, 320, { ...off, IMAGE_TRANSFORMS: "off" } as Env)).toBe(photo);
  });

  it("only the two widths exist", () => {
    expect(() => rendition(photo, 480 as 320, on)).toThrow();
  });
});
