import { defineConfig, devices } from "@playwright/test";

// Runs against `wrangler dev` (stub dist/ until the site is built) and the local Supabase stack.
// Each run writes to a folder of its own, so a later run never removes the trace of a failure. Set once in
// the runner; its workers inherit it.
const run = (process.env.E2E_RUN ??= new Date().toISOString().replace(/[:.]/g, "-"));

export default defineConfig({
  testDir: "e2e",
  outputDir: `test-results/${run}`,
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  reporter: "list",
  use: { baseURL: "http://localhost:8787", trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "pnpm db:start && node scripts/dev-vars.mjs && pnpm dev --port 8787",
    url: "http://localhost:8787/health",
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
