import { describe, expect, it } from "vitest";
import { codeKind, offCredit } from "../src/domain/links.ts";
import { hottestFor } from "../src/domain/standards.ts";

describe("links: codeKind", () => {
  it("knows a category and a barcode", () => {
    expect(codeKind("en:eggs")).toBe("category");
    expect(codeKind("en:free-range")).toBe("category");
    expect(codeKind("3017620422003")).toBe("product");
    expect(codeKind("12345678")).toBe("product");
  });

  it("refuses anything else", () => {
    for (const code of ["en:Eggs", "x", "123456789012345", "1234567", "en:eggs' or 1=1", "en:", "en:eggs--x", ""]) expect(codeKind(code), code).toBeNull();
  });

  it("credits Open Food Facts under ODbL", () => {
    expect(offCredit).toBe("Open Food Facts codes © Open Food Facts contributors, ODbL");
  });
});

describe("standards: hottestFor", () => {
  it("finds the hottest standard of a food's tags and name", () => {
    expect(hottestFor(["chicken"], "chicken thigh")).toMatchObject({ core_c: 74, authority: "USDA" });
    expect(hottestFor(["pork"], "Pork")).toMatchObject({ core_c: 63 });
  });

  it("finds none for a thing made with a food, or a food with no standard", () => {
    expect(hottestFor(["stock"], "chicken stock")).toBeNull();
    expect(hottestFor(["tofu"], "tofu")).toBeNull();
  });
});
