import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const nodeTests = [
  "tests/no-legacy.test.ts",
  "tests/photos-metadata.test.ts",
  "tests/privileged-guard.test.ts",
  "tests/free-plan.test.ts",
  "tests/recipe-schema.test.ts",
  "tests/recipes-content.test.ts",
  "tests/scale.test.ts",
  "tests/jwks.test.ts",
  "tests/site-build.test.ts",
  "tests/workflows.test.ts",
  "tests/production.test.ts",
  "tests/captcha-check.test.ts",
  "tests/lucene.test.ts",
  "tests/filter.test.ts",
  "tests/list.test.ts",
];

// Tests that run on their own after the rest, one file at a time, in their own project (its setup
// signs in cooks of its own): the public feeds of cook logs, whose order every other file's writes
// change, and the daily caps for everyone, which a test lowers for a moment.
const serialTests = ["tests/logs.test.ts", "tests/caps.test.ts"];

// READ_LIMIT per minute in tests (wrangler.jsonc says 120): the per-minute tests go one past it, and
// 10 keeps them to a dozen requests, so a slow machine finishes them well inside the timeout.
const readsPerMinute = 10;
// ASSET_LIMIT per minute in tests (wrangler.jsonc says 600), above readsPerMinute as there.
const assetsPerMinute = 30;

// Generous limits: the Workers runtime's cold start runs past vitest's 5 s default on a busy machine.
const timeouts = { testTimeout: 30_000, hookTimeout: 30_000 };

// The Worker checks tokens against the test JWKS that tests/auth-setup.ts serves, and signs
// cooks in on the local stack that tests/auth-setup.ts starts. Projects of one groupOrder run together.
const workers = (name: string, include: string[], exclude: string[], groupOrder: number, fileParallelism = true) => ({
  plugins: [
    cloudflareTest(({ inject }) => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        ratelimits: {
          READ_LIMIT: { namespace_id: "1001", simple: { limit: readsPerMinute, period: 60 } },
          ASSET_LIMIT: { namespace_id: "1003", simple: { limit: assetsPerMinute, period: 60 } },
        },
        bindings: {
          AUTH_JWKS_URL: inject("auth").testJwksUrl,
          // Short, so a test can let an elicitation run out (tests/mcp-cook.test.ts).
          ELICIT_TIMEOUT_SECONDS: "3",
          // Test runs upload photos every run, and the daily count is shared by every run of the day.
          UPLOADS_PER_DAY: "1000000",
          SUPABASE_SECRET_KEY: inject("auth").secretKey,
          AUTH_SECRET: "test-only-auth-secret-0123456789abcdef",
          // The GitHub App, against the fake GitHub API that tests/auth-setup.ts serves (tests/fake-github.ts).
          GITHUB_API_URL: inject("auth").github.apiUrl,
          GITHUB_APP_ID: inject("auth").github.appId,
          GITHUB_APP_INSTALLATION_ID: inject("auth").github.installationId,
          GITHUB_APP_PRIVATE_KEY: inject("auth").github.privateKey,
          GITHUB_REPOSITORY: inject("auth").github.repository,
          // Cloudflare Access in front of /admin, faked by tests/auth-setup.ts.
          ACCESS_TEAM_DOMAIN: inject("auth").access.teamDomain,
          ACCESS_AUD: inject("auth").access.aud,
          OWNER_EMAIL: inject("auth").access.ownerEmail,
          // Cloudflare's documented always-pass Turnstile test secret.
          TURNSTILE_SECRET: "1x0000000000000000000000000000000AA",
        },
      },
    })),
  ],
  test: {
    name,
    include,
    exclude,
    sequence: { groupOrder },
    fileParallelism,
    globalSetup: ["tests/auth-setup.ts"],
    provide: { readsPerMinute, assetsPerMinute },
    ...timeouts,
  },
});

export default defineConfig({
  test: {
    projects: [
      {
        test: { name: "node", include: nodeTests, environment: "node", ...timeouts },
      },
      workers("workers", ["tests/**/*.test.ts"], [...nodeTests, ...serialTests], 0),
      workers("serial", serialTests, [], 1, false),
    ],
  },
});
