import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

type Step = { name?: string; run?: string };
type Job = { permissions?: unknown; steps?: Step[] };
type Workflow = { on?: unknown; permissions?: unknown; concurrency?: unknown; jobs?: Record<string, Job> };

const deploySecrets = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "SUPABASE_ACCESS_TOKEN", "SUPABASE_DB_PASSWORD", "SUPABASE_PROJECT_REF"];

// An action pinned to a full commit SHA, with the release it is in as a comment: `uses: owner/repo@<sha> # v1.2.3`.
const pinned = /^\s*-?\s*uses:\s*[\w.-]+\/[\w./-]+@[0-9a-f]{40}\s+#\s*v\d+\.\d+\.\d+\s*$/;
// github.event.*, github.head_ref and inputs are set by whoever opens the pull request or starts the run.
const untrusted = /\$\{\{[^}]*\b(github\.event\.|github\.head_ref|inputs\.)/;

function steps(workflow: Workflow): Step[] {
  return Object.values(workflow.jobs ?? {}).flatMap((job) => job.steps ?? []);
}

function permissionProblems(workflow: Workflow): string[] {
  const problems: string[] = [];
  if (JSON.stringify(workflow.permissions) !== JSON.stringify({ contents: "read" })) {
    problems.push("the workflow must set permissions to { contents: read }");
  }
  for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
    if (job.permissions === undefined) continue;
    const values = typeof job.permissions === "string" ? [job.permissions] : Object.values(job.permissions as object);
    if (values.some((value) => value !== "read" && value !== "none")) problems.push(`job ${name} asks for more than read permissions`);
  }
  return problems;
}

function commonProblems(text: string): string[] {
  const problems: string[] = [];
  const workflow = parse(text) as Workflow;
  if (text.includes("pull_request_target")) problems.push("pull_request_target runs a stranger's pull request with secrets");
  for (const line of text.split("\n").filter((line) => /^\s*-?\s*uses:/.test(line))) {
    if (!pinned.test(line)) problems.push(`not pinned to a commit SHA with its version: ${line.trim()}`);
  }
  for (const step of steps(workflow)) {
    if (step.run && untrusted.test(step.run)) problems.push(`untrusted input in a run script: ${step.name ?? step.run}`);
    if (step.run && /\$\{\{\s*secrets\./.test(step.run)) problems.push(`a secret written into a run script: ${step.name ?? step.run}`);
  }
  problems.push(...permissionProblems(workflow));
  return problems;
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
  const names = [...new Set([...text.matchAll(/secrets\.([A-Za-z_]+)/g)].map((match) => match[1]))].sort();
  if (JSON.stringify(names) !== JSON.stringify(deploySecrets)) problems.push(`deploy.yml must use the secrets ${deploySecrets.join(", ")}, found ${names.join(", ")}`);

  const jobs = Object.values(workflow.jobs ?? {});
  const order = ["pnpm check", "pnpm build:site", "supabase db push", "wrangler deploy"];
  const job = jobs.find((candidate) => candidate.steps?.some((step) => step.run?.includes("wrangler deploy")));
  const at = order.map((command) => job?.steps?.findIndex((step) => step.run?.includes(command)) ?? -1);
  if (at.some((index) => index < 0) || at.some((index, i) => i > 0 && index <= at[i - 1]!)) {
    problems.push(`deploy.yml must run ${order.join(", then ")} in one job, in that order`);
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
    steps:
      - uses: ${checkout}
      - run: pnpm check
      - run: pnpm build:site
      - run: pnpm exec supabase db push --remote="$SUPABASE_PROJECT_REF" --yes
        env:
          SUPABASE_ACCESS_TOKEN: \${{ secrets.SUPABASE_ACCESS_TOKEN }}
          SUPABASE_DB_PASSWORD: \${{ secrets.SUPABASE_DB_PASSWORD }}
          SUPABASE_PROJECT_REF: \${{ secrets.SUPABASE_PROJECT_REF }}
      - run: pnpm exec wrangler deploy
        env:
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
    const message = "deploy.yml must run pnpm check, then pnpm build:site, then supabase db push, then wrangler deploy in one job, in that order";
    expect(deployProblems(goodDeploy.replace("      - run: pnpm check\n", ""))).toContain(message);
    const late = goodDeploy.replace("      - run: pnpm check\n", "").replace("    steps:\n", "    steps:\n      - run: pnpm exec wrangler deploy --dry-run\n").concat("      - run: pnpm check\n");
    expect(deployProblems(late)).toContain(message);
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
});

describe("the workflows", () => {
  it("ci.yml runs pnpm check on pull requests with no secret", () => {
    expect(ciProblems(read("ci.yml"))).toEqual([]);
  });

  it("deploy.yml deploys only from main, after pnpm check", () => {
    expect(deployProblems(read("deploy.yml"))).toEqual([]);
  });
});
