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
  const uploads = Number(vars?.UPLOADS_PER_DAY);
  if (!(Number.isInteger(uploads) && uploads > 0)) problems.push("UPLOADS_PER_DAY must be set");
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
  vars: { PHOTO_MAX_BYTES: String(fiveMegabytes), UPLOADS_PER_DAY: "300" },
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
    ["no photo cap", { ...good, vars: { UPLOADS_PER_DAY: "300" } }],
    ["no daily upload cap", { ...good, vars: { PHOTO_MAX_BYTES: String(fiveMegabytes) } }],
    ["no cron", { ...good, triggers: { crons: [] } }],
    ["a CPU limit", { ...good, limits: { cpu_ms: 50 } }],
    ["Tail Workers", { ...good, tail_consumers: [{ service: "tail" }] }],
    ["Logpush in an environment", { ...good, env: { production: { ...freeEnv, logpush: true } } }],
    ["the unbound usage model in an environment", { ...good, env: { production: { ...freeEnv, usage_model: "unbound" } } }],
    ["a CPU limit in an environment", { ...good, env: { production: { ...freeEnv, limits: { cpu_ms: 50 } } } }],
    ["an environment without the photo cap", { ...good, env: { production: { vars: { UPLOADS_PER_DAY: "300" } } } }],
  ])("fails on %s", (_, config) => {
    expect(paidOrMissing(config)).toHaveLength(1);
  });
});
