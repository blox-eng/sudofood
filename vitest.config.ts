import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const nodeTests = [
  "tests/no-legacy.test.ts",
  "tests/photos-metadata.test.ts",
  "tests/recipe-schema.test.ts",
  "tests/recipes-content.test.ts",
  "tests/scale.test.ts",
];

export default defineConfig({
  test: {
    projects: [
      {
        test: { name: "node", include: nodeTests, environment: "node" },
      },
      {
        plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
        test: { name: "workers", include: ["tests/**/*.test.ts"], exclude: nodeTests },
      },
    ],
  },
});
