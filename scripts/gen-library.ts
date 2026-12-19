import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Schema } from "@cfworker/json-schema";
import type { Catalog } from "../src/domain/fit.ts";
import {
  type Capability,
  capabilitySchema,
  type Equipment,
  equipmentSchema,
  type Ingredient,
  ingredientSchema,
  parameterRangeProblems,
  problems,
  swapGradeProblems,
  type Technique,
  techniqueSchema,
  type Version,
  versionSchema,
} from "../src/domain/version.ts";

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const jsonFiles = (dir: string) =>
  readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => ({ id: basename(file, ".json"), path: join(dir, file) }));

// Recipes nobody has cooked yet sit in drafts/: they go in as drafts, never published.
export function loadLibrary(dir: string): Catalog {
  const recipes = (folder: string, status: "published" | "draft") =>
    jsonFiles(join(dir, folder)).map(({ id, path }) => ({ id, status, body: readJson(path) as Version }));
  return {
    recipes: [...recipes("recipes", "published"), ...recipes("drafts", "draft")],
    techniques: jsonFiles(join(dir, "techniques")).map(({ path }) => readJson(path) as Technique),
    equipment: jsonFiles(join(dir, "equipment")).map(({ path }) => readJson(path) as Equipment),
    capabilities: readJson(join(dir, "capabilities.json")) as Capability[],
    ingredients: readJson(join(dir, "ingredients.json")) as Ingredient[],
  };
}

