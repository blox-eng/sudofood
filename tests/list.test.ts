import { OpenAPIHono } from "@hono/zod-openapi";
import { describe, expect, it } from "vitest";
import { ApiError, onError } from "../src/api/errors.ts";
import type { FieldList } from "../src/api/filter.ts";
import { listPage, listParams, listQuery, listRows } from "../src/api/list.ts";

const recipes: FieldList = {
  noun: "recipes",
  search: "search",
  fields: {
    id: { column: "id", type: "enum" },
    title: { column: "title", type: "text", sort: true },
    total_minutes: { column: "total_minutes", type: "number", sort: true },
    status: { column: "status", type: "enum" },
    created_at: { column: "created_at", type: "date", sort: true },
  },
};

const cooks: FieldList = {
  noun: "cooks",
  fields: { id: { column: "id", type: "uuid" }, title: { column: "title", type: "text", sort: true } },
};

// A list whose rows are unique by version, not by an id column.
const versions: FieldList = {
  noun: "versions",
  key: "version",
  fields: { version: { column: "version", type: "integer", sort: true }, status: { column: "status", type: "enum" } },
};

const published = { status: "eq.published" };
const cursor = (values: unknown) => btoa(JSON.stringify(values)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const query = (more: { filter?: string; sort?: string; next?: string } = {}) => ({ limit: 2, ...more });
const params = (more: Parameters<typeof query>[0] = {}) => Object.fromEntries(listParams(query(more), recipes, published));

function failure(run: () => unknown): ApiError {
  try {
    run();
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
  throw new Error("no error");
}

const badNext = "That next is not valid. Leave it out to start from the first page.";

describe("a hostile list query", () => {
  it("keeps a forged next value inside one quoted value", () => {
    const next = cursor(["title", 'x"),or=(status.eq.draft', "carbonara"]);
    expect(params({ sort: "title", next })).toEqual({
      status: "eq.published",
      order: "title.asc.nullslast,id.asc",
      limit: "3",
      or: '(or(title.gt."x\\"),or=(status.eq.draft",title.is.null),and(title.eq."x\\"),or=(status.eq.draft",id.gt."carbonara"))',
    });
  });

  it("cannot lift the list's own conditions with a filter", () => {
    expect(params({ filter: "status:draft" })).toEqual({
      and: '(status.eq."draft")',
      status: "eq.published",
      order: "id.asc",
      limit: "3",
    });
  });

  it.each([
    ["not base64", "title", "%%%"],
    ["not JSON", "title", btoa("title|x")],
    ["not a list", "title", cursor({ title: "x" })],
    ["another sort", "title", cursor(["-title", "x", "carbonara"])],
    ["too few values", "title", cursor(["title", "x"])],
    ["an object value", "title", cursor(["title", { a: 1 }, "carbonara"])],
    ["a text for a number", "total_minutes", cursor(["total_minutes", "1;select", "carbonara"])],
    ["a date that is not one", "created_at", cursor(["created_at", "soon", "carbonara"])],
    ["no id", "title", cursor(["title", "x", null])],
    ["a day that does not exist", "created_at", cursor(["created_at", "2026-02-31", "carbonara"])],
    ["a date in words", "created_at", cursor(["created_at", "December 9, 2026", "carbonara"])],
    ["a number in exponent form", "total_minutes", cursor(["total_minutes", 1e21, "carbonara"])],
    ["an id that is not a UUID on a list of UUIDs", "title", cursor(["title", "x", "carbonara"]), cooks],
    ["a fraction for a whole-number key", "-version", cursor(["-version", 1.5]), versions],
    ["a text for a whole-number key", undefined, cursor(["", "2"]), versions],
  ])("refuses a next with %s", (_, sort, next, list = recipes) => {
    const err = failure(() => listParams(query({ sort, next }), list, published));
    expect(err.status).toBe(400);
    expect(err.slug).toBe("bad-request");
    expect(err.message).toBe(badNext);
  });

  it.each(["owner_email", "title);drop table recipes", "status", "title,", "--title"])("refuses sort=%s, naming the sortable fields", (sort) => {
    const err = failure(() => listParams(query({ sort }), recipes, published));
    expect(err.status).toBe(400);
    expect(err.slug).toBe("invalid-sort");
    expect(err.message).toMatch(/^You can't sort recipes on `.*`\. Sortable fields: title, total_minutes, created_at, id\.$/);
  });

  it("refuses a list's own condition on the keys the contract owns", () => {
    for (const key of ["and", "or", "order", "limit"]) {
      expect(() => listParams(query(), recipes, { [key]: "x" })).toThrow(`A list sets ${key} itself.`);
    }
  });
});

describe("the list contract", () => {
  it("ends the keyset in the list's own key", () => {
    expect(Object.fromEntries(listParams(query({ sort: "-version" }), versions, {}))).toEqual({ order: "version.desc", limit: "3" });
    expect(Object.fromEntries(listParams(query({ next: cursor(["", 2]) }), versions, {}))).toEqual({
      order: "version.asc",
      limit: "3",
      or: '(version.gt."2")',
    });
    expect(listPage([{ version: 1 }, { version: 2 }, { version: 3 }], query(), versions).next).toBe(cursor(["", 2]));
    expect(failure(() => listParams(query({ sort: "id" }), versions, {})).message).toBe(
      "You can't sort versions on `id`. Sortable fields: version.",
    );
  });

  it("sorts as asked, then by id", () => {
    expect(params({ sort: "-created_at,title" })).toMatchObject({ order: "created_at.desc.nullslast,title.asc.nullslast,id.asc" });
    expect(params({ sort: "-id" })).toMatchObject({ order: "id.desc" });
  });

  it("answers {items, next}, with next empty on the last page", () => {
    const rows = [
      { id: "a", title: "Bread" },
      { id: "b", title: "Carbonara" },
    ];
    expect(listPage(rows, query({ sort: "title" }), recipes)).toEqual({ items: rows, next: "" });
  });

  it("goes on after the last item sent, so a row added before it never repeats one", () => {
    const pageOne = [
      { id: "b", created_at: "2026-12-09T10:00:00+00:00", title: "Carbonara" },
      { id: "a", created_at: "2026-12-08T10:00:00+00:00", title: "Bread" },
      { id: "c", created_at: "2026-12-07T10:00:00+00:00", title: "Dal" },
    ];
    const sort = "-created_at,title";
    const page = listPage(pageOne, query({ sort }), recipes);
    expect(page.items.map((row) => row.id)).toEqual(["b", "a"]);
    expect(params({ sort, next: page.next })).toMatchObject({
      or:
        '(or(created_at.lt."2026-12-08T10:00:00+00:00",created_at.is.null),' +
        'and(created_at.eq."2026-12-08T10:00:00+00:00",or(title.gt."Bread",title.is.null)),' +
        'and(created_at.eq."2026-12-08T10:00:00+00:00",title.eq."Bread",id.gt."a"))',
    });
  });

  it("goes on after a last item without a value, as nulls sort last", () => {
    const rows = [
      { id: "a", total_minutes: 30 },
      { id: "b", total_minutes: null },
      { id: "c", total_minutes: null },
    ];
    const page = listPage(rows, query({ sort: "total_minutes" }), recipes);
    expect(params({ sort: "total_minutes", next: page.next })).toMatchObject({ or: '(and(total_minutes.is.null,id.gt."b"))' });
  });

  it.each(["Grandma’s stew", "Борщ"])("pages past %s and gets the value back unchanged", (title) => {
    const rows = [
      { id: "a", title: "Bread" },
      { id: "b", title },
      { id: "c", title: "Zuppa" },
    ];
    const page = listPage(rows, query({ sort: "title" }), recipes);
    expect(params({ sort: "title", next: page.next })).toMatchObject({
      or: `(or(title.gt."${title}",title.is.null),and(title.eq."${title}",id.gt."b"))`,
    });
  });

  it("takes a UUID as the last id on a list of UUIDs", () => {
    const id = "0b3c1f8e-5d6a-4c2b-9e7f-1a2b3c4d5e6f";
    const page = listPage([{ id: "0a", title: "Bread" }, { id, title: "Dal" }, { id: "0c" }], query({ sort: "title" }), cooks);
    expect(Object.fromEntries(listParams(query({ sort: "title", next: page.next }), cooks, published))).toMatchObject({
      or: `(or(title.gt."Dal",title.is.null),and(title.eq."Dal",id.gt."${id}"))`,
    });
  });

  it("starts from the first page on an empty next", () => {
    expect(params({ next: "" })).not.toHaveProperty("or");
  });

  it("takes filter, sort, limit and next, with limit 1 to 100 and 20 by default", () => {
    const schema = listQuery(recipes);
    expect(Object.keys(schema.shape)).toEqual(["filter", "sort", "limit", "next"]);
    expect(schema.parse({}).limit).toBe(20);
    expect(schema.safeParse({ limit: "0" }).success).toBe(false);
    expect(schema.safeParse({ limit: "101" }).success).toBe(false);
    expect(schema.safeParse({ filter: ["a", "b"] }).error?.issues[0]?.message).toBe("Give 'filter' once.");
  });
});

describe("a slow filter", () => {
  it("answers 422 filter-too-slow when the database stops it", async () => {
    const app = new OpenAPIHono();
    app.onError(onError);
    app.get("/", async () => {
      await listRows(Response.json({ code: "57014", message: "canceling statement due to statement timeout" }, { status: 500 }));
      throw new Error("listed");
    });
    const res = await app.request("/");
    expect(res.status).toBe(422);
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    const body = (await res.json()) as { type: string; detail: string };
    expect(body.type).toBe("https://sudo.food/problems/filter-too-slow");
    expect(body.detail).toBe("That filter took too long. Narrow it, for example with a field.");
  });

  it("answers 503 for any other database error", async () => {
    const err = await listRows(Response.json({ code: "XX000" }, { status: 500 })).catch((caught: unknown) => caught);
    expect(err).toMatchObject({ status: 503, slug: "unavailable" });
  });
});
