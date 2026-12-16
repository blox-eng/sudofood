import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { accountDailyMessage, breatherMessage } from "../src/limits.ts";

const migrations = join(import.meta.dirname, "..", "supabase", "migrations");
const sqlText = (text: string) => `'${text.replaceAll("'", "''")}'`;

// writeRefusal tells a daily cap's 429 (resets tomorrow) from an hourly one by the database's words, so
// the latest private.write_refusal must raise the Worker's words exactly.
it("the database's daily-cap words are the Worker's", () => {
  const latest = readdirSync(migrations)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => readFileSync(join(migrations, name), "utf8"))
    .filter((sql) => /create (or replace )?function private\.write_refusal\(/.test(sql))
    .at(-1)!;
  const body = latest.slice(latest.search(/create (or replace )?function private\.write_refusal\(/));
  expect(body).toContain(sqlText(accountDailyMessage));
  expect(body).toContain(sqlText(breatherMessage));
});
