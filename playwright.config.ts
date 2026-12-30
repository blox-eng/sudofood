import { defineConfig, devices } from "@playwright/test";
import type { Hosts } from "./src/config.ts";
import { split, splitDir, splitVars } from "./e2e/hosts.ts";

// Runs against `wrangler dev` (stub dist/ until the site is built) and the local Supabase stack.
// Each run writes to a folder of its own, so a later run never removes the trace of a failure. Set once in
// the runner; its workers inherit it.
const run = (process.env.E2E_RUN ??= new Date().toISOString().replace(/[:.]/g, "-"));

// wrangler dev passes only the secrets wrangler.jsonc requires, so Storage's keys go to the split Worker by hand:
// photos are on there, as at go-live. The shell reads them from .dev.vars, which the first server wrote.
const photoKeys = ["SUPABASE_S3_ACCESS_KEY_ID", "SUPABASE_S3_SECRET_ACCESS_KEY"].map((name) => `--var ${name}:$${name}`).join(" ");
const vars = Object.entries(splitVars).map(([name, value]) => `--var ${name}:${value}`).join(" ");

export default defineConfig<{ hosts: Hosts }>({
  testDir: "e2e",
  outputDir: `test-results/${run}`,
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  reporter: "list",
  use: { baseURL: "http://localhost:8787", trace: "retain-on-failure" },
  projects: [
    { name: "chromium", testIgnore: /step-photos/, use: { ...devices["Desktop Chrome"] } },
    { name: "split hosts", grep: /@hosts/, use: { ...devices["Desktop Chrome"], baseURL: split.site, hosts: split } },
  ],
  // Started in order: the second Worker builds its own copy of the site once the first is up.
  webServer: [
    {
      command: "pnpm db:start && node scripts/dev-vars.mjs && pnpm dev --port 8787",
      url: "http://localhost:8787/health",
      reuseExistingServer: false,
      timeout: 180_000,
    },
    {
      command: `node e2e/split-hosts.ts && . ./.dev.vars && pnpm exec wrangler dev --port ${new URL(split.site).port} --assets ${splitDir}/dist --persist-to ${splitDir}/state ${vars} ${photoKeys}`,
      url: `${split.site}/health`,
      reuseExistingServer: false,
      timeout: 300_000,
    },
  ],
});
