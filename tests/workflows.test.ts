import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { unstable_readConfig } from "wrangler";
import { isPlaceholder } from "../src/config.ts";

type Env = { env?: Record<string, unknown> };
type Step = Env & { name?: string; run?: string; uses?: string; with?: Record<string, unknown>; if?: unknown; "continue-on-error"?: unknown };
type Job = Env & { permissions?: unknown; steps?: Step[]; uses?: string; environment?: unknown; if?: unknown; "continue-on-error"?: unknown };
type Workflow = Env & { on?: unknown; permissions?: unknown; concurrency?: unknown; jobs?: Record<string, Job> };

const deploySecrets = [
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_TOKEN",
  "SUPABASE_ACCESS_TOKEN",
  "SUPABASE_DB_URL",
  "SUPABASE_PROJECT_REF",
  "SUPABASE_S3_ACCESS_KEY_ID",
  "SUPABASE_S3_SECRET_ACCESS_KEY",
  "SUPABASE_SECRET_KEY",
];
// The keys that write the library's photos, which the photo seed alone needs.
const seedSecrets = ["SUPABASE_SECRET_KEY", "SUPABASE_S3_ACCESS_KEY_ID", "SUPABASE_S3_SECRET_ACCESS_KEY"];

// An action pinned to a full commit SHA, with the release it is in as a comment: `uses: owner/repo@<sha> # v1.2.3`.
// The parsed `uses` is checked, so flow style (`- { uses: ... }`) cannot slip past; the comment only exists in the text.
const pinned = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/;
const versioned = (uses: string, text: string) => new RegExp(`uses:\\s*${uses.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\s+#\\s*v\\d+\\.\\d+\\.\\d+\\s*$`, "m").test(text);
// github.event.*, github.head_ref and inputs are set by whoever opens the pull request or starts the run.
const untrusted = /\$\{\{[^}]*\b(github\.event\.|github\.head_ref|inputs\.)/;

function steps(workflow: Workflow): Step[] {
  return Object.values(workflow.jobs ?? {}).flatMap((job) => job.steps ?? []);
}

// CodeQL's analyze job may write security-events (it uploads the alerts), and nothing else may.
function permissionProblems(workflow: Workflow, mayWriteSecurityEvents: string[] = []): string[] {
  const problems: string[] = [];
  if (JSON.stringify(workflow.permissions) !== JSON.stringify({ contents: "read" })) {
    problems.push("the workflow must set permissions to { contents: read }");
  }
  for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
    if (job.permissions === undefined) continue;
    const granted = typeof job.permissions === "string" ? { all: job.permissions } : (job.permissions as Record<string, string>);
    const askedMore = Object.entries(granted).some(([scope, value]) => {
      if (value === "read" || value === "none") return false;
      return !(scope === "security-events" && value === "write" && mayWriteSecurityEvents.includes(name));
    });
    if (askedMore) problems.push(`job ${name} asks for more than read permissions`);
  }
  return problems;
}

function commonProblems(text: string, mayWriteSecurityEvents: string[] = []): string[] {
  const problems: string[] = [];
  const workflow = parse(text) as Workflow;
  if (text.includes("pull_request_target")) problems.push("pull_request_target runs a stranger's pull request with secrets");
  const jobs = Object.values(workflow.jobs ?? {});
  for (const uses of [...jobs, ...steps(workflow)].map((item) => item.uses).filter((uses) => uses !== undefined)) {
    if (!pinned.test(uses) || !versioned(uses, text)) problems.push(`not pinned to a commit SHA with its version: ${uses}`);
  }
  for (const step of steps(workflow)) {
    if (step.uses?.startsWith("actions/checkout@") && step.with?.["persist-credentials"] !== false) problems.push("actions/checkout must set persist-credentials: false");
    if (step.run && untrusted.test(step.run)) problems.push(`untrusted input in a run script: ${step.name ?? step.run}`);
    if (step.run && /\$\{\{\s*secrets\./.test(step.run)) problems.push(`a secret written into a run script: ${step.name ?? step.run}`);
  }
  problems.push(...permissionProblems(workflow, mayWriteSecurityEvents));
  return problems;
}

function codeqlProblems(text: string): string[] {
  return commonProblems(text, ["analyze"]);
}

function ciProblems(text: string): string[] {
  const problems = commonProblems(text);
  const workflow = parse(text) as Workflow;
  const on = workflow.on as Record<string, unknown> | null;
  if (!on || typeof on !== "object" || !("pull_request" in on)) problems.push("ci.yml must run on pull_request");
  if (/\bsecrets\b|github\.token|GITHUB_TOKEN/.test(text)) problems.push("ci.yml must not use a secret");
  if (!steps(workflow).some((step) => step.run?.includes("pnpm check"))) problems.push("ci.yml must run pnpm check");
  return problems;
}

// The path of each value that names a secret, e.g. `jobs.deploy.steps.4.env.CLOUDFLARE_API_TOKEN`.
function secretPaths(value: unknown, path = ""): string[] {
  if (typeof value === "string") return /\bsecrets\b/.test(value) ? [path] : [];
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, inner]) => secretPaths(inner, path ? `${path}.${key}` : key));
}

