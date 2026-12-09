import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { experimental_readRawConfig } from "wrangler";

// The parts of wrangler.jsonc that can put the Worker on a paid plan or past a free limit.
type Paid = {
  containers?: unknown[];
  migrations?: { new_classes?: string[] }[];
  usage_model?: string;
  dispatch_namespaces?: unknown[];
  logpush?: boolean;
  limits?: { cpu_ms?: number };
  tail_consumers?: unknown[];
};
type Vars = { vars?: Record<string, unknown> };
type Config = Paid &
  Vars & {
    triggers?: { crons?: string[] };
    // An environment inherits no vars, so each one needs its own caps.
    env?: Record<string, Paid & Vars>;
  };

const fiveMegabytes = 5 * 1024 * 1024;

function paid(config: Paid): string[] {
  const problems: string[] = [];
  if (config.containers?.length) problems.push("containers are a paid feature");
  for (const migration of config.migrations ?? []) {
    if (migration.new_classes?.length) problems.push(`Durable Objects without SQLite are a paid feature: ${migration.new_classes.join(", ")}`);
  }
  if (config.usage_model !== undefined && config.usage_model !== "bundled") problems.push(`the usage model ${config.usage_model} is paid`);
  if (config.dispatch_namespaces?.length) problems.push("Workers for Platforms is a paid feature");
  if (config.logpush) problems.push("Logpush is a paid feature");
  if (config.limits?.cpu_ms !== undefined) problems.push("a CPU limit is a paid feature");
  if (config.tail_consumers?.length) problems.push("Tail Workers are a paid feature");
  return problems;
}

function missingCaps({ vars }: Vars): string[] {
  const problems: string[] = [];
  const photoMax = Number(vars?.PHOTO_MAX_BYTES);
  if (!(photoMax > 0 && photoMax <= fiveMegabytes)) problems.push("PHOTO_MAX_BYTES must be set and at most 5 MB");
  return problems;
}

function paidOrMissing(config: Config): string[] {
  const problems = [...paid(config), ...missingCaps(config)];
  for (const [name, env] of Object.entries(config.env ?? {})) {
    problems.push(...[...paid(env), ...missingCaps(env)].map((problem) => `env.${name}: ${problem}`));
  }
  if (!config.triggers?.crons?.length) problems.push("the hourly cron that keeps the database awake is missing");
  return problems;
}

const good: Config = {
  migrations: [{ new_classes: [] }],
  vars: { PHOTO_MAX_BYTES: String(fiveMegabytes) },
  triggers: { crons: ["17 * * * *"] },
};

// The raw file, because the resolved config drops the env blocks.
const real = experimental_readRawConfig({ config: join(import.meta.dirname, "..", "wrangler.jsonc") }).rawConfig as Config;
const freeEnv = { vars: good.vars };

describe("the free-plan guard", () => {
  it("passes wrangler.jsonc", () => {
    expect(paidOrMissing(real)).toEqual([]);
  });

  it("passes the real env.production", () => {
    expect(real.env?.production).toBeDefined();
    expect(paidOrMissing({ ...good, env: { production: real.env!.production! } })).toEqual([]);
  });

  it("passes a free config, so each failure below has one cause", () => {
    expect(paidOrMissing(good)).toEqual([]);
  });

  it.each<[string, Config]>([
    ["containers", { ...good, containers: [{ class_name: "Box", image: "./Dockerfile" }] }],
    ["a Durable Object without SQLite", { ...good, migrations: [{ new_classes: ["McpSession"] }] }],
    ["the unbound usage model", { ...good, usage_model: "unbound" }],
    ["the standard usage model", { ...good, usage_model: "standard" }],
    ["Workers for Platforms", { ...good, dispatch_namespaces: [{ binding: "DISPATCH", namespace: "cooks" }] }],
    ["Logpush", { ...good, logpush: true }],
    ["a photo cap above 5 MB", { ...good, vars: { ...good.vars, PHOTO_MAX_BYTES: String(fiveMegabytes + 1) } }],
    ["no photo cap", { ...good, vars: {} }],
    ["no cron", { ...good, triggers: { crons: [] } }],
    ["a CPU limit", { ...good, limits: { cpu_ms: 50 } }],
    ["Tail Workers", { ...good, tail_consumers: [{ service: "tail" }] }],
    ["Logpush in an environment", { ...good, env: { production: { ...freeEnv, logpush: true } } }],
    ["the unbound usage model in an environment", { ...good, env: { production: { ...freeEnv, usage_model: "unbound" } } }],
    ["a CPU limit in an environment", { ...good, env: { production: { ...freeEnv, limits: { cpu_ms: 50 } } } }],
    ["an environment without the photo cap", { ...good, env: { production: { vars: {} } } }],
  ])("fails on %s", (_, config) => {
    expect(paidOrMissing(config)).toHaveLength(1);
  });
});

