import { existsSync, mkdirSync, writeFileSync } from "node:fs";

if (!existsSync("dist")) {
  mkdirSync("dist");
  writeFileSync("dist/index.html", "<!doctype html>\n<title>sudo.food</title>\n<p>site not built</p>\n");
}
