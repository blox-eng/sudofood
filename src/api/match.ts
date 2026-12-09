import { type Condition, conditionOf, type FieldList } from "./filter.ts";
import type { Node } from "./lucene.ts";

// As in SQL, a condition on a missing value is unknown (null), and NOT of unknown stays unknown,
// so `NOT symptom:dry` keeps no item without symptoms.
type Truth = boolean | null;

export function match<Item extends Record<string, unknown>>(node: Node, list: FieldList, items: Item[]): Item[] {
  const condition = conditionOf(node, list);
  if (condition === null) return items;
  const texts = Object.values(list.fields)
    .filter((field) => field.type === "text")
    .map((field) => field.column);
  return items.filter((item) => test(condition, item, texts) === true);
}

function test(condition: Condition, item: Record<string, unknown>, texts: string[]): Truth {
  const truth = condition.kind === "leaf" ? leaf(condition, item, texts) : combine(condition, item, texts);
  return condition.not && truth !== null ? !truth : truth;
}

function combine(condition: Condition & { kind: "and" | "or" }, item: Record<string, unknown>, texts: string[]): Truth {
  const truths = condition.items.map((child) => test(child, item, texts));
  const decisive = condition.kind === "and" ? false : true;
  if (truths.includes(decisive)) return decisive;
  return truths.includes(null) ? null : !decisive;
}

function leaf(condition: Condition & { kind: "leaf" }, item: Record<string, unknown>, texts: string[]): Truth {
  const { op, value, type } = condition;
  if (type === "search") return searched(op === "phfts", value, texts.map((column) => item[column]));
  const actual = item[condition.column];
  if (op === "is" && value === "null") return actual === null || actual === undefined;
  if (actual === null || actual === undefined) return null;
  switch (op) {
    case "is":
      return actual === (value === "true");
    case "cs":
      return Array.isArray(actual) && actual.includes(value);
    case "ilike":
      return like(value, String(actual));
    case "eq":
      return compare(type, actual, value) === 0;
    case "gt":
      return compare(type, actual, value) > 0;
    case "gte":
      return compare(type, actual, value) >= 0;
    case "lt":
      return compare(type, actual, value) < 0;
    default:
      return compare(type, actual, value) <= 0;
  }
}

function compare(type: string, actual: unknown, value: string): number {
  if (type === "number") return Number(actual) - Number(value);
  if (type === "date") return Date.parse(String(actual)) - Date.parse(value);
  const left = type === "uuid" ? String(actual).toLowerCase() : String(actual);
  return left === value ? 0 : left < value ? -1 : 1;
}

const anyRun = Symbol("%");
const anyOne = Symbol("_");
type Token = string | typeof anyRun | typeof anyOne;

function tokens(pattern: string): Token[] {
  const chars = Array.from(pattern);
  const out: Token[] = [];
  for (let at = 0; at < chars.length; at++) {
    const char = chars[at]!;
    if (char === "\\" && at + 1 < chars.length) out.push(chars[++at]!.toLowerCase());
    else if (char === "%") out.push(anyRun);
    else if (char === "_") out.push(anyOne);
    else out.push(char.toLowerCase());
  }
  return out;
}

// ilike without backtracking: a `%` keeps only its latest restart point, so the work is at most
// the text's length times the pattern's, whatever the pattern.
function like(pattern: string, text: string): boolean {
  const wanted = tokens(pattern);
  const chars = Array.from(text, (char) => char.toLowerCase());
  let at = 0;
  let next = 0;
  let star = -1;
  let resume = 0;
  while (at < chars.length) {
    const token = wanted[next];
    if (token === anyOne || token === chars[at]) {
      next++;
      at++;
    } else if (token === anyRun) {
      star = next++;
      resume = at;
    } else if (star >= 0) {
      next = star + 1;
      at = ++resume;
    } else {
      return false;
    }
  }
  while (wanted[next] === anyRun) next++;
  return next === wanted.length;
}

const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// Full-text search without a tsvector: every word of a term, or the words of a phrase in order.
function searched(phrase: boolean, value: string, fields: unknown[]): boolean {
  const wanted = words(value);
  if (wanted.length === 0) return false;
  return fields.some((field) => {
    if (typeof field !== "string") return false;
    const have = words(field);
    if (!phrase) return wanted.every((word) => have.includes(word));
    return have.some((_, start) => wanted.every((word, offset) => have[start + offset] === word));
  });
}
