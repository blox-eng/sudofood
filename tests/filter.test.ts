import { describe, expect, it } from "vitest";
import { ApiError } from "../src/api/errors.ts";
import { compile, type FieldList } from "../src/api/filter.ts";
import { parse } from "../src/api/lucene.ts";
import { match } from "../src/api/match.ts";

const recipes: FieldList = {
  noun: "recipes",
  search: "search",
  fields: {
    id: { column: "id", type: "enum" },
    title: { column: "title", type: "text", sort: true },
    total_minutes: { column: "total_minutes", type: "number", sort: true },
    level: { column: "level", type: "enum" },
    main: { column: "main", type: "enum" },
    "ingredients.tags": { column: "ingredient_tags", type: "array" },
    author_id: { column: "author_id", type: "uuid" },
    verified: { column: "verified", type: "boolean" },
    created_at: { column: "created_at", type: "date", sort: true },
  },
};

const attachments: FieldList = {
  noun: "attachments",
  fields: { id: { column: "id", type: "uuid" }, status: { column: "status", type: "enum" } },
};

const failureModes: FieldList = {
  noun: "failure modes",
  search: "search",
  fields: {
    id: { column: "id", type: "enum" },
    name: { column: "name", type: "text" },
    symptom: { column: "symptoms", type: "array" },
    minutes: { column: "minutes", type: "number" },
  },
};

const versions: FieldList = {
  noun: "versions",
  fields: { version: { column: "version", type: "integer", sort: true }, status: { column: "status", type: "enum" } },
};

const params = (filter: string, list = recipes) => compile(parse(filter), list);
const logic = (filter: string, list = recipes) => {
  const out = params(filter, list);
  expect([...out.keys()]).toEqual(["and"]);
  return out.get("and");
};

