import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { unstable_readConfig } from "wrangler";
import { siteVars } from "../scripts/build-site.ts";
import { isPlaceholder, photosReady, readHosts } from "../src/config.ts";

// wrangler.jsonc's env.production: what `wrangler deploy` and `pnpm build:site` read with CLOUDFLARE_ENV=production.
const path = join(import.meta.dirname, "..", "wrangler.jsonc");
const local = unstable_readConfig({ config: path });
const production = unstable_readConfig({ config: path, env: "production" });
const vars = production.vars as Record<string, string>;

describe("env.production", () => {
  it("puts the site, REST and MCP on three different https hosts", () => {
    const hosts = readHosts(vars);
    expect(hosts).toEqual({ site: "https://sudo.food", api: "https://api.sudo.food", mcp: "https://mcp.sudo.food" });
    expect(new Set([hosts.site, new URL(hosts.api).origin, new URL(hosts.mcp).origin]).size).toBe(3);
  });

  it("serves the three hosts as custom domains, and nothing on workers.dev or preview URLs", () => {
    expect(production.routes).toEqual([
      { pattern: "sudo.food", custom_domain: true },
      { pattern: "api.sudo.food", custom_domain: true },
      { pattern: "mcp.sudo.food", custom_domain: true },
    ]);
    expect(production.workers_dev).toBe(false);
    expect(production.preview_urls).toBe(false);
  });

  it("builds the site for production before each deploy, so a local build in dist/ never ships", () => {
    expect(production.build.command).toBe("CLOUDFLARE_ENV=production pnpm build:site");
    // wrangler dev runs the build of the config it reads: the local one builds nothing.
    expect(local.build.command).toBeUndefined();
  });

  it("turns on the zone's image transformations, which only the production zone has", () => {
    expect(vars.IMAGE_TRANSFORMS).toBe("on");
    expect(local.vars.IMAGE_TRANSFORMS).toBeUndefined();
  });

  it("keeps the Worker's name, so its Durable Objects stay the same namespace", () => {
    expect(production.name).toBe("sudofood");
  });

  it("has every var, binding and required secret of the local Worker", () => {
    expect(Object.keys(vars).sort()).toEqual([...Object.keys(local.vars), "API_URL", "MCP_URL", "SUPABASE_PUBLISHABLE_KEY", "IMAGE_TRANSFORMS"].sort());
    expect(production.ratelimits).toEqual(local.ratelimits);
    expect(production.durable_objects).toEqual(local.durable_objects);
    expect(local.version_metadata).toEqual({ binding: "CF_VERSION_METADATA" });
    expect(production.version_metadata).toEqual(local.version_metadata);
    expect(production.secrets).toEqual(local.secrets);
    expect(production.assets).toEqual(local.assets);
    expect(production.triggers).toEqual(local.triggers);
    expect(production.migrations).toEqual(local.migrations);
  });

  // The Storage S3 key may come after go-live: until it is set, photos answer 503 photos-not-ready.
  it("requires the secrets the Worker cannot start without, and no GitHub App", () => {
    expect(production.secrets?.required).toEqual([
      "AUTH_SECRET",
      "TURNSTILE_SECRET",
      "SUPABASE_SECRET_KEY",
      "ACCESS_TEAM_DOMAIN",
      "ACCESS_AUD",
      "OWNER_EMAIL",
    ]);
  });

  it("the production config has its Storage region", () => {
    expect(vars.SUPABASE_S3_REGION).toBe("eu-central-1");
    expect(photosReady({ SUPABASE_S3_REGION: vars.SUPABASE_S3_REGION!, SUPABASE_S3_ACCESS_KEY_ID: "k", SUPABASE_S3_SECRET_ACCESS_KEY: "s" })).toBe(true);
  });

  it("holds no local address", () => {
    for (const [name, value] of Object.entries(vars)) expect(value, name).not.toMatch(/localhost|127\.0\.0\.1/);
  });
});

