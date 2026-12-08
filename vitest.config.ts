import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const nodeTests = [
  "tests/no-legacy.test.ts",
  "tests/photos-metadata.test.ts",
  "tests/recipe-schema.test.ts",
  "tests/recipes-content.test.ts",
  "tests/scale.test.ts",
];

// Generous limits: the Workers runtime's cold start runs past vitest's 5 s default on a busy machine.
const timeouts = { testTimeout: 30_000, hookTimeout: 30_000 };

export default defineConfig({
  test: {
    projects: [
      {
        test: { name: "node", include: nodeTests, environment: "node", ...timeouts },
      },
      {
        // The Worker checks tokens against the test JWKS that tests/auth-setup.ts serves.
        plugins: [
          cloudflareTest(({ inject }) => ({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: { bindings: { AUTH_JWKS_URL: inject("auth").testJwksUrl } },
          })),
        ],
        test: {
          name: "workers",
          include: ["tests/**/*.test.ts"],
          exclude: nodeTests,
          globalSetup: ["tests/auth-setup.ts"],
          ...timeouts,
        },
      },
    ],
  },
});
