import { describe, expect, it } from "vitest";
import { ApiError } from "../src/api/errors.ts";
import { parse } from "../src/api/lucene.ts";

function failure(text: string): ApiError {
  try {
    parse(text);
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
  throw new Error(`'${text}' parsed`);
}

describe("a hostile filter", () => {
  it("is refused over 1,000 characters", () => {
    const err = failure("a".repeat(1001));
    expect(err.status).toBe(400);
    expect(err.slug).toBe("invalid-filter");
    expect(err.message).toBe("A filter can be 1,000 characters at most.");
    expect(parse("a".repeat(1000))).toEqual({ kind: "term", value: "a".repeat(1000) });
  });

  it("is refused past 8 levels of parentheses", () => {
    const err = failure(`${"(".repeat(9)}a${")".repeat(9)}`);
    expect(err.status).toBe(400);
    expect(err.slug).toBe("invalid-filter");
    expect(err.message).toBe("A filter can nest 8 levels at most.");
    expect(parse(`${"(".repeat(8)}a${")".repeat(8)}`)).toEqual({ kind: "term", value: "a" });
  });

  it("counts each NOT as a level of nesting", () => {
    const err = failure(`${"NOT ".repeat(9)}a`);
    expect(err.slug).toBe("invalid-filter");
    expect(err.message).toBe("A filter can nest 8 levels at most.");
    expect(failure(`${"NOT (".repeat(5)}a${")".repeat(5)}`).message).toBe("A filter can nest 8 levels at most.");
    expect(failure(`${"NOT ".repeat(240)}a`).message).toBe("A filter can nest 8 levels at most.");
    expect(parse(`${"NOT ".repeat(8)}a`)).toBeDefined();
  });

  it("names the position of a broken range", () => {
    const err = failure("total_minutes:[* TO");
    expect(err.status).toBe(400);
    expect(err.slug).toBe("invalid-filter");
    expect(err.message).toBe("The filter `total_minutes:[* TO` is not valid Lucene: missing `]` at position 19.");
  });

  it.each([
    ["(a OR b", "missing `)` at position 7"],
    ['title:"carb', 'missing `"` at position 11'],
    ["a)", "`)` is out of place at position 1"],
    ["level:", "a value is missing at position 6"],
    ["a AND", "a term is missing at position 5"],
    ["", "a term is missing at position 0"],
    ["total_minutes:[1 40]", "`TO` is missing at position 17"],
    ["total_minutes:>", "a value is missing at position 15"],
    ['created_at:>"2026', 'missing `"` at position 17'],
  ])("names the position in `%s`", (text, reason) => {
    const err = failure(text);
    expect(err.slug).toBe("invalid-filter");
    expect(err.message).toBe(`The filter \`${text}\` is not valid Lucene: ${reason}.`);
  });
});

describe("a filter", () => {
  it.each([
    ["paint", { kind: "term", value: "paint" }],
    ['"Living Room"', { kind: "phrase", value: "Living Room" }],
    [
      "level:easy AND NOT main:pork",
      {
        kind: "and",
        nodes: [
          { kind: "field", field: "level", value: { kind: "term", value: "easy" } },
          { kind: "not", node: { kind: "field", field: "main", value: { kind: "term", value: "pork" } } },
        ],
      },
    ],
    ["total_minutes:[* TO 40]", { kind: "range", field: "total_minutes", from: null, to: "40" }],
    ["total_minutes:>=10", { kind: "compare", field: "total_minutes", op: ">=", value: "10" }],
    ["title:carb*", { kind: "field", field: "title", value: { kind: "term", value: "carb*" } }],
    ['title:"a \\"b\\""', { kind: "field", field: "title", value: { kind: "phrase", value: 'a "b"' } }],
    ["parent:null", { kind: "field", field: "parent", value: null }],
    [
      "(a OR b) AND c",
      {
        kind: "and",
        nodes: [
          { kind: "or", nodes: [{ kind: "term", value: "a" }, { kind: "term", value: "b" }] },
          { kind: "term", value: "c" },
        ],
      },
    ],
    [
      "eggs parmesan OR pecorino",
      {
        kind: "or",
        nodes: [
          { kind: "and", nodes: [{ kind: "term", value: "eggs" }, { kind: "term", value: "parmesan" }] },
          { kind: "term", value: "pecorino" },
        ],
      },
    ],
    [
      "ingredients.tags:egg AND total_minutes:[10 TO *]",
      {
        kind: "and",
        nodes: [
          { kind: "field", field: "ingredients.tags", value: { kind: "term", value: "egg" } },
          { kind: "range", field: "total_minutes", from: "10", to: null },
        ],
      },
    ],
    [
      'created_at:>"2026-01-01T10:00:00Z"',
      { kind: "compare", field: "created_at", op: ">", value: "2026-01-01T10:00:00Z" },
    ],
    [
      'created_at:["2026-01-01T10:00:00Z" TO *]',
      { kind: "range", field: "created_at", from: "2026-01-01T10:00:00Z", to: null },
    ],
    ['title:["a" TO "*"]', { kind: "range", field: "title", from: "a", to: "*" }],
  ])("`%s` parses", (text, tree) => {
    expect(parse(text)).toEqual(tree);
  });
});
