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
        plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
        test: { name: "workers", include: ["tests/**/*.test.ts"], exclude: nodeTests, ...timeouts },
      },
    ],
  },
});
