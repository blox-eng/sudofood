import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { unstable_readConfig } from "wrangler";
import { isPlaceholder } from "../src/config.ts";
import { conventionalTitle } from "../scripts/pr-title.ts";

type Env = { env?: Record<string, unknown> };
type Step = Env & { id?: string; name?: string; run?: string; uses?: string; with?: Record<string, unknown>; if?: unknown; "continue-on-error"?: unknown };
type Job = Env & { permissions?: unknown; steps?: Step[]; uses?: string; environment?: unknown; if?: unknown; needs?: unknown; outputs?: unknown; concurrency?: unknown; "continue-on-error"?: unknown };
type Workflow = Env & { on?: unknown; permissions?: unknown; concurrency?: unknown; jobs?: Record<string, Job> };

const deploySecrets = [
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_TOKEN",
  "SUPABASE_DB_URL",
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

// CodeQL's analyze job may write security-events (it uploads the alerts), the release job may write contents (it tags and publishes), and nothing else may.
function permissionProblems(workflow: Workflow, mayWriteSecurityEvents: string[] = [], mayWriteContents: string[] = []): string[] {
  const problems: string[] = [];
  if (JSON.stringify(workflow.permissions) !== JSON.stringify({ contents: "read" })) {
    problems.push("the workflow must set permissions to { contents: read }");
  }
  for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
    if (job.permissions === undefined) continue;
    const granted = typeof job.permissions === "string" ? { all: job.permissions } : (job.permissions as Record<string, string>);
    const askedMore = Object.entries(granted).some(([scope, value]) => {
      if (value === "read" || value === "none") return false;
      if (value !== "write") return true;
      return !((scope === "security-events" && mayWriteSecurityEvents.includes(name)) || (scope === "contents" && mayWriteContents.includes(name)));
    });
    if (askedMore) problems.push(`job ${name} asks for more than read permissions`);
  }
  return problems;
}

function commonProblems(text: string, mayWriteSecurityEvents: string[] = [], mayWriteContents: string[] = []): string[] {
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
  problems.push(...permissionProblems(workflow, mayWriteSecurityEvents, mayWriteContents));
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
  problems.push(...migrationGuardProblems(workflow));
  return problems;
}

// A pull request may add migrations, never change, delete or rename one its base branch already holds.
const migrationDiff = 'git diff --name-status --diff-filter=DMR "origin/$BASE_REF...HEAD" -- supabase/migrations';
function migrationGuardProblems(workflow: Workflow): string[] {
  const message = `ci.yml must fetch the base branch and fail a pull request where ${migrationDiff} lists anything, before pnpm check, with no secret`;
  const all = steps(workflow);
  const at = all.findIndex((step) => step.run?.includes(migrationDiff));
  const guard = all[at];
  const ok =
    guard !== undefined &&
    guard.if === "github.event_name == 'pull_request'" &&
    guard.env?.BASE_REF === "${{ github.base_ref }}" &&
    /\bgit fetch\b[^\n]*\borigin\b[^\n]*\$BASE_REF/.test(guard.run!) &&
    /\bexit 1\b/.test(guard.run!) &&
    !/\|\|\s*true\b/.test(guard.run!) &&
    guard["continue-on-error"] === undefined &&
    secretPaths(guard).length === 0 &&
    at < all.findIndex((step) => step.run?.includes("pnpm check"));
  return ok ? [] : [message];
}

// The path of each value that names a secret, e.g. `jobs.deploy.steps.4.env.CLOUDFLARE_API_TOKEN`.
function secretPaths(value: unknown, path = ""): string[] {
  if (typeof value === "string") return /\bsecrets\b/.test(value) ? [path] : [];
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, inner]) => secretPaths(inner, path ? `${path}.${key}` : key));
}

const semrelVersion = "v2.31.0";
const semrelSha256 = "b8f518b1aeb1d1742f4e6e91a179b707cea4309a64fe3854f465bf724f04f6d3";
const headSha = "${{ github.event.workflow_run.head_sha }}";
// The plugins semantic-release v2.31.0 runs here, each at the version its registry served with v2.31.0,
// with the sha256 its own release publishes for linux_amd64. dir is the folder under .semrel/linux_amd64/
// it looks in (the plugin type and the name it is asked for), repo the release it comes from.
const semrelPlugins = [
  { env: "PROVIDER_GITHUB", dir: "provider-github", repo: "provider-github", version: "1.19.0", sha256: "71bdcfdc169f3d9d9b8ea4f8b7f077dfa6725775073f2b9df6dc71f28c338509" },
  { env: "CONDITION_GITHUB", dir: "condition-github", repo: "condition-github", version: "1.11.0", sha256: "768ea08b520e2dee2f082b3f92d3c3c81a31bd586822a6dabd74d1dc8db0873d" },
  { env: "COMMIT_ANALYZER", dir: "commit-analyzer-default", repo: "commit-analyzer-cz", version: "1.15.0", sha256: "992632c67f20338ff76dc81d7672f5eca51b8df3b690e5d0eb35ea4cf0a2de61" },
  { env: "CHANGELOG_GENERATOR", dir: "changelog-generator-default", repo: "changelog-generator-default", version: "1.15.0", sha256: "166ba31b826f5e60d1b53a1190b2340e989295f35a28c45d668be1679b9b18ff" },
];
// The same versions, named to semantic-release, with batch prefetch off and the registry on a closed port:
// a plugin not found in .semrel fails the run instead of being downloaded.
const semrelArguments =
  "--provider github@1.19.0 --ci-condition github@1.11.0 --commit-analyzer default@1.15.0 --changelog-generator default@1.15.0 --plugin-resolver-disable-batch-prefetch --plugin-resolver-endpoint http://127.0.0.1:9/";

