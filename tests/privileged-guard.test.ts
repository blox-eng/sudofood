import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The files that may use the service client, which row-level security does not stop. Each has its reason.
const allowed = [
  // The daily cron: the keep-alive query and the wrong-code counter's old rows.
  "src/index.ts",
  "src/auth/pages.ts", // the wrong-code counter
  "src/api/routes/cooks.ts", // a cook's retry_of, read for its own cook alone; the resolved body and step marks, which only the Worker writes
];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

describe("the privileged client", () => {
  it("is imported only by the listed files", () => {
    const importers = sources("src").filter(
      (path) => path !== "src/store/privileged.ts" && /from\s+["'][./]*(?:\/?store\/)?privileged\.ts["']/.test(readFileSync(path, "utf8")),
    );
    expect(importers.filter((path) => !allowed.includes(path))).toEqual([]);
    // The pattern finds real imports, so an empty list above means something.
    expect(importers).toContain("src/auth/pages.ts");
  });
});
