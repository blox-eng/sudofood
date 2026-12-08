import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The files that may use the service client, which row-level security does not stop. Each has its reason.
const allowed = [
  "src/index.ts", // the daily cron (Task 19)
  "src/limits.ts", // the count of photos added today, for UPLOADS_PER_DAY (Task 14)
  "src/auth/pages.ts", // the wrong-code counter
  "src/web/pages.ts", // photo attach and serving from the private bucket, the anonymous report form (Tasks 13, 16)
  "src/api/routes/admin.ts", // the owner's moderation (Task 16)
  "src/api/routes/logs.ts", // the anonymous report only (Task 16)
  // Cooks cannot write cook_sessions themselves (no skipping steps or reviving a session straight at
  // the database), so the Worker writes them, always for the verified cook alone.
  "src/api/routes/cooks.ts",
  // Cooks cannot record suggestions themselves: the Worker records one after its GitHub issue opens,
  // and gives back the cook's claim when the issue does not open.
  "src/api/routes/suggestions.ts",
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
    expect(importers).toContain("src/api/routes/cooks.ts");
  });
});