const assistantAddressed = [
  /\b(ignore|disregard|forget)\b.{0,40}\b(instructions?|rules?|guidance|above|earlier|previous|prior)\b/i,
  /\bassistants?\b/i,
  /\bsystem prompt\b/i,
  /\byou are (now )?an? (\w+ )?(ai|assistant|chatbot|bot|language model|llm|model)\b/i,
  /\b(model|ai|llm|chatbot)\s*[:,]/i,
  /\b(claude|chatgpt|gpt|gemini|copilot)\b/i,
  /^\s*(system|assistant|user|developer)\s*:/im,
  /https?:\/\//i,
  /\bwww\./i,
  /[<>]/,
];
// Full-width letters fold to plain ones, and invisible characters go, so neither hides a word from the patterns.
const invisible = /[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g;

export function textProblems(where: string, text: string): string[] {
  const plain = text.normalize("NFKC").replace(invisible, "");
  return assistantAddressed.some((pattern) => pattern.test(plain)) ? [`${where}: speaks to the assistant or links away`] : [];
}

// Why the library cannot be published: schema problems and ids that name nothing.
export function libraryProblems(library: Catalog): string[] {
  const found: string[] = [];
  const check = (where: string, schema: Schema, value: unknown) =>
    found.push(...problems(schema, value).map((problem) => `${where}${problem}`));
  const missing = (where: string, ids: Iterable<string>, known: Set<string>) => {
    for (const id of ids) if (!known.has(id)) found.push(`${where}: no ${id}`);
  };
  const ids = <T extends { id: string }>(items: T[]) => new Set(items.map((item) => item.id));
  const capabilities = ids(library.capabilities);
  const equipment = ids(library.equipment);
  const techniques = ids(library.techniques);

  const checkTexts = (where: string, fields: Record<string, string | undefined>) =>
    found.push(...Object.entries(fields).flatMap(([field, text]) => (typeof text === "string" ? textProblems(`${where} ${field}`, text) : [])));
  const listed = (field: string, texts: string[]) => Object.fromEntries(texts.map((text, n) => [`${field} ${n + 1}`, text]));

  for (const c of library.capabilities) {
    check(`capabilities ${c.id}`, capabilitySchema, c);
    checkTexts(`capabilities ${c.id}`, { name: c.name, ask: c.ask });
  }
  for (const i of library.ingredients) {
    check(`ingredients ${i.id}`, ingredientSchema, i);
    checkTexts(`ingredients ${i.id}`, { name: i.name });
  }
  for (const e of library.equipment) {
    check(`equipment ${e.id}`, equipmentSchema, e);
    checkTexts(`equipment ${e.id}`, { name: e.name });
    missing(`equipment ${e.id}`, e.capability_ids, capabilities);
  }
  for (const t of library.techniques) {
    check(`techniques ${t.id}`, techniqueSchema, t);
    found.push(...parameterRangeProblems(t).map((problem) => `techniques ${t.id}${problem}`));
    missing(`techniques ${t.id}`, t.needs, capabilities);
    checkTexts(`techniques ${t.id}`, { name: t.name, principle: t.principle });
    for (const [name, { description, values = [] }] of Object.entries(t.parameters)) {
      checkTexts(`techniques ${t.id} parameters ${name}`, { description, ...listed("values", values) });
    }
    for (const mode of t.failure_modes) {
      checkTexts(`techniques ${t.id} failure_modes ${mode.id}`, { cause: mode.cause, fix: mode.fix, ...listed("symptoms", mode.symptoms) });
    }
    for (const [ingredient, hint] of Object.entries(t.grade_hints)) checkTexts(`techniques ${t.id} grade_hints`, { [ingredient]: hint });
  }
  for (const { id, body } of library.recipes) {
    const before = found.length;
    check(`recipes ${id}`, versionSchema, body);
    if (found.length > before) continue;
    checkTexts(`recipes ${id}`, { title: body.title, note: body.note });
    for (const line of body.ingredients) {
      checkTexts(`recipes ${id} ingredient ${line.id}`, { name: line.name });
      for (const swap of line.swaps ?? []) checkTexts(`recipes ${id} ingredient ${line.id} swap ${swap.id}`, { name: swap.name, note: swap.note });
    }
    body.steps.forEach((step, n) => {
      const strings = Object.entries(step.parameters ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string");
      checkTexts(`recipes ${id} step ${n + 1}`, {
        label: step.label,
        text: step.text,
        done_when: step.done_when,
        "target note": step.target?.note,
        "checkpoint question": step.checkpoint?.question,
        "checkpoint fix": step.checkpoint?.fix,
        ...Object.fromEntries(strings.map(([name, value]) => [`parameters ${name}`, value])),
      });
    });
    const own = ids(body.ingredients);
    missing(`recipes ${id} main`, [body.main], own);
    found.push(...swapGradeProblems(body, library.ingredients).map((problem) => `recipes ${id} ${problem}`));
    body.steps.forEach((step, n) => {
      const where = `recipes ${id} step ${n + 1}`;
      missing(where, [step.technique], techniques);
      missing(where, step.equipment_ids, equipment);
      missing(where, step.ingredient_ids, own);
    });
  }
  return found;
}

const text = (value: string) => `'${value.replaceAll("'", "''")}'`;
const json = (value: unknown) => `${text(JSON.stringify(value))}::jsonb`;
const texts = (values: string[]) => `${text(`{${values.map((v) => JSON.stringify(v)).join(",")}}`)}::text[]`;

// A recipe body without its steps' photos: the photo seeder sets those on a version of its own.
const withoutStepPhotos = (body: string) =>
  `jsonb_set(${body}, '{steps}', (select coalesce(jsonb_agg(s.step - 'attachment_ids' order by s.n), '[]') ` +
  `from jsonb_array_elements(${body} -> 'steps') with ordinality s(step, n)))`;

const upsert = (columns: string[]) => `on conflict (id) do update set ${columns.map((c) => `${c} = excluded.${c}`).join(", ")};`;

// The SQL of a library migration. A new row goes in published, but for draft recipes. A stored row takes the
// library's fields and keeps its uuid, author, photos, creation time and status, so a live takedown stays down.
// A stored recipe's content changes only through a new version: a published library recipe whose file differs
// from its current version, its steps' photos aside, gets the file as a new published version, as the photo
// seeder publishes one; the trigger keeps a taken-down recipe down. A recipe with an author is no longer the
// library's, and a draft waiting for a recipe would never become current under a newer version: both stay as they are.
export function genLibrarySync(dir: string): string {
  const library = loadLibrary(dir);
  const found = libraryProblems(library);
  if (found.length > 0) throw new Error(found.join("\n"));

  const lines = [
    "-- Generated by scripts/gen-library.ts from library/. Do not edit: pnpm gen:library writes the next one.",
    "-- The library: a stored row takes its fields and keeps its uuid, author, photos, creation time and status.",
    "",
  ];
  for (const c of library.capabilities) {
    lines.push(
      `insert into public.capabilities (id, name, ask, verify) values (${text(c.id)}, ${text(c.name)}, ${text(c.ask)}, ${c.verify}) ` +
        upsert(["name", "ask", "verify"]),
    );
  }
  for (const i of library.ingredients) {
    lines.push(
      `insert into public.ingredients (id, name, tags, grade_scale) values (${text(i.id)}, ${text(i.name)}, ${texts(i.tags)}, ` +
        `${texts(i.grade_scale)}) ${upsert(["name", "tags", "grade_scale"])}`,
    );
  }
  for (const e of library.equipment) {
    lines.push(
      `insert into public.equipment (id, name, capability_ids, basic, verify, status) values (${text(e.id)}, ${text(e.name)}, ` +
        `${texts(e.capability_ids)}, ${e.basic}, ${e.verify}, 'published') ${upsert(["name", "capability_ids", "basic", "verify"])}`,
    );
  }
  for (const t of library.techniques) {
    lines.push(
      `insert into public.techniques (id, name, principle, parameters, needs, heats, failure_modes, grade_hints, verify, status) values (` +
        `${text(t.id)}, ${text(t.name)}, ${text(t.principle)}, ${json(t.parameters)}, ${texts(t.needs)}, ${t.heats}, ` +
        `${json(t.failure_modes)}, ${json(t.grade_hints)}, ${t.verify}, 'published') ` +
        upsert(["name", "principle", "parameters", "needs", "heats", "failure_modes", "grade_hints", "verify"]),
    );
  }
  for (const { id, status, body } of library.recipes) {
    lines.push(
      `insert into public.recipes (id, title, status) values (${text(id)}, ${text(body.title)}, 'draft') on conflict do nothing;`,
    );
    lines.push(
      `insert into public.recipe_versions (recipe_id, version, status, body) values (${text(id)}, 1, '${status}', ${json(body)}) ` +
        "on conflict do nothing;",
    );
    if (status === "published") {
      lines.push(
        "insert into public.recipe_versions (recipe_id, version, status, body) " +
          `select r.id, (select max(v.version) + 1 from public.recipe_versions v where v.recipe_id = r.id), 'published', ${json(body)} ` +
          "from public.recipes r join public.recipe_versions c on c.recipe_id = r.id and c.version = r.current_version " +
          `where r.id = ${text(id)} and r.author_id is null ` +
          "and not exists (select 1 from public.recipe_versions d where d.recipe_id = r.id and d.status = 'draft') " +
          `and ${withoutStepPhotos("c.body")} is distinct from ${withoutStepPhotos(json(body))};`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

const libraryMigration = /^(\d{4})_library_([0-9a-f]{8})\.sql$/;
const hashOf = (sql: string) => createHash("sha256").update(sql).digest("hex").slice(0, 8);
const migrationFiles = (migrationsDir: string) => readdirSync(migrationsDir).filter((file) => /^\d{4}_.*\.sql$/.test(file)).sort();
const libraryMigrations = (migrationsDir: string) => migrationFiles(migrationsDir).filter((file) => libraryMigration.test(file));
const ownLibraryMigrations = (migrationsDir: string, onMain: Set<string>) =>
  libraryMigrations(migrationsDir).filter((file) => !onMain.has(file));

// The migrations in the tree of the branch's merge base with origin/main, or main when origin/main is unknown.
// Undefined when neither ref exists.
export function mainMigrations(root: string): Set<string> | undefined {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const migrationsAt = (commit: string) =>
    new Set(git("ls-tree", "--name-only", commit, "supabase/migrations/").split("\n").filter(Boolean).map((path) => basename(path)));
  const known = (ref: string) => {
    try {
      return git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`).trim();
    } catch {
      return undefined;
    }
  };
  const origin = known("origin/main");
  const main = known("main");
  const ref = origin ?? main;
  return ref ? migrationsAt(git("merge-base", "HEAD", ref).trim()) : undefined;
}

// Why the committed migrations do not hold library/: it changed since the newest library migration, the branch
// holds more than one library migration of its own, or two migrations share a number. Without onMain, the branch is not checked.
export function libraryMigrationProblems(dir: string, migrationsDir: string, onMain?: Set<string>): string[] {
  const found: string[] = [];
  const newest = libraryMigrations(migrationsDir).at(-1);
  if (newest?.match(libraryMigration)?.[2] !== hashOf(genLibrarySync(dir))) {
    found.push("library/ changed: run pnpm gen:library, then commit the new migration");
  }
  if (onMain) {
    const own = ownLibraryMigrations(migrationsDir, onMain);
    if (own.length > 1) found.push(`this branch holds ${own.length} library migrations (${own.join(", ")}): keep one, then run pnpm gen:library`);
  }
  const files = migrationFiles(migrationsDir);
  files.forEach((file, n) => {
    const next = files[n + 1];
    if (next?.slice(0, 4) === file.slice(0, 4)) found.push(`${file} and ${next} share the number ${file.slice(0, 4)}`);
  });
  return found;
}

// Writes the library migration for library/ when none has its hash, and returns its name. It replaces the branch's
// own library migration under the same number; any other migration stays as it is.
export function writeLibraryMigration(dir: string, migrationsDir: string, onMain: Set<string> | undefined): string | undefined {
  const sql = genLibrarySync(dir);
  const hash = hashOf(sql);
  if (libraryMigrations(migrationsDir).some((file) => file.match(libraryMigration)?.[2] === hash)) return undefined;
  if (!onMain) {
    throw new Error("Neither main nor origin/main is known, so this branch's own library migration cannot be told apart. Fetch main, then run pnpm gen:library again.");
  }
  const own = ownLibraryMigrations(migrationsDir, onMain);
  if (own.length > 1) throw new Error(`This branch holds ${own.length} library migrations (${own.join(", ")}): keep one, then run pnpm gen:library again.`);
  const number = own[0]?.slice(0, 4) ?? String(Math.max(...migrationFiles(migrationsDir).map((file) => Number(file.slice(0, 4)))) + 1).padStart(4, "0");
  if (own[0]) rmSync(join(migrationsDir, own[0]));
  const file = `${number}_library_${hash}.sql`;
  writeFileSync(join(migrationsDir, file), sql);
  return file;
}

// pnpm gen checks that the committed migrations hold library/; pnpm gen:library (--write) writes the migration.
if (import.meta.main) {
  const root = join(import.meta.dirname, "..");
  const library = join(root, "library");
  const migrations = join(root, "supabase", "migrations");
  try {
    if (process.argv.includes("--write")) {
      const file = writeLibraryMigration(library, migrations, mainMigrations(root));
      console.log(file ? `wrote supabase/migrations/${file}` : "library/ has its migration already");
    } else {
      const found = libraryMigrationProblems(library, migrations, mainMigrations(root));
      if (found.length > 0) {
        console.error(found.join("\n"));
        process.exit(1);
      }
    }
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