function releaseProblems(text: string): string[] {
  const problems = commonProblems(text, [], ["release"]);
  const workflow = parse(text) as Workflow;
  const wanted = { workflow_run: { workflows: ["ci"], branches: ["main"], types: ["completed"] } };
  if (JSON.stringify(workflow.on) !== JSON.stringify(wanted)) problems.push("release.yml must run only when ci completes on main");
  if (JSON.stringify(Object.keys(workflow.jobs ?? {}).sort()) !== JSON.stringify(["deploy", "release"])) problems.push("release.yml must have the jobs release and deploy, and no other");
  const release = workflow.jobs?.release;
  const deploy = workflow.jobs?.deploy;

  const gate = String(release?.if ?? "");
  const gates = ["workflow_run.conclusion == 'success'", "workflow_run.event == 'push'", "workflow_run.head_repository.full_name == github.repository"];
  if (gates.some((part) => !gate.includes(part))) problems.push("the release job must run only for a passing push of this repo's main");
  if (JSON.stringify(release?.permissions) !== JSON.stringify({ contents: "write" })) problems.push("the release job needs permissions { contents: write }");
  if (JSON.stringify(release?.outputs) !== JSON.stringify({ version: "${{ steps.semrel.outputs.version }}" })) problems.push("the release job must output the version of the semantic-release step");

  const needs = ([] as string[]).concat((deploy?.needs as string | string[] | undefined) ?? []);
  if (!needs.includes("release") || !String(deploy?.if ?? "").includes("needs.release.outputs.version != ''")) {
    problems.push("the deploy job must need the release job and run only when it cut a version");
  }
  for (const [name, job] of [["release", release], ["deploy", deploy]] as const) {
    const checkout = job?.steps?.find((step) => step.uses?.startsWith("actions/checkout@"));
    if (checkout?.with?.ref !== headSha) problems.push(`the ${name} job must check out the commit CI passed`);
  }
  if (release?.steps?.find((step) => step.uses?.startsWith("actions/checkout@"))?.with?.["fetch-depth"] !== 0) problems.push("the release job must fetch the full history");
  if (deploy?.steps?.some((step) => /pnpm check|playwright/.test(step.run ?? ""))) problems.push("the deploy job must not run the suite again");
  if (JSON.stringify(deploy?.concurrency) !== JSON.stringify({ group: "deploy", "cancel-in-progress": false })) {
    problems.push("the deploy job needs a concurrency group that never cancels a deploy in progress");
  }

  const action = release?.steps?.find((step) => step.uses?.startsWith("go-semantic-release/action@"));
  // Job-level, so a run whose release job is skipped (a failed CI, a fork's main) never joins the group, where a
  // newer pending run replaces an older pending one: a skipped run would take a fresh run's place.
  if (JSON.stringify(release?.concurrency) !== JSON.stringify({ group: "release", "cancel-in-progress": false })) {
    problems.push("the release job needs a concurrency group that never cancels a release in progress");
  }
  if (workflow.concurrency !== undefined) problems.push("release.yml must have no workflow-level concurrency: a skipped run would take a fresh run's place");
  const actionAt = release?.steps?.indexOf(action!) ?? -1;
  const checksum = release?.steps?.findIndex((step) => step.run?.includes("sha256sum -c")) ?? -1;
  const checksummed = release?.steps?.[checksum];
  if (!action || checksum < 0 || checksum > actionAt || checksummed?.env?.SEMREL_VERSION !== semrelVersion || checksummed?.env?.SEMREL_SHA256 !== semrelSha256 || !action.with?.bin) {
    problems.push(`the release job must fetch semantic-release ${semrelVersion}, check its sha256 with sha256sum -c, and only then run the action with bin`);
  }
  const pluginsMessage = "the release job must fetch each semantic-release plugin at its pinned version into .semrel/linux_amd64, check its sha256 with sha256sum -c, and only then run the action";
  const checkoutAt = release?.steps?.findIndex((step) => step.uses?.startsWith("actions/checkout@")) ?? -1;
  const pluginsAt = release?.steps?.findIndex((step) => step.run?.includes(".semrel/linux_amd64/")) ?? -1;
  const plugins = release?.steps?.[pluginsAt];
  const pluginsChecked =
    plugins !== undefined &&
    /^\s*echo "\$4  \$dir\/\$file" \| sha256sum -c -$/m.test(plugins.run!) &&
    semrelPlugins.every(
      ({ env, dir, repo, version, sha256 }) =>
        plugins.env?.[`${env}_VERSION`] === version &&
        plugins.env?.[`${env}_SHA256`] === sha256 &&
        new RegExp(`^\\s*fetch ${dir} ${repo} "\\$${env}_VERSION" "\\$${env}_SHA256"$`, "m").test(plugins.run!),
    );
  if (pluginsAt <= checkoutAt || pluginsAt > actionAt || !pluginsChecked) problems.push(pluginsMessage);
  // Every download in the release job is checked before the next one starts, and before the action runs.
  for (const [at, step] of (release?.steps ?? []).entries()) {
    const lines = (step.run ?? "").split("\n");
    const downloads = lines.flatMap((line, i) => (/\b(curl|wget)\b/.test(line) ? [i] : []));
    const unchecked = downloads.some((i, n) => !lines.slice(i + 1, downloads[n + 1] ?? lines.length).some((line) => line.includes("sha256sum -c")));
    if (downloads.length > 0 && (unchecked || at > actionAt)) problems.push(`every download in the release job must be checked with sha256sum -c before the next one and before the action: ${step.name ?? step.id ?? at}`);
  }
  if (action?.with?.["custom-arguments"] !== semrelArguments) problems.push(`the semantic-release action must name its pinned plugins and never download one: custom-arguments: ${semrelArguments}`);
  const freshAt = release?.steps?.findIndex((step) => step.id === "fresh" && /\$GITHUB_SHA\b.*\$HEAD_SHA\b/.test(step.run ?? "") && step.run!.includes("fresh=true") && step.env?.HEAD_SHA === headSha) ?? -1;
  if (freshAt < 0 || freshAt > actionAt || action?.if !== "steps.fresh.outputs.fresh == 'true'") {
    problems.push("the release job must compare GITHUB_SHA with the commit CI passed before the action, and run the action only when they match");
  }
  if (action?.id !== "semrel") problems.push("the semantic-release step must have the id semrel");
  if (action?.with?.["allow-initial-development-versions"] !== true) problems.push("the release must allow initial development versions, so the first tag is v0.1.0");
  if (action?.with?.["changelog-file"] !== ".release-notes.md" || Object.keys(action?.with ?? {}).some((key) => /hook/.test(key))) problems.push("the release writes its notes to .release-notes.md and runs no hooks");

  const names = [...new Set([...text.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((match) => match[1]))].filter((name) => name !== "GITHUB_TOKEN").sort();
  if (JSON.stringify(names) !== JSON.stringify(deploySecrets)) problems.push(`release.yml must use the secrets ${deploySecrets.join(", ")}, found ${names.join(", ")}`);
  const tokenOnce = [...text.matchAll(/secrets\.GITHUB_TOKEN\b/g)].length === 1 && action?.env?.GITHUB_TOKEN === "${{ secrets.GITHUB_TOKEN }}";
  if (!tokenOnce) problems.push("GITHUB_TOKEN belongs in the semantic-release step's env alone");

  if (/toJSON\(\s*secrets\s*\)|\bsecrets\s*\[/.test(text)) problems.push("toJSON(secrets) or secrets[...] hands over more than one named secret");

  const jobs = Object.values(workflow.jobs ?? {});
  // The CLI reads supabase/config.toml for every command, db push included, and the config names
  // supabase/signing_keys.json, which only the local test setup makes: the deploy makes a throwaway one
  // first (the v0.1.0 deploy failed without it, 2026-12-13).
  const order = ["pnpm build:site", "scripts/ensure-signing-key.sh", "supabase db push", "pnpm seed:photos", "wrangler deploy"];
  const at = order.map((command) => deploy?.steps?.findIndex((step) => step.run?.includes(command)) ?? -1);
  if (at.some((index) => index < 0) || at.some((index, i) => i > 0 && index <= at[i - 1]!)) {
    problems.push(`release.yml must run ${order.join(", then ")} in the deploy job, in that order`);
  }
  const environment = deploy?.environment;
  if (environment !== "production" && (environment as { name?: unknown } | undefined)?.name !== "production") {
    problems.push("the deploy job must run in the production environment");
  }

  // The site build, the photo seed and the Worker deploy take wrangler.jsonc's env.production.
  const build = deploy?.steps?.find((step) => step.run?.includes("pnpm build:site"));
  const seed = deploy?.steps?.find((step) => step.run?.includes("pnpm seed:photos"));
  const wrangler = deploy?.steps?.find((step) => step.run?.includes("wrangler deploy"));
  if (build?.env?.CLOUDFLARE_ENV !== "production") problems.push("the site build must select production with CLOUDFLARE_ENV: production");
  if (seed?.env?.CLOUDFLARE_ENV !== "production") problems.push("the photo seed must select production with CLOUDFLARE_ENV: production");
  if (wrangler?.env?.CLOUDFLARE_ENV !== "production" && !/(?:--env[ =]|-e )production(?:\s|$)/.test(wrangler?.run ?? "")) {
    problems.push("the Worker deploy must select production with CLOUDFLARE_ENV: production or --env production");
  }
  const others = (deploy?.steps ?? []).filter((step) => ![build, seed, wrangler].includes(step));
  if ([workflow, release, deploy, ...others].some((item) => item?.env?.CLOUDFLARE_ENV !== undefined)) {
    problems.push("CLOUDFLARE_ENV belongs on the site build, the photo seed and the Worker deploy only");
  }

  // The steps that reach a hosted service, and the only ones a secret may reach.
  const targets = (deploy?.steps ?? []).filter((step) => order.slice(1).some((command) => step.run?.includes(command)));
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
  if (targets.some((step) => step.if !== undefined)) problems.push("the db push, the photo seed and the Worker deploy take no if:");
  for (const item of [...jobs, ...steps(workflow)]) {
    if (item["continue-on-error"] !== undefined && item["continue-on-error"] !== false) problems.push("continue-on-error lets a failed deploy step pass");
    if (/always\(\)/.test(String(item.if ?? ""))) problems.push("always() runs a step after a failed one");
  }
  for (const path of secretPaths(workflow)) {
    const [, jobName, index, key] = /^jobs\.([^.]+)\.steps\.(\d+)\.(env)\.[^.]+$/.exec(path) ?? [];
    const step = key && workflow.jobs?.[jobName!]?.steps?.[Number(index)];
    if (!step || (!targets.includes(step) && step !== action)) problems.push(`a secret outside the step env of the semantic-release step, the db push, the photo seed or the Worker deploy: ${path}`);
  }
  return problems;
}

const read = (name: string) => readFileSync(`.github/workflows/${name}`, "utf8");

const checkout = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1";
const goodRelease = `
on:
  workflow_run:
    workflows: [ci]
    branches: [main]
    types: [completed]
permissions:
  contents: read
jobs:
  release:
    runs-on: ubuntu-24.04
    if: github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.event == 'push' && github.event.workflow_run.head_repository.full_name == github.repository
    concurrency:
      group: release
      cancel-in-progress: false
    permissions:
      contents: write
    outputs:
      version: \${{ steps.semrel.outputs.version }}
    steps:
      - uses: ${checkout}
        with:
          ref: \${{ github.event.workflow_run.head_sha }}
          fetch-depth: 0
          persist-credentials: false
      - id: fetch
        run: |
          dest="$RUNNER_TEMP/semantic-release"
          curl -fsSL -o "$dest" "https://github.com/go-semantic-release/semantic-release/releases/download/\${SEMREL_VERSION}/semantic-release_\${SEMREL_VERSION}_linux_amd64"
          echo "\${SEMREL_SHA256}  \${dest}" | sha256sum -c -
          chmod +x "$dest"
          echo "bin=$dest" >> "$GITHUB_OUTPUT"
        env:
          SEMREL_VERSION: ${semrelVersion}
          SEMREL_SHA256: ${semrelSha256}
      - id: plugins
        run: |
          fetch() {
            dir=".semrel/linux_amd64/\$1/\$3"
            file="\${2}_v\${3}_linux_amd64"
            mkdir -p "\$dir"
            curl -fsSL -o "\$dir/\$file" "https://github.com/go-semantic-release/\$2/releases/download/v\$3/\$file"
            echo "\$4  \$dir/\$file" | sha256sum -c -
            chmod +x "\$dir/\$file"
          }
${semrelPlugins.map(({ env, dir, repo }) => `          fetch ${dir} ${repo} "$${env}_VERSION" "$${env}_SHA256"\n`).join("")}        env:
${semrelPlugins.map(({ env, version, sha256 }) => `          ${env}_VERSION: ${version}\n          ${env}_SHA256: ${sha256}\n`).join("")}      - id: fresh
        run: |
          if [ "$GITHUB_SHA" = "$HEAD_SHA" ]; then
            echo "fresh=true" >> "$GITHUB_OUTPUT"
          fi
        env:
          HEAD_SHA: \${{ github.event.workflow_run.head_sha }}
      - id: semrel
        if: steps.fresh.outputs.fresh == 'true'
        uses: go-semantic-release/action@2e9dc4247a6004f8377781bef4cb9dad273a741f # v1.24.1
        with:
          bin: \${{ steps.fetch.outputs.bin }}
          allow-initial-development-versions: true
          changelog-file: .release-notes.md
          custom-arguments: ${semrelArguments}
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
  deploy:
    runs-on: ubuntu-24.04
    needs: release
    if: needs.release.outputs.version != ''
    environment: production
    concurrency:
      group: deploy
      cancel-in-progress: false
    steps:
      - uses: ${checkout}
        with:
          ref: \${{ github.event.workflow_run.head_sha }}
          persist-credentials: false
      - run: pnpm install --frozen-lockfile
      - run: pnpm build:site
        env:
          CLOUDFLARE_ENV: production
      - run: pnpm exec sh scripts/ensure-signing-key.sh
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
      - name: A pull request never changes a migration its base branch holds
        if: github.event_name == 'pull_request'
        run: |
          git fetch --no-tags --unshallow origin "+refs/heads/$BASE_REF:refs/remotes/origin/$BASE_REF"
          changed=$(${migrationDiff})
          if [ -n "$changed" ]; then
            echo "$changed"
            exit 1
          fi
        env:
          BASE_REF: \${{ github.base_ref }}
      - run: pnpm check
`;

describe("the workflow guard refuses", () => {
  it("accepts the good examples", () => {
    expect(ciProblems(goodCi)).toEqual([]);
    expect(releaseProblems(goodRelease)).toEqual([]);
  });

  it("pull_request_target anywhere", () => {
    expect(ciProblems(goodCi.replace("pull_request:", "pull_request_target:"))).toContain("pull_request_target runs a stranger's pull request with secrets");
    expect(releaseProblems(`${goodRelease}# pull_request_target\n`)).toContain("pull_request_target runs a stranger's pull request with secrets");
  });

  it("a pull request that may change, delete or rename a migration its base branch holds", () => {
    const message = `ci.yml must fetch the base branch and fail a pull request where ${migrationDiff} lists anything, before pnpm check, with no secret`;
    const step = /      - name: A pull request never changes a migration.*\n(        .*\n)+?(?=      - )/.exec(goodCi)![0];
    expect(ciProblems(goodCi.replace(step, ""))).toContain(message);
    expect(ciProblems(goodCi.replace("--diff-filter=DMR", "--diff-filter=D"))).toContain(message);
    expect(ciProblems(goodCi.replace(" -- supabase/migrations", ""))).toContain(message);
    expect(ciProblems(goodCi.replace("            exit 1\n", ""))).toContain(message);
    expect(ciProblems(goodCi.replace("            exit 1\n", "            exit 1 || true\n"))).toContain(message);
    expect(ciProblems(goodCi.replace(/          git fetch .*\n/, ""))).toContain(message);
    expect(ciProblems(goodCi.replace("        if: github.event_name == 'pull_request'\n", ""))).toContain(message);
    expect(ciProblems(goodCi.replace("          BASE_REF: ${{ github.base_ref }}", "          BASE_REF: main"))).toContain(message);
    expect(ciProblems(goodCi.replace("        env:\n", "        continue-on-error: true\n        env:\n"))).toContain(message);
    expect(ciProblems(goodCi.replace(step, "").replace("      - run: pnpm check\n", `      - run: pnpm check\n${step}`))).toContain(message);
    const leaky = goodCi.replace("          BASE_REF: ${{ github.base_ref }}\n", "          BASE_REF: ${{ github.base_ref }}\n          TOKEN: ${{ secrets.GITHUB_TOKEN }}\n");
    expect(ciProblems(leaky)).toEqual(expect.arrayContaining([message, "ci.yml must not use a secret"]));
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

  it("a release that does not wait for a passing push of this repo's main", () => {
    const trigger = "on:\n  workflow_run:\n    workflows: [ci]\n    branches: [main]\n    types: [completed]";
    const triggers = [
      "on:\n  push:\n    branches: [main]",
      "on:\n  workflow_run:\n    workflows: [ci, other]\n    branches: [main]\n    types: [completed]",
      "on:\n  workflow_run:\n    workflows: [ci]\n    branches: [main, develop]\n    types: [completed]",
      "on:\n  workflow_run:\n    workflows: [ci]\n    types: [completed]",
      "on:\n  workflow_run:\n    workflows: [ci]\n    branches: [main]\n    types: [requested, completed]",
      "on:\n  workflow_run:\n    workflows: [ci]\n    branches: [main]",
      `${trigger}\n  workflow_dispatch:`,
    ];
    for (const other of triggers) {
      expect(releaseProblems(goodRelease.replace(trigger, other))).toContain("release.yml must run only when ci completes on main");
    }
    const gate = "the release job must run only for a passing push of this repo's main";
    const condition = /    if: github\.event\.workflow_run\.conclusion.*\n/.exec(goodRelease)![0];
    expect(releaseProblems(goodRelease.replace(condition, ""))).toContain(gate);
    expect(releaseProblems(goodRelease.replace("workflow_run.conclusion == 'success'", "workflow_run.conclusion != 'failure'"))).toContain(gate);
  });

  it("a release of a failed CI run", () => {
    const gate = "the release job must run only for a passing push of this repo's main";
    expect(releaseProblems(goodRelease.replace("github.event.workflow_run.conclusion == 'success' && ", ""))).toContain(gate);
  });

  it("a release from a fork's main", () => {
    const gate = "the release job must run only for a passing push of this repo's main";
    expect(releaseProblems(goodRelease.replace(" && github.event.workflow_run.head_repository.full_name == github.repository", ""))).toContain(gate);
    expect(releaseProblems(goodRelease.replace("github.event.workflow_run.event == 'push' && ", ""))).toContain(gate);
  });

  it("a release that can tag a commit CI did not pass", () => {
    const message = "the release job must compare GITHUB_SHA with the commit CI passed before the action, and run the action only when they match";
    const fresh = /      # semantic-release tags GITHUB_SHA.*\n.*\n      - id: fresh\n(        .*\n)+?(?=      - )/.exec(goodRelease)?.[0] ?? /      - id: fresh\n(        .*\n)+?(?=      - )/.exec(goodRelease)![0];
    expect(releaseProblems(goodRelease.replace(fresh, ""))).toContain(message);
    expect(releaseProblems(goodRelease.replace("        if: steps.fresh.outputs.fresh == 'true'\n", ""))).toContain(message);
    expect(releaseProblems(goodRelease.replace("steps.fresh.outputs.fresh == 'true'", "always()"))).toContain(message);
    expect(releaseProblems(goodRelease.replace('[ "$GITHUB_SHA" = "$HEAD_SHA" ]', "true"))).toContain(message);
    expect(releaseProblems(goodRelease.replace("          HEAD_SHA: ${{ github.event.workflow_run.head_sha }}\n", "          HEAD_SHA: ${{ github.sha }}\n"))).toContain(message);
    expect(releaseProblems(goodRelease.replace(fresh, "").replace("  deploy:\n", `${fresh}  deploy:\n`))).toContain(message);
    const inline = goodRelease.replace('"$HEAD_SHA"', '"${{ github.event.workflow_run.head_sha }}"');
    expect(releaseProblems(inline).join()).toContain("untrusted input in a run script");
  });

  it("releases that can overlap or cancel each other", () => {
    const message = "the release job needs a concurrency group that never cancels a release in progress";
    const group = "    concurrency:\n      group: release\n      cancel-in-progress: false\n";
    expect(releaseProblems(goodRelease.replace(group, ""))).toContain(message);
    expect(releaseProblems(goodRelease.replace("group: release\n      cancel-in-progress: false", "group: release\n      cancel-in-progress: true"))).toContain(message);
    expect(releaseProblems(goodRelease.replace("group: release\n", "group: other\n"))).toContain(message);
  });

  it("a workflow-level release group, which a skipped run joins and where it replaces a pending fresh run", () => {
    const message = "release.yml must have no workflow-level concurrency: a skipped run would take a fresh run's place";
    const workflowLevel = "concurrency:\n  group: release\n  cancel-in-progress: false\n";
    expect(releaseProblems(goodRelease.replace("jobs:\n", `${workflowLevel}jobs:\n`))).toContain(message);
    const moved = goodRelease.replace("    concurrency:\n      group: release\n      cancel-in-progress: false\n", "").replace("jobs:\n", `${workflowLevel}jobs:\n`);
    expect(releaseProblems(moved)).toEqual(expect.arrayContaining([message, "the release job needs a concurrency group that never cancels a release in progress"]));
  });

  it("a deploy that runs without a new version", () => {
    const message = "the deploy job must need the release job and run only when it cut a version";
    expect(releaseProblems(goodRelease.replace("    needs: release\n", ""))).toContain(message);
    expect(releaseProblems(goodRelease.replace("    if: needs.release.outputs.version != ''\n", ""))).toContain(message);
    expect(releaseProblems(goodRelease.replace("needs.release.outputs.version != ''", "needs.release.result == 'success'"))).toContain(message);
  });

  it("a deploy of anything but the commit CI passed", () => {
    const head = "          ref: ${{ github.event.workflow_run.head_sha }}\n";
    const at = goodRelease.lastIndexOf(head);
    const without = goodRelease.slice(0, at) + goodRelease.slice(at + head.length);
    expect(releaseProblems(without)).toContain("the deploy job must check out the commit CI passed");
    const other = goodRelease.slice(0, at) + "          ref: ${{ github.sha }}\n" + goodRelease.slice(at + head.length);
    expect(releaseProblems(other)).toContain("the deploy job must check out the commit CI passed");
    expect(releaseProblems(goodRelease.replace(head, ""))).toContain("the release job must check out the commit CI passed");
  });

  it("the head commit inside a run script", () => {
    const injected = goodRelease.replace("chmod +x", 'echo "${{ github.event.workflow_run.head_sha }}"\n          chmod +x');
    expect(releaseProblems(injected).join()).toContain("untrusted input in a run script");
  });

  it("a deploy that runs the suite again", () => {
    const message = "the deploy job must not run the suite again";
    const install = "      - run: pnpm install --frozen-lockfile\n";
    expect(releaseProblems(goodRelease.replace(install, `${install}      - run: pnpm check\n`))).toContain(message);
    expect(releaseProblems(goodRelease.replace(install, `${install}      - run: pnpm exec playwright install --with-deps chromium\n`))).toContain(message);
  });

  it("write permissions anywhere but the release job", () => {
    expect(releaseProblems(goodRelease.replace("permissions:\n  contents: read\n", "permissions:\n  contents: write\n"))).toContain("the workflow must set permissions to { contents: read }");
    expect(releaseProblems(goodRelease.replace("    environment: production\n", "    environment: production\n    permissions:\n      contents: write\n"))).toContain("job deploy asks for more than read permissions");
    expect(releaseProblems(goodRelease.replace("    permissions:\n      contents: write\n", "    permissions:\n      contents: write\n      id-token: write\n"))).toContain("job release asks for more than read permissions");
    expect(releaseProblems(goodRelease.replace("    permissions:\n      contents: write\n", "    permissions:\n      contents: write\n      id-token: write\n"))).toContain("the release job needs permissions { contents: write }");
    expect(releaseProblems(goodRelease.replace("    permissions:\n      contents: write\n", ""))).toContain("the release job needs permissions { contents: write }");
    expect(commonProblems(goodRelease)).toContain("job release asks for more than read permissions");
  });

  it("a semantic-release binary that is not checksummed", () => {
    const message = `the release job must fetch semantic-release ${semrelVersion}, check its sha256 with sha256sum -c, and only then run the action with bin`;
    expect(releaseProblems(goodRelease.replace(/          echo "\$\{SEMREL_SHA256\}.*\n/, ""))).toContain(message);
    expect(releaseProblems(goodRelease.replace(semrelSha256, semrelSha256.replace("b8f5", "b8f6")))).toContain(message);
    expect(releaseProblems(goodRelease.replace(`SEMREL_VERSION: ${semrelVersion}`, "SEMREL_VERSION: v2.30.0"))).toContain(message);
    expect(releaseProblems(goodRelease.replace("          bin: ${{ steps.fetch.outputs.bin }}\n", ""))).toContain(message);
    const fetch = /      - id: fetch\n(        .*\n)+?(?=      - )/.exec(goodRelease)![0];
    expect(releaseProblems(goodRelease.replace(fetch, "").replace("  deploy:\n", `${fetch}  deploy:\n`))).toContain(message);
  });

  it("a semantic-release plugin that is not pinned and checksummed before the action", () => {
    const message = "the release job must fetch each semantic-release plugin at its pinned version into .semrel/linux_amd64, check its sha256 with sha256sum -c, and only then run the action";
    const download = "every download in the release job must be checked with sha256sum -c before the next one and before the action: plugins";
    const [provider, , analyzer] = semrelPlugins;
    expect(releaseProblems(goodRelease.replace(provider!.sha256, provider!.sha256.replace("71bd", "71be")))).toContain(message);
    expect(releaseProblems(goodRelease.replace(`${analyzer!.env}_VERSION: ${analyzer!.version}`, `${analyzer!.env}_VERSION: 1.16.0`))).toContain(message);
    expect(releaseProblems(goodRelease.replace(`          fetch ${analyzer!.dir} ${analyzer!.repo} "$${analyzer!.env}_VERSION" "$${analyzer!.env}_SHA256"\n`, ""))).toContain(message);
    const check = '            echo "$4  $dir/$file" | sha256sum -c -\n';
    expect(releaseProblems(goodRelease.replace(check, ""))).toEqual(expect.arrayContaining([message, download]));
    expect(releaseProblems(goodRelease.replace(check, check.replace("sha256sum -c -", "sha256sum - || true")))).toContain(message);
    const step = /      - id: plugins\n(        .*\n)+?(?=      - )/.exec(goodRelease)![0];
    expect(releaseProblems(goodRelease.replace(step, "").replace("  deploy:\n", `${step}  deploy:\n`))).toEqual(expect.arrayContaining([message, download]));
    const checkoutStep = /      - uses: actions\/checkout@.*\n(        .*\n)+?(?=      - )/.exec(goodRelease)![0];
    expect(releaseProblems(goodRelease.replace(checkoutStep, "").replace(step, `${step}${checkoutStep}`))).toContain(message);
  });

  it("a download in the release job that is not checked before the next one", () => {
    const extra = '          curl -fsSL -o "$RUNNER_TEMP/extra" "https://example.com/extra"\n';
    const unchecked = goodRelease.replace('          chmod +x "$dest"\n', `${extra}          chmod +x "$dest"\n`);
    expect(releaseProblems(unchecked).join()).toContain("every download in the release job must be checked with sha256sum -c before the next one and before the action");
  });

  it("a semantic-release action that may pick or download its own plugins", () => {
    const message = `the semantic-release action must name its pinned plugins and never download one: custom-arguments: ${semrelArguments}`;
    expect(releaseProblems(goodRelease.replace(`          custom-arguments: ${semrelArguments}\n`, ""))).toContain(message);
    expect(releaseProblems(goodRelease.replace("--provider github@1.19.0", "--provider github"))).toContain(message);
    expect(releaseProblems(goodRelease.replace(" --plugin-resolver-endpoint http://127.0.0.1:9/", ""))).toContain(message);
    expect(releaseProblems(goodRelease.replace(" --plugin-resolver-disable-batch-prefetch", ""))).toContain(message);
    expect(releaseProblems(goodRelease.replace(semrelArguments, `${semrelArguments} --download-plugins`))).toContain(message);
    expect(releaseProblems(goodRelease.replace(semrelArguments, `${semrelArguments} --hooks exec`))).toContain(message);
  });

  it("a release that changes the semantic-release settings, or the token anywhere else", () => {
    expect(releaseProblems(goodRelease.replace("allow-initial-development-versions: true", "allow-initial-development-versions: false"))).toContain("the release must allow initial development versions, so the first tag is v0.1.0");
    expect(releaseProblems(goodRelease.replace("          changelog-file: .release-notes.md\n", "          changelog-file: .release-notes.md\n          hooks: goreleaser\n"))).toContain("the release writes its notes to .release-notes.md and runs no hooks");
    const token = "          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n";
    expect(releaseProblems(goodRelease.replace(token, ""))).toContain("GITHUB_TOKEN belongs in the semantic-release step's env alone");
    expect(releaseProblems(goodRelease.replace("          CLOUDFLARE_ACCOUNT_ID:", `${token}          CLOUDFLARE_ACCOUNT_ID:`))).toContain("GITHUB_TOKEN belongs in the semantic-release step's env alone");
    expect(releaseProblems(goodRelease.replace("      version: ${{ steps.semrel.outputs.version }}\n", ""))).toContain("the release job must output the version of the semantic-release step");
  });

  it("a db push without the CLI's local signing key", () => {
    const message = "release.yml must run pnpm build:site, then scripts/ensure-signing-key.sh, then supabase db push, then pnpm seed:photos, then wrangler deploy in the deploy job, in that order";
    expect(releaseProblems(goodRelease.replace("      - run: pnpm exec sh scripts/ensure-signing-key.sh\n", ""))).toContain(message);
  });

  it("deploy.yml still exists", () => {
    expect(existsSync(".github/workflows/deploy.yml")).toBe(false);
  });

  it("a release that deploys before it builds the site, or without it", () => {
    const message = "release.yml must run pnpm build:site, then scripts/ensure-signing-key.sh, then supabase db push, then pnpm seed:photos, then wrangler deploy in the deploy job, in that order";
    const build = "      - run: pnpm build:site\n        env:\n          CLOUDFLARE_ENV: production\n";
    expect(releaseProblems(goodRelease.replace(build, ""))).toContain(message);
    const late = goodRelease.replace(build, "").replace("      - run: pnpm install --frozen-lockfile\n", "      - run: pnpm install --frozen-lockfile\n      - run: pnpm exec wrangler deploy --dry-run\n").concat(build);
    expect(releaseProblems(late)).toContain(message);
  });

  it("a release that deploys the Worker without the library's photos, or uploads them before the migrations", () => {
    const message = "release.yml must run pnpm build:site, then scripts/ensure-signing-key.sh, then supabase db push, then pnpm seed:photos, then wrangler deploy in the deploy job, in that order";
    const step = /      - run: pnpm seed:photos\n(        .*\n)+?(?=      - )/.exec(goodRelease)![0];
    expect(releaseProblems(goodRelease.replace(step, ""))).toContain(message);
    expect(releaseProblems(goodRelease.replace(step, "").replace("      - run: pnpm exec supabase db push", `${step}      - run: pnpm exec supabase db push`))).toContain(message);
    expect(releaseProblems(goodRelease.replace(step, "").concat(step))).toContain(message);
  });

  it("a photo seed that does not select production, or a seed key anywhere else", () => {
    const seedEnv = "        env:\n          CLOUDFLARE_ENV: production\n          SUPABASE_SECRET_KEY:";
    expect(releaseProblems(goodRelease.replace(seedEnv, "        env:\n          SUPABASE_SECRET_KEY:"))).toContain(
      "the photo seed must select production with CLOUDFLARE_ENV: production",
    );
    const key = "          SUPABASE_S3_SECRET_ACCESS_KEY: \${{ secrets.SUPABASE_S3_SECRET_ACCESS_KEY }}\n";
    expect(releaseProblems(goodRelease.replace("          CLOUDFLARE_ACCOUNT_ID:", `${key}          CLOUDFLARE_ACCOUNT_ID:`))).toContain(
      "SUPABASE_S3_SECRET_ACCESS_KEY belongs in the photo seed step's env alone",
    );
    expect(releaseProblems(goodRelease.replace(key, ""))).toContain("SUPABASE_S3_SECRET_ACCESS_KEY belongs in the photo seed step's env alone");
  });

  it("a deploy whose runs can overlap or cancel each other", () => {
    const message = "the deploy job needs a concurrency group that never cancels a deploy in progress";
    expect(releaseProblems(goodRelease.replace("    concurrency:\n      group: deploy\n      cancel-in-progress: false\n", ""))).toContain(message);
    expect(releaseProblems(goodRelease.replace("group: deploy\n      cancel-in-progress: false", "group: deploy\n      cancel-in-progress: true"))).toContain(message);
  });

  it("a secret written into a run script, or one the plan does not name", () => {
    const inline = goodRelease.replace("run: pnpm exec wrangler deploy", "run: CLOUDFLARE_API_TOKEN=${{ secrets.CLOUDFLARE_API_TOKEN }} pnpm exec wrangler deploy");
    expect(releaseProblems(inline).join()).toContain("a secret written into a run script");
    expect(releaseProblems(`${goodRelease}          EXTRA: \${{ secrets.EXTRA }}\n`).join()).toContain("release.yml must use the secrets");
  });

  it("write permissions or no permissions", () => {
    expect(ciProblems(goodCi.replace("permissions:\n  contents: read\n", ""))).toContain("the workflow must set permissions to { contents: read }");
    expect(ciProblems(goodCi.replace("contents: read", "contents: write"))).toContain("the workflow must set permissions to { contents: read }");
    expect(ciProblems(goodCi.replace("permissions:\n  contents: read\n", "permissions: write-all\n"))).toContain("the workflow must set permissions to { contents: read }");
    expect(releaseProblems(goodRelease.replace("    environment: production\n", "    environment: production\n    permissions:\n      id-token: write\n"))).toContain("job deploy asks for more than read permissions");
    expect(releaseProblems(goodRelease.replace("    environment: production\n", "    environment: production\n    permissions: write-all\n"))).toContain("job deploy asks for more than read permissions");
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
    expect(releaseProblems(goodRelease.replace(`${remote} `, ""))).toContain(message);
    expect(releaseProblems(goodRelease.replace(remote, "--remote"))).toContain(message);
    expect(releaseProblems(goodRelease.replace(remote, '--remote="$SUPABASE_PROJECT_REF"'))).toContain(message);
    expect(releaseProblems(goodRelease.replace(remote, "--remote=abcdefghijklmnopqrst"))).toContain(message);
    expect(releaseProblems(goodRelease.replace(remote, `${remote} --linked`))).toContain(message);
    expect(releaseProblems(goodRelease.replace(remote, `${remote} --remote=other`))).toContain(message);
    expect(releaseProblems(goodRelease.replace("--yes", "--yes --include-seed"))).toContain(message);
  });
  it("the database URL anywhere but the db push, or the db push with another secret", () => {
    const message = "SUPABASE_DB_URL belongs in the db push step's env alone";
    const url = "          SUPABASE_DB_URL: \${{ secrets.SUPABASE_DB_URL }}\n";
    expect(releaseProblems(goodRelease.replace(url, ""))).toContain(message);
    expect(releaseProblems(goodRelease.replace("          CLOUDFLARE_ACCOUNT_ID:", `${url}          CLOUDFLARE_ACCOUNT_ID:`))).toContain(message);
    expect(releaseProblems(goodRelease.replace("          CLOUDFLARE_API_TOKEN:", `${url}          CLOUDFLARE_API_TOKEN:`))).toContain(message);
    expect(releaseProblems(goodRelease.replace("          SUPABASE_DB_URL:", "          SUPABASE_SECRET_KEY: ${{ secrets.SUPABASE_SECRET_KEY }}\n          SUPABASE_DB_URL:"))).toContain(message);
  });

  it("a site build or a Worker deploy that does not select production", () => {
    const build = "the site build must select production with CLOUDFLARE_ENV: production";
    const deploy = "the Worker deploy must select production with CLOUDFLARE_ENV: production or --env production";
    const noBuildEnv = goodRelease.replace("      - run: pnpm build:site\n        env:\n          CLOUDFLARE_ENV: production\n", "      - run: pnpm build:site\n");
    const noDeployEnv = goodRelease.replace("          CLOUDFLARE_ENV: production\n          CLOUDFLARE_API_TOKEN", "          CLOUDFLARE_API_TOKEN");
    expect(releaseProblems(noBuildEnv)).toContain(build);
    expect(releaseProblems(goodRelease.replace("      - run: pnpm build:site\n        env:\n          CLOUDFLARE_ENV: production\n", "      - run: pnpm build:site\n        env:\n          CLOUDFLARE_ENV: staging\n"))).toContain(build);
    expect(releaseProblems(noDeployEnv)).toContain(deploy);
    expect(releaseProblems(noDeployEnv.replace("run: pnpm exec wrangler deploy", "run: pnpm exec wrangler deploy --env productionx"))).toContain(deploy);
    expect(releaseProblems(noDeployEnv.replace("run: pnpm exec wrangler deploy", "run: pnpm exec wrangler deploy --env production"))).toEqual([]);
  });

  it("CLOUDFLARE_ENV where the install step would see it", () => {
    const message = "CLOUDFLARE_ENV belongs on the site build, the photo seed and the Worker deploy only";
    expect(releaseProblems(goodRelease.replace("jobs:\n", "env:\n  CLOUDFLARE_ENV: production\njobs:\n"))).toContain(message);
    expect(releaseProblems(goodRelease.replace("    environment: production\n", "    environment: production\n    env:\n      CLOUDFLARE_ENV: production\n"))).toContain(message);
    expect(releaseProblems(goodRelease.replace("      - run: pnpm install --frozen-lockfile\n", "      - run: pnpm install --frozen-lockfile\n        env:\n          CLOUDFLARE_ENV: production\n"))).toContain(message);
  });

  it("a secret anywhere but the step env of the db push or the Worker deploy", () => {
    const secret = "${{ secrets.CLOUDFLARE_API_TOKEN }}";
    const message = "a secret outside the step env of the semantic-release step, the db push, the photo seed or the Worker deploy";
    const outside = [
      goodRelease.replace("jobs:\n", `env:\n  TOKEN: ${secret}\njobs:\n`),
      goodRelease.replace("    environment: production\n", `    environment: production\n    env:\n      TOKEN: ${secret}\n`),
      goodRelease.replace("      - run: pnpm install --frozen-lockfile\n", `      - run: pnpm install --frozen-lockfile\n        env:\n          TOKEN: ${secret}\n`),
      goodRelease.replace("          persist-credentials: false\n", `          persist-credentials: false\n          token: ${secret}\n`),
    ];
    for (const workflow of outside) expect(releaseProblems(workflow).join()).toContain(message);
  });

  it("all the secrets at once, or a secret picked by index", () => {
    const message = "toJSON(secrets) or secrets[...] hands over more than one named secret";
    expect(releaseProblems(`${goodRelease}          ALL: \${{ toJSON(secrets) }}\n`)).toContain(message);
    expect(releaseProblems(`${goodRelease}          ONE: \${{ secrets['CLOUDFLARE_API_TOKEN'] }}\n`)).toContain(message);
  });

  it("a deploy step that may fail and let the run go on", () => {
    const message = "continue-on-error lets a failed deploy step pass";
    expect(releaseProblems(goodRelease.replace("      - run: pnpm install --frozen-lockfile\n", "      - run: pnpm install --frozen-lockfile\n        continue-on-error: true\n"))).toContain(message);
    expect(releaseProblems(goodRelease.replace("      - run: pnpm exec wrangler deploy\n", "      - run: pnpm exec wrangler deploy\n        continue-on-error: true\n"))).toContain(message);
    expect(releaseProblems(goodRelease.replace("    environment: production\n", "    environment: production\n    continue-on-error: true\n"))).toContain(message);
  });

  it("always(), or any condition on the db push or the Worker deploy", () => {
    expect(releaseProblems(goodRelease.replace("      - run: pnpm build:site\n", "      - run: pnpm build:site\n        if: always()\n")).join()).toContain("always() runs a step after a failed one");
    expect(releaseProblems(goodRelease.replace("    if: needs.release.outputs.version != ''\n", "    if: ${{ always() }}\n")).join()).toContain("always() runs a step after a failed one");
    const message = "the db push, the photo seed and the Worker deploy take no if:";
    expect(releaseProblems(goodRelease.replace("      - run: pnpm exec wrangler deploy\n", "      - run: pnpm exec wrangler deploy\n        if: github.ref == 'refs/heads/main'\n"))).toContain(message);
    expect(releaseProblems(goodRelease.replace("      - run: pnpm exec supabase db push", "      - if: success()\n        run: pnpm exec supabase db push"))).toContain(message);
  });

  it("a checkout that leaves its token in the working copy", () => {
    const message = "actions/checkout must set persist-credentials: false";
    expect(ciProblems(goodCi.replace("        with:\n          persist-credentials: false\n", ""))).toContain(message);
    expect(ciProblems(goodCi.replace("persist-credentials: false", "persist-credentials: true"))).toContain(message);
    expect(releaseProblems(goodRelease.replace("persist-credentials: false", "persist-credentials: 'false'"))).toContain(message);
  });

  it("an unpinned action written in flow style", () => {
    const flow = goodCi.replace(`      - uses: ${checkout}\n        with:\n          persist-credentials: false\n`, "      - { uses: actions/checkout@v7, with: { persist-credentials: false } }\n");
    expect(ciProblems(flow).join()).toContain("not pinned");
    const shaNoVersion = goodCi.replace(`      - uses: ${checkout}\n        with:\n          persist-credentials: false\n`, "      - { uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1, with: { persist-credentials: false } }\n");
    expect(ciProblems(shaNoVersion).join()).toContain("not pinned");
  });

  it("a deploy job outside the production environment", () => {
    const message = "the deploy job must run in the production environment";
    expect(releaseProblems(goodRelease.replace("    environment: production\n", ""))).toContain(message);
    expect(releaseProblems(goodRelease.replace("environment: production", "environment: staging"))).toContain(message);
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

  it("release.yml releases and deploys only a passing push of this repo's main", () => {
    expect(releaseProblems(read("release.yml"))).toEqual([]);
  });
});

// Photos may be switched on after go-live: the seed runs once both S3 secrets are set, and until then the
// step warns and the deploy goes on. A stand-in pnpm on PATH says what the step ran.
describe("release.yml's photo seed step", () => {
  const seed = steps(parse(read("release.yml")) as Workflow).find((step) => step.run?.includes("pnpm seed:photos"))!;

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

// semantic-release v2.31.0 looks for each plugin in .semrel/<os>_<arch>/<type>-<name>/<version>/ under its
// working directory. A stand-in curl on PATH writes the URL it was asked for as the file, so the step's
// layout and its checks run for real against sha256s of those stand-in files.
describe("release.yml's plugin step", () => {
  const step = (parse(read("release.yml")) as Workflow).jobs!.release!.steps!.find((s) => s.id === "plugins")!;
  const url = ({ repo, version }: (typeof semrelPlugins)[number]) => `https://github.com/go-semantic-release/${repo}/releases/download/v${version}/${repo}_v${version}_linux_amd64`;
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");

  function run(shas: Record<string, string>): { dir: string; fetched: string[]; error?: unknown } {
    const dir = mkdtempSync(join(tmpdir(), "sudofood-plugins-"));
    const bin = join(dir, "bin");
    execFileSync("mkdir", [bin]);
    writeFileSync(join(bin, "curl"), '#!/bin/sh\nwhile [ "$1" != "-o" ]; do shift; done\nprintf %s "$3" > "$2"\necho "$3" >> "$FETCHED"\n', { mode: 0o755 });
    const work = join(dir, "work");
    execFileSync("mkdir", [work]);
    const env = { ...process.env, ...step.env, ...shas, PATH: `${bin}:${process.env.PATH}`, FETCHED: join(dir, "fetched") };
    try {
      execFileSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run!], { cwd: work, env, stdio: "pipe" });
      return { dir, fetched: readFileSync(join(dir, "fetched"), "utf8").trim().split("\n") };
    } catch (error) {
      return { dir, fetched: [], error };
    }
  }
  const stand = Object.fromEntries(semrelPlugins.map((plugin) => [`${plugin.env}_SHA256`, sha(url(plugin))]));

  it("fetches each pinned plugin from its release, checks it and lays it out where semantic-release looks", () => {
    const { dir, fetched, error } = run(stand);
    try {
      expect(error).toBeUndefined();
      expect(fetched).toEqual(semrelPlugins.map(url));
      for (const plugin of semrelPlugins) {
        const file = join(dir, "work", ".semrel", "linux_amd64", plugin.dir, plugin.version, `${plugin.repo}_v${plugin.version}_linux_amd64`);
        expect(readFileSync(file, "utf8")).toBe(url(plugin));
        expect(statSync(file).mode & 0o100).not.toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops at a plugin whose sha256 does not match, before it is made executable", () => {
    const [, condition] = semrelPlugins;
    const { dir, error } = run({ ...stand, [`${condition!.env}_SHA256`]: sha("something else") });
    try {
      expect(error).toBeDefined();
      const file = join(dir, "work", ".semrel", "linux_amd64", condition!.dir, condition!.version, `${condition!.repo}_v${condition!.version}_linux_amd64`);
      expect(statSync(file).mode & 0o100).toBe(0);
      expect(existsSync(join(dir, "work", ".semrel", "linux_amd64", semrelPlugins[2]!.dir))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// A dependency bump's PR title becomes the squash commit semantic-release reads; a type that makes no release leaves a security fix undeployed.
describe("dependabot", () => {
  type Update = { "package-ecosystem": string; "commit-message"?: { prefix?: string; "prefix-development"?: string; include?: string } };
  const updates = (parse(readFileSync(".github/dependabot.yml", "utf8")) as { updates: Update[] }).updates;

  it("titles every bump as a Conventional Commit", () => {
    for (const update of updates) {
      const prefix = update["commit-message"]?.prefix;
      expect(prefix, update["package-ecosystem"]).toBeTruthy();
      expect(conventionalTitle(`${prefix}(deps): bump x`), update["package-ecosystem"]).toBeUndefined();
    }
  });

  // The Worker and CI run Node 24: types for a newer Node let code compile against APIs the runtime
  // lacks (Dependabot offered @types/node 26, declined 2026-12-13).
  it("never offers a major @types/node bump", () => {
    const npm = updates.find((u) => u["package-ecosystem"] === "npm") as Update & { ignore?: { "dependency-name": string; "update-types"?: string[] }[] };
    expect(npm.ignore).toContainEqual({ "dependency-name": "@types/node", "update-types": ["version-update:semver-major"] });
  });

  it("releases npm and pip bumps as fixes", () => {
    for (const ecosystem of ["npm", "pip"]) {
      expect(updates.find((u) => u["package-ecosystem"] === ecosystem)?.["commit-message"]?.prefix).toBe("fix");
    }
  });
});
