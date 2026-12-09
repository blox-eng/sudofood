import { ApiError, clip } from "./errors.ts";
import type { Leaf, Node } from "./lucene.ts";

export type FieldType = "text" | "number" | "integer" | "enum" | "array" | "date" | "uuid" | "boolean";
export type Field = { column: string; type: FieldType; sort?: boolean };

// noun names the list in errors. search is the tsvector column a bare word or phrase searches;
// in memory, the same words are looked for in the text fields. key names the field that is unique
// per row (id unless given), which ends every sort.
export type FieldList = { noun: string; search?: string; key?: string; fields: Record<string, Field> };

type Op = "eq" | "ilike" | "cs" | "is" | "gt" | "gte" | "lt" | "lte" | "plfts" | "phfts";

// A leaf value is checked and normalized for its type: a number, a date, a lowercase uuid,
// true, false or null, or an ilike pattern with `\`, `%` and `_` escaped.
export type Condition =
  | { kind: "leaf"; column: string; type: FieldType | "search"; op: Op; value: string; not: boolean }
  | { kind: "and" | "or"; items: Condition[]; not: boolean };

const invalid = (detail: string) => new ApiError(400, "invalid-filter", detail);

const number = /^-?\d+(\.\d+)?$/;
const integer = /^-?\d+$/;
const date = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isNumber = (value: string) => number.test(value);
export const isInteger = (value: string) => integer.test(value);
export const isDate = (value: string) => date.test(value) && !Number.isNaN(Date.parse(value)) && realDay(value);
export const isUuid = (value: string) => uuid.test(value);
const compareOps = { ">": "gt", ">=": "gte", "<": "lt", "<=": "lte" } as const;

export function compile(node: Node, list: FieldList): URLSearchParams {
  const condition = conditionOf(node, list);
  const params = new URLSearchParams();
  if (condition === null) return params;
  const rendered = condition.kind === "and" && !condition.not ? condition.items.map(render) : [render(condition)];
  params.set("and", `(${rendered.join(",")})`);
  return params;
}

// null is a condition every row meets: a bare `*`.
export function conditionOf(node: Node, list: FieldList): Condition | null {
  switch (node.kind) {
    case "term":
      return node.value === "*" ? null : search(list, "plfts", node.value);
    case "phrase":
      return search(list, "phfts", node.value);
    case "field":
      return fieldCondition(list, node.field, node.value);
    case "range": {
      const field = comparable(list, node.field);
      const from = node.from === null ? null : leaf(field, "gte", checked(node.field, field, node.from));
      const to = node.to === null ? null : leaf(field, "lte", checked(node.field, field, node.to));
      if (from && to) return { kind: "and", items: [from, to], not: false };
      return from ?? to ?? leaf(field, "is", "null", true);
    }
    case "compare": {
      const field = comparable(list, node.field);
      return leaf(field, compareOps[node.op], checked(node.field, field, node.value));
    }
    case "and": {
      const items = node.nodes.map((child) => conditionOf(child, list)).filter((item) => item !== null);
      if (items.length === 0) return null;
      return items.length === 1 ? items[0]! : { kind: "and", items, not: false };
    }
    case "or": {
      const items = node.nodes.map((child) => conditionOf(child, list));
      if (items.includes(null)) return null;
      return { kind: "or", items: items as Condition[], not: false };
    }
    case "not": {
      const inner = conditionOf(node.node, list);
      if (inner === null) throw invalid("`NOT *` matches nothing. Leave it out.");
      return { ...inner, not: !inner.not };
    }
  }
}

function search(list: FieldList, op: "plfts" | "phfts", value: string): Condition {
  if (list.search === undefined) {
    throw invalid(`You can't search ${list.noun} by a word. Filter on a field: ${Object.keys(list.fields).join(", ")}.`);
  }
  return { kind: "leaf", column: list.search, type: "search", op, value, not: false };
}

function fieldOf(list: FieldList, name: string): Field {
  const field = Object.hasOwn(list.fields, name) ? list.fields[name] : undefined;
  if (!field) {
    throw invalid(`You can't filter ${list.noun} on \`${clip(name)}\`. Fields: ${Object.keys(list.fields).join(", ")}.`);
  }
  return field;
}

function comparable(list: FieldList, name: string): Field {
  const field = fieldOf(list, name);
  if (field.type !== "number" && field.type !== "integer" && field.type !== "date") {
    throw invalid(`\`${name}\` takes no range or comparison: only numbers and dates do.`);
  }
  return field;
}

function fieldCondition(list: FieldList, name: string, value: Leaf | null): Condition {
  const field = fieldOf(list, name);
  if (value === null) return leaf(field, "is", "null");
  if (value.kind === "term" && value.value === "*") return leaf(field, "is", "null", true);
  switch (field.type) {
    case "text":
      return leaf(field, "ilike", value.kind === "term" ? pattern(value.value) : phrasePattern(value.value));
    case "array":
      if (/[{}]/.test(value.value)) {
        throw invalid(`\`${name}\` takes a value without { or }, not \`${clip(value.value)}\`.`);
      }
      return leaf(field, "cs", value.value);
    case "boolean":
      return leaf(field, "is", checked(name, field, value.value));
    default:
      return leaf(field, "eq", checked(name, field, value.value));
  }
}

function leaf(field: Field, op: Op, value: string, not = false): Condition {
  return { kind: "leaf", column: field.column, type: field.type, op, value, not };
}

function checked(name: string, field: Field, value: string): string {
  const refuse = (what: string) => invalid(`\`${name}\` takes ${what}, not \`${clip(value)}\`.`);
  switch (field.type) {
    case "number":
      if (!isNumber(value)) throw refuse("a number");
      return value;
    case "integer":
      if (!isInteger(value)) throw refuse("a whole number");
      return value;
    case "date":
      if (!isDate(value)) throw refuse("a date such as 2026-01-31 or 2026-01-31T18:00:00Z");
      return value;
    case "uuid":
      if (!isUuid(value)) throw refuse("an id such as 0b3c1f8e-5d6a-4c2b-9e7f-1a2b3c4d5e6f");
      return value.toLowerCase();
    case "boolean":
      if (value !== "true" && value !== "false") throw refuse("true or false");
      return value;
    default:
      return value;
  }
}

// Date.parse rolls 2026-02-31 over to March, so the day must exist as written.
function realDay(value: string): boolean {
  const [year, month, day] = value.slice(0, 10).split("-").map(Number) as [number, number, number];
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

const likeEscape = (value: string) => value.replace(/[\\%_]/g, "\\$&");

// A term's `*` and `?` are wildcards; every other character, a backslash included, is literal.
const pattern = (value: string) => likeEscape(value).replaceAll("*", "%").replaceAll("?", "_");

// PostgREST turns every `*` of an ilike value into `%`, so a phrase's literal `*` can only be
// matched as any one character, in the database and in memory alike.
const phrasePattern = (value: string) => likeEscape(value).replaceAll("*", "_");

export const quote = (value: string) => `"${value.replace(/[\\"]/g, "\\$&")}"`;

function render(condition: Condition): string {
  if (condition.kind !== "leaf") {
    return `${condition.not ? "not." : ""}${condition.kind}(${condition.items.map(render).join(",")})`;
  }
  const { column, type, op, value } = condition;
  const not = condition.not ? "not." : "";
  if (op === "is" || type === "number" || type === "integer") return `${column}.${not}${op}.${value}`;
  if (op === "cs") return `${column}.${not}cs.{${quote(value)}}`;
  if (op === "ilike") return `${column}.${not}ilike.${quote(value)}`;
  return `${column}.${not}${op}.${quote(value)}`;
}
