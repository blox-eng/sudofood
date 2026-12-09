// Writes .dev.vars for `wrangler dev` against the local Supabase stack when it is missing:
// the stack's secret key and Storage S3 keys, a random AUTH_SECRET and Cloudflare's always-pass Turnstile test secret.
// The file holds secrets: it is git-ignored and never leaves this machine.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";

if (!existsSync(".dev.vars")) {
  const status = JSON.parse(
    execFileSync("node_modules/.bin/supabase", ["status", "-o", "json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
  );
  const vars = {
    AUTH_SECRET: randomBytes(32).toString("base64url"),
    TURNSTILE_SECRET: "1x0000000000000000000000000000000AA",
    SUPABASE_SECRET_KEY: status.SECRET_KEY,
    SUPABASE_S3_ACCESS_KEY_ID: status.S3_PROTOCOL_ACCESS_KEY_ID,
    SUPABASE_S3_SECRET_ACCESS_KEY: status.S3_PROTOCOL_ACCESS_KEY_SECRET,
  };
  const text = Object.entries(vars).map(([key, value]) => `${key}=${value}\n`).join("");
  writeFileSync(".dev.vars", text, { mode: 0o600 });
}
