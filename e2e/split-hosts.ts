// Builds the site as the "split hosts" e2e project serves it (playwright.config.ts): REST and MCP on
// hosts of their own, so its pages read cook logs from the API host and its CSP lets them.
import { join, resolve } from "node:path";
import { buildSite } from "../scripts/build-site.ts";
import { readHosts } from "../src/config.ts";
import { recipes } from "../src/generated/recipes.ts";
import { splitDir, splitVars } from "./hosts.ts";

const dir = resolve(splitDir);
await buildSite({
  recipes,
  hosts: readHosts(splitVars),
  docs: join(dir, "docs"),
  out: join(dir, "dist"),
  cache: join(dir, "cache"),
});
