import { describe, expect, it } from "vitest";
import { conventionalTitle } from "../scripts/pr-title.ts";

describe("conventionalTitle", () => {
  it("accepts a Conventional Commit title", () => {
    expect(conventionalTitle("fix(db): a new recipe counts as one draft")).toBeUndefined();
    expect(conventionalTitle("feat!: drop /v1")).toBeUndefined();
  });

  it("refuses a title with no type", () => {
    expect(conventionalTitle("Fix stuff")).toContain("type");
  });

  it("refuses a title with no subject", () => {
    expect(conventionalTitle("feat:")).toContain("subject");
    expect(conventionalTitle("feat: ")).toContain("subject");
  });

  it("lists the allowed types when the type is unknown", () => {
    expect(conventionalTitle("wip: x")).toContain("feat, fix");
  });

  it("refuses a title of more than one line", () => {
    expect(conventionalTitle("fix: a\nb")).toContain("one line");
  });
});
