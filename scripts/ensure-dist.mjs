import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";

if (!existsSync("dist")) {
  mkdirSync("dist");
  writeFileSync("dist/index.html", "<!doctype html>\n<title>sudo.food</title>\n<p>site not built</p>\n");
}

// The API links recipe photos as <origin>/photos/recipes/<id>/<file>; static assets serve them.
cpSync("recipes/photos", "dist/photos/recipes", { recursive: true });