function deployProblems(text: string): string[] {
  const problems = commonProblems(text);
  const workflow = parse(text) as Workflow;
  if (JSON.stringify(workflow.on) !== JSON.stringify({ push: { branches: ["main"] } })) {
    problems.push("deploy.yml must run only on push to main");
  }
  const concurrency = workflow.concurrency as { group?: string; "cancel-in-progress"?: boolean } | undefined;
  if (!concurrency?.group || concurrency["cancel-in-progress"] !== false) {
    problems.push("deploy.yml needs a concurrency group that never cancels a deploy in progress");
  }
  const names = [...new Set([...text.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((match) => match[1]))].sort();
  if (JSON.stringify(names) !== JSON.stringify(deploySecrets)) problems.push(`deploy.yml must use the secrets ${deploySecrets.join(", ")}, found ${names.join(", ")}`);

  if (/toJSON\(\s*secrets\s*\)|\bsecrets\s*\[/.test(text)) problems.push("toJSON(secrets) or secrets[...] hands over more than one named secret");

  const jobs = Object.values(workflow.jobs ?? {});
  const order = ["pnpm check", "pnpm build:site", "scripts/check-captcha.ts", "supabase db push", "pnpm seed:photos", "wrangler deploy"];
  const job = jobs.find((candidate) => candidate.steps?.some((step) => step.run?.includes("wrangler deploy")));
  const at = order.map((command) => job?.steps?.findIndex((step) => step.run?.includes(command)) ?? -1);
  if (at.some((index) => index < 0) || at.some((index, i) => i > 0 && index <= at[i - 1]!)) {
    problems.push(`deploy.yml must run ${order.join(", then ")} in one job, in that order`);
  }
  const environment = job?.environment;
  if (environment !== "production" && (environment as { name?: unknown } | undefined)?.name !== "production") {
    problems.push("the deploy job must run in the production environment");
  }

  // The site build, the photo seed and the Worker deploy take wrangler.jsonc's env.production; pnpm check keeps the local values.
  const build = job?.steps?.find((step) => step.run?.includes("pnpm build:site"));
  const seed = job?.steps?.find((step) => step.run?.includes("pnpm seed:photos"));
  const deploy = job?.steps?.find((step) => step.run?.includes("wrangler deploy"));
  if (build?.env?.CLOUDFLARE_ENV !== "production") problems.push("the site build must select production with CLOUDFLARE_ENV: production");
  if (seed?.env?.CLOUDFLARE_ENV !== "production") problems.push("the photo seed must select production with CLOUDFLARE_ENV: production");
  if (deploy?.env?.CLOUDFLARE_ENV !== "production" && !/(?:--env[ =]|-e )production(?:\s|$)/.test(deploy?.run ?? "")) {
    problems.push("the Worker deploy must select production with CLOUDFLARE_ENV: production or --env production");
  }
  const check = job?.steps?.find((step) => step.run?.includes("pnpm check"));
  if ([workflow, job, check].some((item) => item?.env?.CLOUDFLARE_ENV !== undefined)) {
    problems.push("CLOUDFLARE_ENV belongs on the site build, the photo seed and the Worker deploy only, so pnpm check runs with the local values");
  }

  // The steps that reach a hosted service, and the only ones a secret may reach.
  const targets = (job?.steps ?? []).filter((step) => order.slice(2).some((command) => step.run?.includes(command)));
  const push = targets.find((step) => step.run?.includes("supabase db push"));
  // The session pooler URL names one database, and needs no access token: GitHub's runners have no IPv6 for the direct host.
  const targetFlags = push?.run?.match(/--(?:remote|linked|local|db-url)\b/g) ?? [];
  if (push && (!push.run!.includes('--remote="$SUPABASE_DB_URL"') || targetFlags.length !== 1 || push.run!.includes("--include-seed"))) {
    problems.push('the db push must name its database with --remote="$SUPABASE_DB_URL" alone, and never --include-seed');
  }
  const pushSecrets = Object.entries(push?.env ?? {}).filter(([, value]) => /\bsecrets\b/.test(String(value)));
  const urlOnlyInPush = [...text.matchAll(/secrets\.SUPABASE_DB_URL\b/g)].length === 1 && push?.env?.SUPABASE_DB_URL === "${{ secrets.SUPABASE_DB_URL }}";
  if (!urlOnlyInPush || pushSecrets.length !== 1) problems.push("SUPABASE_DB_URL belongs in the db push step's env alone");
  for (const name of seedSecrets) {
    const once = [...text.matchAll(new RegExp(`secrets\\.${name}\\b`, "g"))].length === 1;
    if (!once || seed?.env?.[name] !== `\${{ secrets.${name} }}`) problems.push(`${name} belongs in the photo seed step's env alone`);
  }
  if (targets.some((step) => step.if !== undefined)) problems.push("the captcha check, the db push, the photo seed and the Worker deploy take no if:");
  for (const item of [...jobs, ...steps(workflow)]) {
    if (item["continue-on-error"] !== undefined && item["continue-on-error"] !== false) problems.push("continue-on-error lets a failed deploy step pass");
    if (/always\(\)/.test(String(item.if ?? ""))) problems.push("always() runs a step after pnpm check failed");
  }
  for (const path of secretPaths(workflow)) {
    const [, jobName, index, key] = /^jobs\.([^.]+)\.steps\.(\d+)\.(env)\.[^.]+$/.exec(path) ?? [];
    const step = key && workflow.jobs?.[jobName!]?.steps?.[Number(index)];
    if (!step || !targets.includes(step)) problems.push(`a secret outside the step env of the captcha check, the db push, the photo seed or the Worker deploy: ${path}`);
  }
  return problems;
}

const read = (name: string) => readFileSync(`.github/workflows/${name}`, "utf8");

const checkout = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1";
const goodDeploy = `
on:
  push:
    branches: [main]
permissions:
  contents: read
concurrency:
  group: deploy
  cancel-in-progress: false
jobs:
  deploy:
    runs-on: ubuntu-24.04
    environment: production
    steps:
      - uses: ${checkout}
        with:
          persist-credentials: false
      - run: pnpm check
      - run: pnpm build:site
        env:
          CLOUDFLARE_ENV: production
      - run: node scripts/check-captcha.ts
        env:
          SUPABASE_ACCESS_TOKEN: \${{ secrets.SUPABASE_ACCESS_TOKEN }}
          SUPABASE_PROJECT_REF: \${{ secrets.SUPABASE_PROJECT_REF }}
      - run: pnpm exec supabase db push --remote="$SUPABASE_DB_URL" --yes
        env:
          SUPABASE_DB_URL: \${{ secrets.SUPABASE_DB_URL }}
      - run: pnpm seed:photos
        env:
          CLOUDFLARE_ENV: production
          SUPABASE_SECRET_KEY: \${{ secrets.SUPABASE_SECRET_KEY }}
          SUPABASE_S3_ACCESS_KEY_ID: \${{ secrets.SUPABASE_S3_ACCESS_KEY_ID }}
          SUPABASE_S3_SECRET_ACCESS_KEY: \${{ secrets.SUPABASE_S3_SECRET_ACCESS_KEY }}
      - run: pnpm exec wrangler deploy
        env:
          CLOUDFLARE_ENV: production
          CLOUDFLARE_API_TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: \${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
`;
const goodCi = `
on:
  pull_request:
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-24.04
    steps:
      - uses: ${checkout}
        with:
          persist-credentials: false
      - run: pnpm check
`;

describe("the workflow guard refuses", () => {
  it("accepts the good examples", () => {
    expect(ciProblems(goodCi)).toEqual([]);
    expect(deployProblems(goodDeploy)).toEqual([]);
  });

  it("pull_request_target anywhere", () => {
    expect(ciProblems(goodCi.replace("pull_request:", "pull_request_target:"))).toContain("pull_request_target runs a stranger's pull request with secrets");
    expect(deployProblems(`${goodDeploy}# pull_request_target\n`)).toContain("pull_request_target runs a stranger's pull request with secrets");
  });

  it("a secret in ci.yml", () => {
    const leaky = `${goodCi}        env:\n          TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN }}\n`;
    expect(ciProblems(leaky)).toContain("ci.yml must not use a secret");
    expect(ciProblems(`${goodCi}        env:\n          TOKEN: \${{ github.token }}\n`)).toContain("ci.yml must not use a secret");
  });

  it("an action not pinned to a 40-character commit SHA with its version", () => {
    for (const ref of ["actions/checkout@v7", "actions/checkout@v7.0.1", "actions/checkout@3d3c42e5", "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1", "docker://alpine:3"]) {
      expect(ciProblems(goodCi.replace(checkout, ref)).join()).toContain("not pinned");
    }
  });

  it("deploy.yml on anything but a push to main", () => {
    const triggers = [
      "on:\n  push:\n    branches: [main, develop]",
      "on:\n  push:\n    branches: ['*']",
      "on:\n  push:\n    tags: [v1]",
      "on:\n  push:\n    branches: [main]\n  workflow_dispatch:",
      "on:\n  pull_request:\n    branches: [main]",
      "on: push",
    ];
    for (const trigger of triggers) {
      expect(deployProblems(goodDeploy.replace("on:\n  push:\n    branches: [main]", trigger))).toContain("deploy.yml must run only on push to main");
    }
  });

  it("deploy.yml that deploys before pnpm check, or without it", () => {
    const message = "deploy.yml must run pnpm check, then pnpm build:site, then scripts/check-captcha.ts, then supabase db push, then pnpm seed:photos, then wrangler deploy in one job, in that order";
    expect(deployProblems(goodDeploy.replace("      - run: pnpm check\n", ""))).toContain(message);
    const late = goodDeploy.replace("      - run: pnpm check\n", "").replace("    steps:\n", "    steps:\n      - run: pnpm exec wrangler deploy --dry-run\n").concat("      - run: pnpm check\n");
    expect(deployProblems(late)).toContain(message);
  });

  it("deploy.yml that deploys without checking that Supabase's sign-in captcha is on, or checks it after the db push", () => {
    const message = "deploy.yml must run pnpm check, then pnpm build:site, then scripts/check-captcha.ts, then supabase db push, then pnpm seed:photos, then wrangler deploy in one job, in that order";
    const check = /      - run: node scripts\/check-captcha\.ts\n(        .*\n)+?(?=      - )/;
    const step = check.exec(goodDeploy)![0];
    expect(deployProblems(goodDeploy.replace(step, ""))).toContain(message);
    expect(deployProblems(goodDeploy.replace(step, "").concat(step))).toContain(message);
    expect(deployProblems(goodDeploy.replace("      - run: node scripts/check-captcha.ts\n", "      - if: success()\n        run: node scripts/check-captcha.ts\n"))).toContain(
      "the captcha check, the db push, the photo seed and the Worker deploy take no if:",
    );
  });

  it("deploy.yml that deploys the Worker without the library's photos, or uploads them before the migrations", () => {
    const message = "deploy.yml must run pnpm check, then pnpm build:site, then scripts/check-captcha.ts, then supabase db push, then pnpm seed:photos, then wrangler deploy in one job, in that order";
    const step = /      - run: pnpm seed:photos\n(        .*\n)+?(?=      - )/.exec(goodDeploy)![0];
    expect(deployProblems(goodDeploy.replace(step, ""))).toContain(message);
    expect(deployProblems(goodDeploy.replace(step, "").replace("      - run: pnpm exec supabase db push", `${step}      - run: pnpm exec supabase db push`))).toContain(message);
    expect(deployProblems(goodDeploy.replace(step, "").concat(step))).toContain(message);
  });

  it("a photo seed that does not select production, or a seed key anywhere else", () => {
    const seedEnv = "        env:\n          CLOUDFLARE_ENV: production\n          SUPABASE_SECRET_KEY:";
    expect(deployProblems(goodDeploy.replace(seedEnv, "        env:\n          SUPABASE_SECRET_KEY:"))).toContain(
      "the photo seed must select production with CLOUDFLARE_ENV: production",
    );
    const key = "          SUPABASE_S3_SECRET_ACCESS_KEY: \${{ secrets.SUPABASE_S3_SECRET_ACCESS_KEY }}\n";
    expect(deployProblems(goodDeploy.replace("          CLOUDFLARE_ACCOUNT_ID:", `${key}          CLOUDFLARE_ACCOUNT_ID:`))).toContain(
      "SUPABASE_S3_SECRET_ACCESS_KEY belongs in the photo seed step's env alone",
    );
    expect(deployProblems(goodDeploy.replace(key, ""))).toContain("SUPABASE_S3_SECRET_ACCESS_KEY belongs in the photo seed step's env alone");
  });

  it("deploy.yml whose deploys can overlap or cancel each other", () => {
    const message = "deploy.yml needs a concurrency group that never cancels a deploy in progress";
    expect(deployProblems(goodDeploy.replace("concurrency:\n  group: deploy\n  cancel-in-progress: false\n", ""))).toContain(message);
    expect(deployProblems(goodDeploy.replace("cancel-in-progress: false", "cancel-in-progress: true"))).toContain(message);
  });

  it("a secret written into a run script, or one the plan does not name", () => {
    const inline = goodDeploy.replace("run: pnpm exec wrangler deploy", "run: CLOUDFLARE_API_TOKEN=${{ secrets.CLOUDFLARE_API_TOKEN }} pnpm exec wrangler deploy");
    expect(deployProblems(inline).join()).toContain("a secret written into a run script");
    expect(deployProblems(`${goodDeploy}          EXTRA: \${{ secrets.EXTRA }}\n`).join()).toContain("deploy.yml must use the secrets");
  });

  it("write permissions or no permissions", () => {
    expect(ciProblems(goodCi.replace("permissions:\n  contents: read\n", ""))).toContain("the workflow must set permissions to { contents: read }");
    expect(ciProblems(goodCi.replace("contents: read", "contents: write"))).toContain("the workflow must set permissions to { contents: read }");
    expect(ciProblems(goodCi.replace("permissions:\n  contents: read\n", "permissions: write-all\n"))).toContain("the workflow must set permissions to { contents: read }");
    expect(deployProblems(goodDeploy.replace("    runs-on:", "    permissions:\n      id-token: write\n    runs-on:"))).toContain("job deploy asks for more than read permissions");
    expect(deployProblems(goodDeploy.replace("    runs-on:", "    permissions: write-all\n    runs-on:"))).toContain("job deploy asks for more than read permissions");
  });

  it("${{ github.event.* }} and other untrusted input inside a run script", () => {
    for (const expression of ["github.event.pull_request.title", "github.event.head_commit.message", "github.head_ref", "inputs.ref"]) {
      const injected = goodCi.replace("run: pnpm check", `run: echo "\${{ ${expression} }}" && pnpm check`);
      expect(ciProblems(injected).join()).toContain("untrusted input in a run script");
    }
  });

  it("a db push that can reach another database or writes the seed", () => {
    const message = 'the db push must name its database with --remote="$SUPABASE_DB_URL" alone, and never --include-seed';
    const remote = '--remote="$SUPABASE_DB_URL"';
    expect(deployProblems(goodDeploy.replace(`${remote} `, ""))).toContain(message);
    expect(deployProblems(goodDeploy.replace(remote, "--remote"))).toContain(message);
    expect(deployProblems(goodDeploy.replace(remote, '--remote="$SUPABASE_PROJECT_REF"'))).toContain(message);
    expect(deployProblems(goodDeploy.replace(remote, "--remote=abcdefghijklmnopqrst"))).toContain(message);
    expect(deployProblems(goodDeploy.replace(remote, `${remote} --linked`))).toContain(message);
    expect(deployProblems(goodDeploy.replace(remote, `${remote} --remote=other`))).toContain(message);
    expect(deployProblems(goodDeploy.replace("--yes", "--yes --include-seed"))).toContain(message);
  });
  it("the database URL anywhere but the db push, or the db push with another secret", () => {
    const message = "SUPABASE_DB_URL belongs in the db push step's env alone";
    const url = "          SUPABASE_DB_URL: \${{ secrets.SUPABASE_DB_URL }}\n";
    expect(deployProblems(goodDeploy.replace(url, ""))).toContain(message);
    expect(deployProblems(goodDeploy.replace("          CLOUDFLARE_ACCOUNT_ID:", `${url}          CLOUDFLARE_ACCOUNT_ID:`))).toContain(message);
    expect(deployProblems(goodDeploy.replace("          SUPABASE_PROJECT_REF:", `${url}          SUPABASE_PROJECT_REF:`))).toContain(message);
    expect(deployProblems(goodDeploy.replace(url, `${url}          SUPABASE_ACCESS_TOKEN: \${{ secrets.SUPABASE_ACCESS_TOKEN }}\n`))).toContain(message);
  });

  it("a site build or a Worker deploy that does not select production", () => {
    const build = "the site build must select production with CLOUDFLARE_ENV: production";
    const deploy = "the Worker deploy must select production with CLOUDFLARE_ENV: production or --env production";
    const noBuildEnv = goodDeploy.replace("      - run: pnpm build:site\n        env:\n          CLOUDFLARE_ENV: production\n", "      - run: pnpm build:site\n");
    const noDeployEnv = goodDeploy.replace("          CLOUDFLARE_ENV: production\n          CLOUDFLARE_API_TOKEN", "          CLOUDFLARE_API_TOKEN");
    expect(deployProblems(noBuildEnv)).toContain(build);
    expect(deployProblems(goodDeploy.replace("      - run: pnpm build:site\n        env:\n          CLOUDFLARE_ENV: production\n", "      - run: pnpm build:site\n        env:\n          CLOUDFLARE_ENV: staging\n"))).toContain(build);
    expect(deployProblems(noDeployEnv)).toContain(deploy);
    expect(deployProblems(noDeployEnv.replace("run: pnpm exec wrangler deploy", "run: pnpm exec wrangler deploy --env productionx"))).toContain(deploy);
    expect(deployProblems(noDeployEnv.replace("run: pnpm exec wrangler deploy", "run: pnpm exec wrangler deploy --env production"))).toEqual([]);
  });

  it("CLOUDFLARE_ENV where pnpm check would see it", () => {
    const message = "CLOUDFLARE_ENV belongs on the site build, the photo seed and the Worker deploy only, so pnpm check runs with the local values";
    expect(deployProblems(goodDeploy.replace("jobs:\n", "env:\n  CLOUDFLARE_ENV: production\njobs:\n"))).toContain(message);
    expect(deployProblems(goodDeploy.replace("    environment: production\n", "    environment: production\n    env:\n      CLOUDFLARE_ENV: production\n"))).toContain(message);
    expect(deployProblems(goodDeploy.replace("      - run: pnpm check\n", "      - run: pnpm check\n        env:\n          CLOUDFLARE_ENV: production\n"))).toContain(message);
  });

  it("a secret anywhere but the step env of the db push or the Worker deploy", () => {
    const secret = "${{ secrets.CLOUDFLARE_API_TOKEN }}";
    const message = "a secret outside the step env of the captcha check, the db push, the photo seed or the Worker deploy";
    const outside = [
      goodDeploy.replace("jobs:\n", `env:\n  TOKEN: ${secret}\njobs:\n`),
      goodDeploy.replace("    environment: production\n", `    environment: production\n    env:\n      TOKEN: ${secret}\n`),
      goodDeploy.replace("      - run: pnpm check\n", `      - run: pnpm check\n        env:\n          TOKEN: ${secret}\n`),
      goodDeploy.replace("          persist-credentials: false\n", `          persist-credentials: false\n          token: ${secret}\n`),
    ];
    for (const workflow of outside) expect(deployProblems(workflow).join()).toContain(message);
  });

  it("all the secrets at once, or a secret picked by index", () => {
    const message = "toJSON(secrets) or secrets[...] hands over more than one named secret";
    expect(deployProblems(`${goodDeploy}          ALL: \${{ toJSON(secrets) }}\n`)).toContain(message);
    expect(deployProblems(`${goodDeploy}          ONE: \${{ secrets['CLOUDFLARE_API_TOKEN'] }}\n`)).toContain(message);
  });

  it("a deploy step that may fail and let the run go on", () => {
    const message = "continue-on-error lets a failed deploy step pass";
    expect(deployProblems(goodDeploy.replace("      - run: pnpm check\n", "      - run: pnpm check\n        continue-on-error: true\n"))).toContain(message);
    expect(deployProblems(goodDeploy.replace("      - run: pnpm exec wrangler deploy\n", "      - run: pnpm exec wrangler deploy\n        continue-on-error: true\n"))).toContain(message);
    expect(deployProblems(goodDeploy.replace("    environment: production\n", "    environment: production\n    continue-on-error: true\n"))).toContain(message);
  });

  it("always(), or any condition on the db push or the Worker deploy", () => {
    expect(deployProblems(goodDeploy.replace("      - run: pnpm build:site\n", "      - run: pnpm build:site\n        if: always()\n")).join()).toContain("always() runs a step after pnpm check failed");
    expect(deployProblems(goodDeploy.replace("    environment: production\n", "    environment: production\n    if: ${{ always() }}\n")).join()).toContain("always() runs a step after pnpm check failed");
    const message = "the captcha check, the db push, the photo seed and the Worker deploy take no if:";
    expect(deployProblems(goodDeploy.replace("      - run: pnpm exec wrangler deploy\n", "      - run: pnpm exec wrangler deploy\n        if: github.ref == 'refs/heads/main'\n"))).toContain(message);
    expect(deployProblems(goodDeploy.replace("      - run: pnpm exec supabase db push", "      - if: success()\n        run: pnpm exec supabase db push"))).toContain(message);
  });

  it("a checkout that leaves its token in the working copy", () => {
    const message = "actions/checkout must set persist-credentials: false";
    expect(ciProblems(goodCi.replace("        with:\n          persist-credentials: false\n", ""))).toContain(message);
    expect(ciProblems(goodCi.replace("persist-credentials: false", "persist-credentials: true"))).toContain(message);
    expect(deployProblems(goodDeploy.replace("persist-credentials: false", "persist-credentials: 'false'"))).toContain(message);
  });

  it("an unpinned action written in flow style", () => {
    const flow = goodCi.replace(`      - uses: ${checkout}\n        with:\n          persist-credentials: false\n`, "      - { uses: actions/checkout@v7, with: { persist-credentials: false } }\n");
    expect(ciProblems(flow).join()).toContain("not pinned");
    const shaNoVersion = goodCi.replace(`      - uses: ${checkout}\n        with:\n          persist-credentials: false\n`, "      - { uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1, with: { persist-credentials: false } }\n");
    expect(ciProblems(shaNoVersion).join()).toContain("not pinned");
  });

  it("a deploy job outside the production environment", () => {
    const message = "the deploy job must run in the production environment";
    expect(deployProblems(goodDeploy.replace("    environment: production\n", ""))).toContain(message);
    expect(deployProblems(goodDeploy.replace("environment: production", "environment: staging"))).toContain(message);
  });
});

describe("codeql.yml", () => {
  const good = read("codeql.yml");

  it("passes the common guard, with security-events: write only in the analyze job", () => {
    expect(codeqlProblems(good)).toEqual([]);
  });

  it("is refused write permission in any other job, or any other scope", () => {
    expect(commonProblems(good)).toContain("job analyze asks for more than read permissions");
    expect(codeqlProblems(good.replace("contents: read\n    steps", "contents: write\n    steps"))).toContain("job analyze asks for more than read permissions");
  });
});

describe("the workflows", () => {
  it("ci.yml runs pnpm check on pull requests with no secret", () => {
    expect(ciProblems(read("ci.yml"))).toEqual([]);
  });

  it("title.yml passes the common guard and runs the title check on a title edit", () => {
    const text = read("title.yml");
    expect(commonProblems(text)).toEqual([]);
    const workflow = parse(text) as Workflow & { on: { pull_request: { types: string[] } } };
    expect(workflow.on.pull_request.types).toContain("edited");
    expect(Object.keys(workflow.jobs ?? {})).toEqual(["title"]);
    const job = workflow.jobs!.title as Job & { name?: string };
    expect(job.name).toBe("title");
    expect(job.steps?.some((step) => step.run === "node scripts/pr-title.ts" && step.env?.PR_TITLE === "${{ github.event.pull_request.title }}")).toBe(true);
  });

  it("ci.yml has only the check job", () => {
    expect(Object.keys((parse(read("ci.yml")) as Workflow).jobs ?? {})).toEqual(["check"]);
  });

  it("deploy.yml deploys only from main, after pnpm check", () => {
    expect(deployProblems(read("deploy.yml"))).toEqual([]);
  });
});

// Photos may be switched on after go-live: the seed runs once both S3 secrets are set, and until then the
// step warns and the deploy goes on. A stand-in pnpm on PATH says what the step ran.
describe("deploy.yml's photo seed step", () => {
  const seed = steps(parse(read("deploy.yml")) as Workflow).find((step) => step.run?.includes("pnpm seed:photos"))!;

  function run(keys: { SUPABASE_S3_ACCESS_KEY_ID?: string; SUPABASE_S3_SECRET_ACCESS_KEY?: string }): string {
    const bin = mkdtempSync(join(tmpdir(), "sudofood-seed-"));
    try {
      writeFileSync(join(bin, "pnpm"), '#!/bin/sh\necho "ran pnpm $*"\n', { mode: 0o755 });
      // GitHub runs a step's script with bash -e -o pipefail; a secret that is not set arrives empty.
      return execFileSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", seed.run!], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SUPABASE_S3_ACCESS_KEY_ID: "", SUPABASE_S3_SECRET_ACCESS_KEY: "", ...keys },
        encoding: "utf8",
      });
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  }

  it("uploads the library's photos when both S3 secrets are set", () => {
    expect(run({ SUPABASE_S3_ACCESS_KEY_ID: "id", SUPABASE_S3_SECRET_ACCESS_KEY: "secret" })).toContain("ran pnpm seed:photos");
  });

  it.each([{}, { SUPABASE_S3_ACCESS_KEY_ID: "id" }, { SUPABASE_S3_SECRET_ACCESS_KEY: "secret" }])("warns and goes on without both: %o", (keys) => {
    const out = run(keys);
    expect(out).not.toContain("ran pnpm");
    expect(out).toContain("::warning::Photos aren't switched on");
  });

  // The real seed, with production's vars: it must stop before it reaches Storage or the database.
  const region = unstable_readConfig({ config: "wrangler.jsonc", env: "production" }).vars.SUPABASE_S3_REGION as string;
  it.skipIf(!isPlaceholder(region))("the photo step warns while the region is a placeholder", () => {
    const out = execFileSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", seed.run!], {
      env: { ...process.env, CLOUDFLARE_ENV: "production", SUPABASE_SECRET_KEY: "", SUPABASE_S3_ACCESS_KEY_ID: "id", SUPABASE_S3_SECRET_ACCESS_KEY: "secret" },
      encoding: "utf8",
    });
    expect(out).toContain("::warning::Photos aren't switched on");
  }, 60_000);
});
