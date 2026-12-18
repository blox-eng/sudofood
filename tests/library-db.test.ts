// The local database, built by supabase db reset from the committed migrations, against library/.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { genLibrarySync, loadLibrary } from "../scripts/gen-library.ts";
import { stack } from "./auth-setup.ts";

const root = join(import.meta.dirname, "..");
const local = stack();
const psql = (input: string) => execFileSync("psql", [local.DB_URL, "-v", "ON_ERROR_STOP=1", "-qAt"], { input, encoding: "utf8" });
const select = <T>(query: string): T[] => JSON.parse(psql(`select coalesce(json_agg(row order by row.id), '[]') from (${query}) row;`));
const byId = <T extends { id: string }>(items: T[]) => [...items].sort((a, b) => (a.id < b.id ? -1 : 1));
const library = loadLibrary(join(root, "library"));

describe("the local database", () => {
  it("holds the library", () => {
    expect(select("select id, name, ask, verify from public.capabilities")).toEqual(byId(library.capabilities));
    const ingredients = new Set(library.ingredients.map((i) => i.id));
    expect(select<{ id: string }>("select id, name, tags, grade_scale from public.ingredients").filter((i) => ingredients.has(i.id))).toEqual(
      byId(library.ingredients),
    );
    expect(select("select id, name, capability_ids, basic, verify from public.equipment where status = 'published'")).toEqual(byId(library.equipment));
    expect(
      select("select id, name, principle, parameters, needs, heats, failure_modes, grade_hints, verify from public.techniques where status = 'published'"),
    ).toEqual(byId(library.techniques));
    const ids = (items: { id: string }[]) => items.map((item) => `'${item.id}'`).join(", ");
    expect(select(`select id, status from public.equipment where id in (${ids(library.equipment)})`)).toEqual(
      byId(library.equipment).map(({ id }) => ({ id, status: "published" })),
    );
    expect(select(`select id, status from public.techniques where id in (${ids(library.techniques)})`)).toEqual(
      byId(library.techniques).map(({ id }) => ({ id, status: "published" })),
    );
  });

  it("a live row keeps its uuid", () => {
    const migrations = join(root, "supabase", "migrations");
    const newest = readdirSync(migrations).filter((file) => file.includes("_library_")).sort().at(-1)!;
    const boil = "select row_to_json(row) from (select uuid, created_at, principle from public.techniques where id = 'boil') row;";
    const before = JSON.parse(psql(boil));
    // One transaction, so no other test meets the old principle.
    const [old, after] = psql(
      `begin;\nupdate public.techniques set principle = 'old' where id = 'boil';\n${boil}\n${readFileSync(join(migrations, newest), "utf8")}\n${boil}\ncommit;\n`,
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(old.principle).toBe("old");
    expect(after).toEqual({ ...before, principle: library.techniques.find((t) => t.id === "boil")!.principle });
    expect(JSON.parse(psql(boil))).toEqual(after);
  });
});

describe("library text", () => {
  it("with a quote or SQL in it stays text", () => {
    const name = "O'Brien's'); drop table public.techniques; --";
    const dir = mkdtempSync(join(tmpdir(), "library-"));
    cpSync(join(root, "library"), dir, { recursive: true, filter: (src) => !src.includes("photos") });
    const path = join(dir, "techniques", "sear.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), name }));
    const out = psql(`begin;\n${genLibrarySync(dir)}\nselect name from public.techniques where id = 'sear';\nrollback;\nselect to_regclass('public.techniques') is not null;\n`);
    expect(out).toBe(`${name}\nt\n`);
  });
});