// The database's daily backstops (the 2026-12-08 ruling): a pool for everyone per kind of write, an
// account's own share of each a day, and a ceiling on stored bytes under the Free plan's 1 GB of Storage. A
// hosted project runs with its migrations' settings rows; supabase/seed.sql is local only.
const freeStorageBytes = 1024 * 1024 * 1024;
const backstops = [
  "limit_cooks_per_day",
  "limit_observations_per_day",
  "limit_attachments_per_day",
  "limit_drafts_per_day",
  "limit_signed_in_reports_per_day",
  "limit_reports_per_day",
  "limit_attachment_per_day",
  "limit_cook_per_day",
  "limit_observation_per_day",
  "limit_draft_per_day",
  "limit_report_per_day",
  "limit_storage_bytes",
  "limit_download_bytes_per_day",
  "limit_account_download_bytes_per_day",
];

// The settings rows the migrations leave, in order: a row each insert names, less each key a delete names.
function migrationSettings(migrations: string[]): Record<string, number> {
  const settings: Record<string, number> = {};
  const statement = /delete from private\.settings where key (?:=|in) ([^;]+);|\(\s*'(limit_[a-z_]+)',\s*'([0-9]+)'\s*\)/g;
  for (const sql of migrations) {
    for (const [, deleted, key, value] of sql.matchAll(statement)) {
      if (deleted) for (const [, name] of deleted.matchAll(/'([a-z_]+)'/g)) delete settings[name!];
      else settings[key!] ??= Number(value);
    }
  }
  return settings;
}

function missingBackstops(settings: Record<string, number>): string[] {
  const problems = backstops.filter((key) => !(Number.isInteger(settings[key]) && settings[key]! > 0)).map((key) => `${key} must be set`);
  if (settings.limit_storage_bytes! >= freeStorageBytes) problems.push("limit_storage_bytes must be under the Free plan's 1 GB of Storage");
  return problems;
}

const migrationsDir = join(import.meta.dirname, "..", "supabase", "migrations");
const migrations = readdirSync(migrationsDir)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => readFileSync(join(migrationsDir, name), "utf8"));

describe("the database's daily backstops", () => {
  const settings = migrationSettings(migrations);

  it("are set by the migrations, with the planned numbers", () => {
    expect(missingBackstops(settings)).toEqual([]);
    expect(Object.fromEntries(backstops.map((key) => [key, settings[key]]))).toEqual({
      limit_cooks_per_day: 2000,
      limit_observations_per_day: 20000,
      limit_attachments_per_day: 200,
      limit_drafts_per_day: 200,
      limit_signed_in_reports_per_day: 500,
      limit_reports_per_day: 300,
      limit_attachment_per_day: 20,
      limit_cook_per_day: 40,
      limit_observation_per_day: 600,
      limit_draft_per_day: 10,
      limit_report_per_day: 10,
      limit_storage_bytes: 800 * 1024 * 1024,
      limit_download_bytes_per_day: 150_000_000,
      limit_account_download_bytes_per_day: 25_000_000,
    });
  });

  it("keep no pool of the 2026-12-08 writes", () => {
    for (const key of ["limit_public_writes_per_day", "limit_account_writes_per_day", "limit_photo_per_day"]) expect(settings).not.toHaveProperty(key);
  });

  it.each(backstops)("fails without %s", (key) => {
    const { [key]: _, ...without } = settings;
    expect(missingBackstops(without)).toHaveLength(1);
  });

  it("fails on a storage ceiling at the Free plan's 1 GB", () => {
    expect(missingBackstops({ ...settings, limit_storage_bytes: freeStorageBytes })).toHaveLength(1);
  });

  it("reads a later migration's delete over an earlier insert", () => {
    expect(migrationSettings(["insert into private.settings (key, value) values ('limit_x_per_day', '5');", "delete from private.settings where key in ('limit_x_per_day');"])).toEqual({});
  });
});
