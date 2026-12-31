import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const nodeTests = [
  "tests/no-legacy.test.ts",
  "tests/photos-metadata.test.ts",
  "tests/recipe-photos.test.ts",
  "tests/suggest.test.ts",
  "tests/privileged-guard.test.ts",
  "tests/free-plan.test.ts",
  "tests/scale.test.ts",
  "tests/jwks.test.ts",
  "tests/site-build.test.ts",
  "tests/workflows.test.ts",
  "tests/replace.test.ts",
  "tests/changes.test.ts",
  "tests/production.test.ts",
  "tests/captcha-check.test.ts",
  "tests/lucene.test.ts",
  "tests/filter.test.ts",
  "tests/list.test.ts",
  "tests/library.test.ts",
  "tests/library-db.test.ts",
  "tests/library-diff.test.ts",
  "tests/resolve.test.ts",
  "tests/licence.test.ts",
  "tests/storage-sign.test.ts",
  "tests/front-door.test.ts",
  "tests/mantras.test.ts",
  "tests/daily-cap-words.test.ts",
  "tests/web-type-scale.test.ts",
  "tests/web-slider.test.ts",
  "tests/fetch-link.test.ts",
  "tests/eval-grade.test.ts",
];

// The files that publish drafts or library recipes. Others read the published catalog as the starter
// library, so these run after them, alone.
const publishingTests = ["tests/admin.test.ts", "tests/owner.test.ts", "tests/recipe-page.test.ts", "tests/web-recipes.test.ts", "tests/web-home.test.ts", "tests/sitemap.test.ts"];

// The photo seed's own runs, after the Workers tests: tests/auth-setup.ts seeds once for those, and
// two seeds at once would race for the same file.
const seedingTests = ["tests/library-photos.test.ts"];

// The files that set a daily pool for everyone to 0 and restore it: last, alone, so no other test's
// write meets the empty pool.
const poolTests = ["tests/daily-pools.test.ts"];

// The staircase's done-when lines, end to end: one sets the pool of drafts for everyone low, so it
// runs last, alone, after the pools restore theirs.
const staircaseTests = ["tests/staircase.test.ts"];

// READ_LIMIT per minute in tests (wrangler.jsonc says 120): the per-minute tests go one past it, and
// 10 keeps them to a dozen requests, so a slow machine finishes them well inside the timeout.
const readsPerMinute = 10;
// ANON_READ_LIMIT per minute in tests (wrangler.jsonc says 30), under readsPerMinute so a test can tell
// the two apart.
const anonReadsPerMinute = 5;
// ASSET_LIMIT per minute in tests (wrangler.jsonc says 600), above readsPerMinute as there.
const assetsPerMinute = 30;
// COOK_LIMIT per minute in tests (wrangler.jsonc says 120): two full batches of a cook's tool calls.
const cooksPerMinute = 40;

// Generous limits: the Workers runtime's cold start runs past vitest's 5 s default on a busy machine.
const timeouts = { testTimeout: 30_000, hookTimeout: 30_000 };

// The Worker checks tokens against the test JWKS that tests/auth-setup.ts serves, and signs
// cooks in on the local stack that tests/auth-setup.ts starts.
const workers = (name: string, include: string[], exclude: string[], groupOrder = 0) => ({
  plugins: [
    cloudflareTest(({ inject }) => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        ratelimits: {
          READ_LIMIT: { namespace_id: "1001", simple: { limit: readsPerMinute, period: 60 } },
          ANON_READ_LIMIT: { namespace_id: "1004", simple: { limit: anonReadsPerMinute, period: 60 } },
          ASSET_LIMIT: { namespace_id: "1003", simple: { limit: assetsPerMinute, period: 60 } },
          COOK_LIMIT: { namespace_id: "1005", simple: { limit: cooksPerMinute, period: 60 } },
        },
        bindings: {
          AUTH_JWKS_URL: inject("auth").testJwksUrl,
          SUPABASE_SECRET_KEY: inject("auth").secretKey,
          SUPABASE_S3_ACCESS_KEY_ID: inject("auth").s3.accessKeyId,
          SUPABASE_S3_SECRET_ACCESS_KEY: inject("auth").s3.secretAccessKey,
          AUTH_SECRET: "test-only-auth-secret-0123456789abcdef",
          // Cloudflare Access in front of /admin, faked by tests/auth-setup.ts.
          ACCESS_TEAM_DOMAIN: inject("auth").access.teamDomain,
          ACCESS_AUD: inject("auth").access.aud,
          OWNER_EMAIL: inject("auth").access.ownerEmail,
          // Cloudflare's documented always-pass Turnstile test secret.
          TURNSTILE_SECRET: "1x0000000000000000000000000000000AA",
          // tests/mcp-tools-dump.test.ts runs only for scripts/dump-tools.sh, which sets it to 1.
          DUMP_TOOLS: process.env.DUMP_TOOLS ?? "",
        },
      },
    })),
  ],
  test: {
    name,
    include,
    exclude,
    globalSetup: ["tests/auth-setup.ts"],
    provide: { readsPerMinute, anonReadsPerMinute, assetsPerMinute, cooksPerMinute },
    sequence: { groupOrder },
    ...timeouts,
  },
});

export default defineConfig({
  test: {
    projects: [
      {
        test: { name: "node", include: nodeTests, environment: "node", ...timeouts },
      },
      workers("workers", ["tests/**/*.test.ts"], [...nodeTests, ...publishingTests, ...seedingTests, ...poolTests, ...staircaseTests]),
      workers("publishing", publishingTests, [], 1),
      {
        test: { name: "seeding", include: seedingTests, environment: "node", sequence: { groupOrder: 2 }, ...timeouts },
      },
      workers("pools", poolTests, [], 3),
      workers("staircase", staircaseTests, [], 4),
    ],
  },
});