function failure(filter: string, list = recipes): ApiError {
  try {
    params(filter, list);
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
  throw new Error(`'${filter}' compiled`);
}

describe("a hostile filter", () => {
  it("stays inside one double-quoted ilike value", () => {
    expect(logic('title:"a),or=(status.eq.draft"')).toBe('(title.ilike."a),or=(status.eq.draft")');
  });

  it("becomes quoted search values", () => {
    expect(logic("'; drop table recipes")).toBe(
      `(search.plfts."';",search.plfts."drop",search.plfts."table",search.plfts."recipes")`,
    );
  });

  it("is refused on a field outside the list, naming the fields", () => {
    const err = failure("owner_email:x");
    expect(err.status).toBe(400);
    expect(err.slug).toBe("invalid-filter");
    expect(err.message).toBe(
      "You can't filter recipes on `owner_email`. Fields: id, title, total_minutes, level, main, ingredients.tags, author_id, verified, created_at.",
    );
  });

  it("escapes quotes and backslashes", () => {
    expect(logic('title:"say \\"hi\\" \\\\ bye"')).toBe('(title.ilike."say \\"hi\\" \\\\\\\\ bye")');
    expect(logic('ingredients.tags:"a b"')).toBe('(ingredient_tags.cs.{"a b"})');
  });

  it("keeps a stored backslash, a percent and an underscore literal", () => {
    expect(logic("title:carb\\*")).toBe('(title.ilike."carb\\\\\\\\%")');
    expect(logic("title:50%_off")).toBe('(title.ilike."50\\\\%\\\\_off")');
  });

  it.each([
    ["total_minutes:1;select", "`total_minutes` takes a number, not `1;select`."],
    ["total_minutes:[1 TO x]", "`total_minutes` takes a number, not `x`."],
    ["created_at:>soon", "`created_at` takes a date such as 2026-01-31 or 2026-01-31T18:00:00Z, not `soon`."],
    ["created_at:2026-02-31", "`created_at` takes a date such as 2026-01-31 or 2026-01-31T18:00:00Z, not `2026-02-31`."],
    ['created_at:>"2026-04-31T10:00:00Z"', "`created_at` takes a date such as 2026-01-31 or 2026-01-31T18:00:00Z, not `2026-04-31T10:00:00Z`."],
    ["author_id:abc", "`author_id` takes an id such as 0b3c1f8e-5d6a-4c2b-9e7f-1a2b3c4d5e6f, not `abc`."],
    ["verified:yes", "`verified` takes true or false, not `yes`."],
    ["title:>a", "`title` takes no range or comparison: only numbers and dates do."],
    ["NOT *", "`NOT *` matches nothing. Leave it out."],
    ['ingredients.tags:"x\\"},status.eq.draft,{"', '`ingredients.tags` takes a value without { or }, not `x"},status.eq.draft,{`.'],
  ])("refuses `%s`", (filter, detail) => {
    const err = failure(filter);
    expect(err.slug).toBe("invalid-filter");
    expect(err.message).toBe(detail);
  });

  it("refuses a bare word on a list with no search", () => {
    expect(failure("paint", attachments).message).toBe(
      "You can't search attachments by a word. Filter on a field: id, status.",
    );
  });
});

describe("a filter compiles to PostgREST", () => {
  it.each([
    ["level:easy AND total_minutes:<=40", '(level.eq."easy",total_minutes.lte.40)'],
    ["ingredients.tags:egg", '(ingredient_tags.cs.{"egg"})'],
    ["title:carb*", '(title.ilike."carb%")'],
    ["title:carb?nara", '(title.ilike."carb_nara")'],
    ["title:Carbonara", '(title.ilike."Carbonara")'],
    ["paint", '(search.plfts."paint")'],
    ['"Living Room"', '(search.phfts."Living Room")'],
    ["main:null", "(main.is.null)"],
    ["main:*", "(main.not.is.null)"],
    ["verified:true", "(verified.is.true)"],
    ["author_id:0B3C1F8E-5D6A-4C2B-9E7F-1A2B3C4D5E6F", '(author_id.eq."0b3c1f8e-5d6a-4c2b-9e7f-1a2b3c4d5e6f")'],
    ["total_minutes:[10 TO 40]", "(total_minutes.gte.10,total_minutes.lte.40)"],
    ["NOT total_minutes:[10 TO 40]", "(not.and(total_minutes.gte.10,total_minutes.lte.40))"],
    ["total_minutes:[* TO 40]", "(total_minutes.lte.40)"],
    ["total_minutes:[* TO *]", "(total_minutes.not.is.null)"],
    ['created_at:>"2026-01-01T10:00:00Z"', '(created_at.gt."2026-01-01T10:00:00Z")'],
    ["created_at:[2026-01-01 TO *]", '(created_at.gte."2026-01-01")'],
    ["level:easy OR level:medium", '(or(level.eq."easy",level.eq."medium"))'],
    ["eggs parmesan OR pecorino", '(or(and(search.plfts."eggs",search.plfts."parmesan"),search.plfts."pecorino"))'],
    ["NOT level:easy", '(level.not.eq."easy")'],
    ["NOT NOT level:easy", '(level.eq."easy")'],
    ["NOT (level:easy OR main:pork)", '(not.or(level.eq."easy",main.eq."pork"))'],
    ["* AND level:easy", '(level.eq."easy")'],
  ])("`%s` gives %s", (filter, out) => {
    expect(logic(filter)).toBe(out);
  });

  it("adds no condition for a bare `*`", () => {
    expect(params("*").toString()).toBe("");
    expect(params("* OR level:easy").toString()).toBe("");
  });
});

describe("a hostile wildcard in memory", () => {
  it("finishes in under 50 ms and matches nothing", () => {
    const items = [{ id: "a", name: "a".repeat(1_000), symptoms: null, minutes: null }];
    const started = performance.now();
    const kept = match(parse("name:*a*a*a*a*a*a*a*a*a*a*b"), failureModes, items);
    expect(performance.now() - started).toBeLessThan(50);
    expect(kept).toEqual([]);
  });
});

describe("a filter runs in memory", () => {
  const modes = [
    { id: "chewy-skin", name: "Chewy skin", symptoms: ["chewy", "pale"], minutes: 10 },
    { id: "dry-flesh", name: "Dry flesh", symptoms: ["dry"], minutes: 40 },
    { id: "raw-core", name: "Raw core", symptoms: null, minutes: null },
  ];
  const ids = (filter: string) => match(parse(filter), failureModes, modes).map((mode) => mode.id);

  it("keeps the items that hold an array value", () => {
    expect(match(parse("symptom:chewy"), failureModes, [{ symptoms: ["chewy", "pale"] }, { symptoms: ["dry"] }])).toEqual([
      { symptoms: ["chewy", "pale"] },
    ]);
  });

  it.each([
    ["name:chewy*", ["chewy-skin"]],
    ["name:dry?flesh", ["dry-flesh"]],
    ["name:dry", []],
    ["minutes:<=10", ["chewy-skin"]],
    ["minutes:[20 TO *]", ["dry-flesh"]],
    ["minutes:null", ["raw-core"]],
    ["NOT symptom:dry", ["chewy-skin"]],
    ["NOT minutes:null", ["chewy-skin", "dry-flesh"]],
    ["symptom:dry OR id:raw-core", ["dry-flesh", "raw-core"]],
    ["skin", ["chewy-skin"]],
    ['"raw core"', ["raw-core"]],
    ["*", ["chewy-skin", "dry-flesh", "raw-core"]],
  ])("`%s` keeps %j", (filter, kept) => {
    expect(ids(filter)).toEqual(kept);
  });

  it("reads a `*` inside a phrase as compile does: any one character", () => {
    expect(logic('name:"a*b"', failureModes)).toBe('(name.ilike."a_b")');
    const named = ["a*b", "a-b", "ab", "a**b"].map((name, at) => ({ id: String(at), name }));
    expect(match(parse('name:"a*b"'), failureModes, named).map((item) => item.name)).toEqual(["a*b", "a-b"]);
  });

  // Postgres 17 (ICU en-US) lowercases whole strings: 'ΑΣ' ILIKE 'ασ' and 'İ' ILIKE '_' are both false.
  it.each([
    ["ΑΣ", "name:ασ", []],
    ["Σ", "name:σ", ["0"]],
    ["İ", "name:?", []],
  ])("folds case over the whole of %s, as Postgres does", (name, filter, kept) => {
    expect(match(parse(filter), failureModes, [{ id: "0", name }]).map((item) => item.id)).toEqual(kept);
  });

  it("refuses what compile refuses", () => {
    expect(() => match(parse("owner_email:x"), failureModes, modes)).toThrow(
      "You can't filter failure modes on `owner_email`. Fields: id, name, symptom, minutes.",
    );
  });
});

describe("a whole-number field", () => {
  it("compiles a whole number, a range and a comparison", () => {
    expect(logic("version:2", versions)).toBe("(version.eq.2)");
    expect(logic("version:[* TO 3]", versions)).toBe("(version.lte.3)");
    expect(logic("version:>=-1", versions)).toBe("(version.gte.-1)");
  });

  it.each(["version:1.5", "version:[1 TO 2.5]", "version:>0.1", "version:1e3"])("refuses %s, as Postgres would fail on it", (filter) => {
    const err = failure(filter, versions);
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/^`version` takes a whole number, not `.*`\.$/);
    expect(() => match(parse(filter), versions, [])).toThrow(err.message);
  });

  it("runs in memory as a number", () => {
    const items = [{ version: 1 }, { version: 2 }, { version: 10 }];
    expect(match(parse("version:[2 TO *]"), versions, items)).toEqual([{ version: 2 }, { version: 10 }]);
  });
});
