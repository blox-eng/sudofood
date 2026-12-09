import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";

if (!existsSync("dist")) {
  mkdirSync("dist");
  writeFileSync("dist/index.html", "<!doctype html>\n<title>sudo.food</title>\n<p>site not built</p>\n");
  // The Worker's own pages load these fonts from the site, built or not.
  cpSync("site/overrides/assets/fonts", "dist/assets/fonts", { recursive: true });
}