describe("a production build", () => {
  const configWith = (supabase: string, more: Record<string, string> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "sudofood-env-"));
    const file = join(dir, "wrangler.jsonc");
    writeFileSync(
      file,
      JSON.stringify({
        name: "x",
        main: "src/index.ts",
        compatibility_date: "2026-12-03",
        vars: { PUBLIC_ORIGIN: "http://localhost:8787" },
        env: { production: { vars: { PUBLIC_ORIGIN: "https://sudo.food", SUPABASE_URL: supabase, ...more } } },
      }),
    );
    return { dir, file };
  };

  it("refuses a go-live placeholder that is still there, naming it", () => {
    const { dir, file } = configWith("GO-LIVE: the Supabase project URL");
    try {
      expect(() => siteVars(file, "production")).toThrow("env.production still holds go-live placeholders: SUPABASE_URL.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the environment's own values once they are filled in", () => {
    const { dir, file } = configWith("https://abc.supabase.co");
    try {
      expect(siteVars(file, "production")).toEqual({ PUBLIC_ORIGIN: "https://sudo.food", SUPABASE_URL: "https://abc.supabase.co" });
      expect(siteVars(file, undefined)).toEqual({ PUBLIC_ORIGIN: "http://localhost:8787" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("warns, and builds, while only the photos' region waits for its value", () => {
    const region = "GO-LIVE: the Supabase project's region, such as eu-central-1";
    const { dir, file } = configWith("https://abc.supabase.co", { SUPABASE_S3_REGION: region });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(siteVars(file, "production")).toEqual({ PUBLIC_ORIGIN: "https://sudo.food", SUPABASE_URL: "https://abc.supabase.co", SUPABASE_S3_REGION: region });
      expect(warn).toHaveBeenCalledWith(
        "env.production still holds the go-live placeholder of SUPABASE_S3_REGION: photos stay off until it is set (docs/runbooks/go-live.md, Switch photos on).",
      );
    } finally {
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("of the real wrangler.jsonc fails while any placeholder but the photos' region is left", () => {
    const left = Object.keys(vars).filter((name) => name !== "SUPABASE_S3_REGION" && isPlaceholder(vars[name]!));
    if (left.length > 0) expect(() => siteVars(path, "production")).toThrow(`placeholders: ${left.join(", ")}.`);
    else expect(siteVars(path, "production")).toEqual(vars);
  });
});

describe("Supabase Auth's sign-in limits", () => {
  // The Worker calls /otp and /verify itself, so these per-address limits count every cook signing in through it together.
  it("allow at least Supabase's defaults, locally and in the go-live runbook", () => {
    const root = join(import.meta.dirname, "..");
    const config = readFileSync(join(root, "supabase", "config.toml"), "utf8");
    const runbook = readFileSync(join(root, "docs", "runbooks", "go-live.md"), "utf8");
    for (const [local, hosted] of [["token_verifications", "rate_limit_verify"], ["sign_in_sign_ups", "rate_limit_otp"]] as const) {
      const value = Number(new RegExp(`^${local} = (\\d+)$`, "m").exec(config)?.[1]);
      expect(value, local).toBeGreaterThanOrEqual(30);
      expect(Number(new RegExp(`"${hosted}": (\\d+)`).exec(runbook)?.[1]), hosted).toBe(value);
    }
  });
});

describe("the go-live runbook", () => {
  it("says how to switch photos on after go-live: three secrets, then the deploy again", () => {
    const runbook = readFileSync(join(import.meta.dirname, "..", "docs", "runbooks", "go-live.md"), "utf8");
    const section = runbook.split("### Switch photos on")[1]?.split("\n### ")[0] ?? "";
    for (const words of ["SUPABASE_S3_REGION", "wrangler secret put", "gh secret set", "SUPABASE_S3_ACCESS_KEY_ID", "SUPABASE_S3_SECRET_ACCESS_KEY", "uploads the library's photos"]) {
      expect(section, words).toContain(words);
    }
  });
});
