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

describe("a changed library recipe file", () => {
  // A copy of library/ where salmon, calamari, doner and porchetta changed and carbonara did not.
  const changed = ["salmon", "calamari", "doner", "porchetta"];
  const dir = mkdtempSync(join(tmpdir(), "library-"));
  cpSync(join(root, "library"), dir, { recursive: true, filter: (src) => !src.includes("photos") });
  for (const id of changed) {
    const path = join(dir, "recipes", `${id}.json`);
    const body = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...body, total_minutes: body.total_minutes + 5 }));
  }
  const file = (id: string) => JSON.parse(readFileSync(join(dir, "recipes", `${id}.json`), "utf8"));
  const user = "f3000000-0000-4000-8000-00000000000f";
  const photo = "f3100000-0000-4000-8000-000000000001";
  const state = `select coalesce(json_object_agg(r.id, json_build_object('status', r.status, 'current', r.current_version,
      'versions', (select json_agg(json_build_object('version', v.version, 'status', v.status, 'body', v.body,
        'published', v.published_at is not null) order by v.version) from public.recipe_versions v where v.recipe_id = r.id))), '{}')
    from public.recipes r where r.id in ('salmon', 'calamari', 'doner', 'porchetta', 'carbonara');`;
  type Recipe = { status: string; current: number; versions: { version: number; status: string; body: unknown; published: boolean }[] };

  it("publishes a new version, unless the recipe has an author or a draft waits", () => {
    // One transaction, rolled back, so no other test meets the changed library.
    const [before, after, again, cook] = psql(`begin;
insert into auth.users (id, instance_id, aud, role, email) values
  ('${user}', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'library-version@example.test');
insert into public.profiles (user_id, handle) values ('${user}', 'library_version');
insert into public.cooks (id, user_id, recipe_id, version, servings, body)
  select 'f3200000-0000-4000-8000-000000000001', '${user}', 'salmon', current_version, 4, '{"steps": []}' from public.recipes where id = 'salmon';
update public.recipes set author_id = '${user}', written_by_cook = true where id = 'calamari';
update public.recipes set status = 'taken_down' where id = 'doner';
insert into public.recipe_versions (recipe_id, version, body)
  select 'porchetta', max(version) + 1, body from public.recipe_versions where recipe_id = 'porchetta' group by body order by max(version) desc limit 1;
-- The photo seeder's way: carbonara's current body, with a photo on its first step, published.
insert into public.attachments (id, user_id, status, content_type, bytes) values ('${photo}', null, 'uploaded', 'image/jpeg', 1000);
insert into public.recipe_versions (recipe_id, version, status, body)
  select r.id, r.current_version + 1, 'published', jsonb_set(v.body, '{steps,0,attachment_ids}', '["${photo}"]')
  from public.recipes r join public.recipe_versions v on v.recipe_id = r.id and v.version = r.current_version where r.id = 'carbonara';
${state}
${genLibrarySync(dir)}
${state}
${genLibrarySync(dir)}
${state}
select json_build_object('version', c.version, 'body', v.body) from public.cooks c
  join public.recipe_versions v on v.recipe_id = c.recipe_id and v.version = c.version where c.id = 'f3200000-0000-4000-8000-000000000001';
rollback;
`)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)) as [Record<string, Recipe>, Record<string, Recipe>, Record<string, Recipe>, { version: number; body: unknown }];

    const salmon = before.salmon!;
    const n = salmon.current;
    expect(after.salmon!.current).toBe(n + 1);
    expect(after.salmon!.status).toBe("published");
    expect(after.salmon!.versions.at(-1)).toEqual({ version: n + 1, status: "published", body: file("salmon"), published: true });
    expect(after.salmon!.versions.slice(0, -1)).toEqual(salmon.versions);
    expect(cook).toEqual({ version: n, body: salmon.versions.find((v) => v.version === n)!.body });

    // A taken-down recipe gets the new version, and stays down.
    expect(after.doner!.status).toBe("taken_down");
    expect(after.doner!.versions.at(-1)).toEqual({ version: before.doner!.current + 1, status: "published", body: file("doner"), published: true });

    // A credited recipe is no longer the library's; a draft waiting for the recipe is not overwritten.
    expect(after.calamari).toEqual(before.calamari);
    expect(after.porchetta).toEqual(before.porchetta);
    // An unchanged file adds no version, whatever photos its steps hold.
    expect(after.carbonara).toEqual(before.carbonara);
    // A second run changes nothing.
    expect(again).toEqual(after);
  });
});
