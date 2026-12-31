import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The files that may use the service client, which row-level security does not stop. Each has its reason.
const allowed = [
  // The hourly cron: the keep-alive query, the wrong-code counter's old rows and the files no attachment needs.
  "src/index.ts",
  "src/auth/pages.ts", // the wrong-code counter
  "src/api/routes/cooks.ts", // a cook's retry_of, read for its own cook alone; the resolved body and step marks, which only the Worker writes
  // The caller's own cook saved as their variation, moved out of cooks.ts: its credit, its link to the cook
  // and its publish, which only the Worker writes, each filtered to the caller or to the draft it just made.
  "src/api/save-variation.ts",
  "src/api/routes/attachments.ts", // the caller's own file, read for them alone; the confirm, which only the Worker writes after its checks
  "src/photos/link.ts", // the photo link: a file for the user of the one cook its signed token names, linked to that cook alone
  "src/api/routes/admin.ts", // /admin, behind Cloudflare Access: drafts, reports, publishing and hiding; and the web report form's report
  "src/api/routes/owner.ts", // the owner's account id, by OWNER_EMAIL, through the service role's lookup alone; the activity record's view
  "src/limits.ts", // the pool of anonymous reads for the day, counted in the database
  "src/mcp/activity.ts", // one activity row for each tool call, written after the answer
  // A draft by its exact id, which row-level security shows to its author alone: one row, never a
  // list; the techniques a readable recipe names, by their exact ids, for its failure modes; and the
  // link ids of codes a cook sends, since only the Worker makes a link (0029).
  "src/api/routes/catalog.ts",
  "src/api/routes/recipes.ts",
  "src/api/routes/reference.ts",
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
