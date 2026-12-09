import { ApiError, clip } from "./errors.ts";

export type Leaf = { kind: "term"; value: string } | { kind: "phrase"; value: string };

export type Node =
  | Leaf
  | { kind: "field"; field: string; value: Leaf | null }
  | { kind: "range"; field: string; from: string | null; to: string | null }
  | { kind: "compare"; field: string; op: (typeof operators)[number]; value: string }
  | { kind: "and"; nodes: Node[] }
  | { kind: "or"; nodes: Node[] }
  | { kind: "not"; node: Node };

const maxLength = 1000;
const maxDepth = 8;
const keywords = new Set(["AND", "OR", "NOT", "TO"]);
const operators = [">=", "<=", ">", "<"] as const;
const wordEnd = /[\s()[\]{}":]/;
const fieldName = /^[A-Za-z_][A-Za-z0-9_.]*$/;

const invalid = (detail: string) => new ApiError(400, "invalid-filter", detail);

export function parse(text: string): Node {
  if (text.length > maxLength) throw invalid("A filter can be 1,000 characters at most.");
  return new Parser(text).query();
}

class Parser {
  private at = 0;
  private depth = 0;

  constructor(private readonly text: string) {}

  query(): Node {
    const node = this.or();
    this.skipSpace();
    if (this.at < this.text.length) this.fail(`\`${this.text[this.at]}\` is out of place`);
    return node;
  }

  private or(): Node {
    const first = this.and();
    const rest: Node[] = [];
    while (this.keyword("OR")) rest.push(this.and());
    return rest.length === 0 ? first : { kind: "or", nodes: [first, ...rest] };
  }

  private and(): Node {
    const first = this.unary();
    const rest: Node[] = [];
    while (this.keyword("AND") || this.startsClause()) rest.push(this.unary());
    return rest.length === 0 ? first : { kind: "and", nodes: [first, ...rest] };
  }

  private unary(): Node {
    if (!this.keyword("NOT")) return this.primary();
    this.enter();
    const node = this.unary();
    this.depth--;
    return { kind: "not", node };
  }

  private enter() {
    if (++this.depth > maxDepth) throw invalid("A filter can nest 8 levels at most.");
  }

  private primary(): Node {
    this.skipSpace();
    const char = this.text[this.at];
    if (char === "(") {
      this.enter();
      this.at++;
      const node = this.or();
      this.skipSpace();
      if (this.text[this.at] !== ")") this.fail("missing `)`");
      this.at++;
      this.depth--;
      return node;
    }
    if (char === '"') return { kind: "phrase", value: this.phrase() };
    const start = this.at;
    const word = this.word();
    if (word === "") this.fail(char === undefined ? "a term is missing" : `\`${char}\` is out of place`);
    if (this.text[this.at] === ":") {
      if (!fieldName.test(word)) {
        this.at = start;
        this.fail(`\`${word}\` is not a field name`);
      }
      this.at++;
      return this.fieldValue(word);
    }
    if (keywords.has(word)) {
      this.at = start;
      this.fail("a term is missing");
    }
    return { kind: "term", value: word };
  }

  private fieldValue(field: string): Node {
    const char = this.text[this.at];
    if (char === '"') return { kind: "field", field, value: { kind: "phrase", value: this.phrase() } };
    if (char === "[") {
      this.at++;
      const from = this.bound();
      if (!this.keyword("TO")) this.fail("`TO` is missing");
      const to = this.bound();
      this.skipSpace();
      if (this.text[this.at] !== "]") this.fail("missing `]`");
      this.at++;
      return { kind: "range", field, from, to };
    }
    const op = operators.find((candidate) => this.text.startsWith(candidate, this.at));
    if (op) {
      this.at += op.length;
      return { kind: "compare", field, op, value: this.text[this.at] === '"' ? this.phrase() : this.value() };
    }
    const value = this.value();
    return { kind: "field", field, value: value === "null" ? null : { kind: "term", value } };
  }

  private bound(): string | null {
    this.skipSpace();
    if (this.at === this.text.length) this.fail("missing `]`");
    if (this.text[this.at] === '"') return this.phrase();
    const value = this.value();
    return value === "*" ? null : value;
  }

  private value(): string {
    const value = this.word();
    if (value === "") this.fail("a value is missing");
    return value;
  }

  private word(): string {
    const start = this.at;
    while (this.at < this.text.length && !wordEnd.test(this.text.charAt(this.at))) this.at++;
    return this.text.slice(start, this.at);
  }

  private phrase(): string {
    let value = "";
    for (this.at++; this.at < this.text.length; this.at++) {
      const char = this.text[this.at];
      if (char === '"') {
        this.at++;
        return value;
      }
      if (char === "\\" && this.at + 1 < this.text.length) this.at++;
      value += this.text[this.at];
    }
    return this.fail('missing `"`');
  }

  // A keyword stands alone: `AND` is one, `ANDROID` and `AND:x` are not.
  private keyword(name: string): boolean {
    this.skipSpace();
    const end = this.at + name.length;
    if (this.text.slice(this.at, end) !== name) return false;
    const next = this.text[end];
    if (next !== undefined && !/[\s()"]/.test(next)) return false;
    this.at = end;
    return true;
  }

  private startsClause(): boolean {
    this.skipSpace();
    const char = this.text[this.at];
    if (char === undefined || char === ")") return false;
    const start = this.at;
    const isOr = this.keyword("OR");
    this.at = start;
    return !isOr;
  }

  private skipSpace() {
    while (this.at < this.text.length && /\s/.test(this.text.charAt(this.at))) this.at++;
  }

  private fail(reason: string): never {
    throw invalid(`The filter \`${clip(this.text)}\` is not valid Lucene: ${reason} at position ${this.at}.`);
  }
}
