import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const nodeTests = [
  "tests/no-legacy.test.ts",
  "tests/photos-metadata.test.ts",
  "tests/privileged-guard.test.ts",
  "tests/recipe-schema.test.ts",
  "tests/recipes-content.test.ts",
  "tests/scale.test.ts",
];

// Tests that run on their own after the rest, one file at a time, in their own project (its setup
// signs in cooks of its own): the public feeds of cook logs, whose order every other file's writes
// change, and the daily caps for everyone, which a test lowers for a moment.
const serialTests = ["tests/logs.test.ts", "tests/caps.test.ts"];

// Generous limits: the Workers runtime's cold start runs past vitest's 5 s default on a busy machine.
const timeouts = { testTimeout: 30_000, hookTimeout: 30_000 };

// The Worker checks tokens against the test JWKS that tests/auth-setup.ts serves, and signs
// cooks in on the local stack that tests/auth-setup.ts starts. Projects of one groupOrder run together.
const workers = (name: string, include: string[], exclude: string[], groupOrder: number, fileParallelism = true) => ({
  plugins: [
    cloudflareTest(({ inject }) => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          AUTH_JWKS_URL: inject("auth").testJwksUrl,
          // Short, so a test can let an elicitation run out (tests/mcp-cook.test.ts).
          ELICIT_TIMEOUT_SECONDS: "3",
          // Test runs upload photos every run, and the daily count is shared by every run of the day.
          UPLOADS_PER_DAY: "1000000",
          SUPABASE_SECRET_KEY: inject("auth").secretKey,
          AUTH_SECRET: "test-only-auth-secret-0123456789abcdef",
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
