# Open door, part 1: every merge releases and deploys itself, and the repo has a front door

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Spec: docs/specs/2026-12-13-sudo-food-open-door.md (sections 6, 7, 8, 9, the GitHub link of 1, and the joke of 3)
Spec approved: 2026-12-13
Test command: pnpm check
Plan approved: 2026-12-13 by the owner
Next: builder:build

**Goal:** A merged `feat:` or `fix:` PR tags a version, writes its GitHub release and deploys that exact commit; the repo is locked and reads like an open project.

**Architecture:** `release.yml` runs on `workflow_run` of `ci`, only for a passing push to this repo's `main`. Its `release` job cuts the tag with the pinned semantic-release binary the owner's other open repos use; its `deploy` job, which needs `release` and a new version, checks out the exact commit CI passed and runs today's deploy steps minus `pnpm check`. `deploy.yml` goes. The existing workflow guard (`tests/workflows.test.ts`) moves from `deploy.yml` to `release.yml`. Repo settings are applied with `gh` by the controller after the PR merges, each after the owner's yes.

**Tech Stack:** GitHub Actions, go-semantic-release (binary, pinned and checksummed), vitest + `yaml`, MkDocs overrides.

## Global Constraints

- Every action pinned to a 40-character SHA with its version comment (the guard in `tests/workflows.test.ts` enforces it).
- `ci.yml` keeps using no secret.
- semantic-release: `SEMREL_VERSION: v2.31.0`, `SEMREL_SHA256: b8f518b1aeb1d1742f4e6e91a179b707cea4309a64fe3854f465bf724f04f6d3` (linux_amd64), action `go-semantic-release/action@2e9dc4247a6004f8377781bef4cb9dad273a741f # v1.24.1`, `allow-initial-development-versions: true` (first tag `v0.1.0`).
- Release types: `feat` → minor, `fix` → patch while `0.x`; `docs`, `test`, `chore`, `ci`, `refactor` make no release.
- Allowed PR-title types: `feat, fix, docs, test, chore, ci, refactor, perf, build, revert`.
- Copy in the owner's voice: short, blunt lines. No person's name, handle, email, machine name or home path in any file (public repo).
- The deploy runs only the commit whose CI run passed: checkout `ref: ${{ github.event.workflow_run.head_sha }}`.

## Review Focus

1. A fork's PR from a branch named `main` must never start a release: `release` runs only when `github.event.workflow_run.event == 'push'` and `github.event.workflow_run.head_repository.full_name == github.repository`. Pinned by Task 2's guard test "a release from a fork's main".
2. A push to `main` that CI failed must not release or deploy: `conclusion == 'success'`. Pinned by Task 2's guard test.
3. A merge with only `docs:` commits must not deploy: `deploy` runs only when `needs.release.outputs.version != ''`. Pinned by Task 2's guard test.
4. A PR title like `Fix stuff` or `feat:` with no subject is refused before merge. Pinned by Task 1's unit test.
5. A PR title is attacker-controlled text: it reaches the check only through `env:`, never inside `run:`. Pinned by the existing untrusted-input guard, which Task 1 must pass.

## File map

- `scripts/pr-title.ts` (create): `conventionalTitle(title: string): string | undefined`, the reason a title is refused, or undefined; run as `node scripts/pr-title.ts` it reads `PR_TITLE` and exits 1 with the reason.
- `tests/pr-title.test.ts` (create): its tests.
- `.github/workflows/ci.yml` (change): a `title` job on pull requests.
- `.github/workflows/codeql.yml` (create): CodeQL for `javascript-typescript`, on PRs, pushes to `main` and weekly.
- `.github/dependabot.yml` (create): npm, github-actions and pip (`/site`), weekly, grouped like the owner's other repos.
- `.github/workflows/release.yml` (create): the `release` and `deploy` jobs.
- `.github/workflows/deploy.yml` (delete).
- `tests/workflows.test.ts` (change): the deploy guard reads `release.yml`'s `deploy` job and gains the release guards.
- `README.md` (change), `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `.github/ISSUE_TEMPLATE/{bug.yml,recipe.yml,feature.yml,config.yml}`, `.github/pull_request_template.md` (create).
- `tests/front-door.test.ts` (create): the front-door files exist and say what the spec says.
- `site/overrides/main.html` (change): the footer links to the repo.
- `e2e/site.spec.ts` (change): the footer link.
- `docs/runbooks/go-live.md` (change): deploys come from releases; how to re-run a failed deploy.

---

### Task 1: CI refuses a PR whose title is not a Conventional Commit, and CodeQL and Dependabot run

**Files:** create `scripts/pr-title.ts`, `tests/pr-title.test.ts`, `.github/workflows/codeql.yml`, `.github/dependabot.yml`; change `.github/workflows/ci.yml`.

**Interfaces:** Produces the required check names `check`, `title`, `CodeQL` for Task 5's ruleset.

- [ ] **Step 1: Failing test** `tests/pr-title.test.ts`:
  - `conventionalTitle("fix(db): a new recipe counts as one draft")` → `undefined`
  - `conventionalTitle("feat!: drop /v1")` → `undefined`
  - `conventionalTitle("Fix stuff")` → contains `"type"`
  - `conventionalTitle("feat:")` and `conventionalTitle("feat: ")` → contains `"subject"`
  - `conventionalTitle("wip: x")` → contains `"feat, fix"` (lists the allowed types)
  - `conventionalTitle("fix: a\nb")` → contains `"one line"`
- [ ] **Step 2:** `pnpm vitest run tests/pr-title.test.ts` fails: cannot find `scripts/pr-title.ts`.
- [ ] **Step 3:** Write `scripts/pr-title.ts` with the Global Constraints' type list; when run directly, read `process.env.PR_TITLE`, print the reason and exit 1, else exit 0.
- [ ] **Step 4:** Add to `ci.yml` a job `title` (name `title`), `if: github.event_name == 'pull_request'`, steps: checkout (pinned, `persist-credentials: false`), setup-node 24 (pinned), `node scripts/pr-title.ts` with `env: PR_TITLE: ${{ github.event.pull_request.title }}`. Write `codeql.yml` after the owner's other repos' (init + analyze pinned to `github/codeql-action@1bd86f2fdb4b86187fa4059f16f31a3202acc9ea # v4.39.4`, `languages: javascript-typescript`, `queries: security-and-quality`, job permissions `security-events: write, contents: read`). Write `dependabot.yml` (npm `/`, github-actions `/`, pip `/site`; weekly; groups patches/minor/major for npm and pip, one group for actions). Make `tests/workflows.test.ts`'s permission guard accept `security-events: write` only in `codeql.yml`'s analyze job.
- [ ] **Step 5:** `pnpm vitest run tests/pr-title.test.ts tests/workflows.test.ts` passes.
- [ ] **Step 6:** Commit `ci: refuse a pull request whose title is not a Conventional Commit, and run CodeQL and Dependabot`.

### Task 2: A green push to main tags a release and deploys that commit

**Files:** create `.github/workflows/release.yml`; delete `.github/workflows/deploy.yml`; change `tests/workflows.test.ts`, `docs/runbooks/go-live.md`.

**Interfaces:** Consumes `ci.yml`'s workflow name `ci`.

- [ ] **Step 1: Failing tests** in `tests/workflows.test.ts`: rename the deploy guard to read `release.yml` and its job `deploy`, and add, under "the workflow guard refuses":
  - "a release that does not wait for a passing push of this repo's main": the `release` job's `if` must contain `workflow_run.conclusion == 'success'`, `workflow_run.event == 'push'` and `workflow_run.head_repository.full_name == github.repository`; the trigger must be `workflow_run` of `[ci]`, `branches: [main]`, `types: [completed]`.
  - "a deploy that runs without a new version": `deploy.needs` includes `release` and `deploy.if` contains `needs.release.outputs.version != ''`.
  - "a deploy of anything but the commit CI passed": the deploy job's checkout has `ref: ${{ github.event.workflow_run.head_sha }}`.
  - "a deploy that runs the suite again": no `pnpm check` and no Playwright install in the deploy job.
  - "write permissions anywhere but the release job": only `jobs.release.permissions` may be `{ contents: write }`; the workflow is `{ contents: read }`.
  - "a semantic-release binary that is not checksummed": `release.yml` holds the Global Constraints' `SEMREL_VERSION` and `SEMREL_SHA256` and a `sha256sum -c` step before the action.
  - "deploy.yml still exists": `existsSync(".github/workflows/deploy.yml")` is false.
  Keep every existing deploy assertion (order: `pnpm build:site`, `scripts/check-captcha.ts`, `supabase db push`, `pnpm seed:photos`, `wrangler deploy`; secrets; `environment: production`; concurrency `deploy`, never cancelled), minus `pnpm check`.
- [ ] **Step 2:** `pnpm vitest run tests/workflows.test.ts` fails: no `release.yml`.
- [ ] **Step 3:** Write `release.yml`: `on: workflow_run` as above; `permissions: contents: read`; job `release` (`if` as above, `permissions: contents: write`, checkout `ref: head_sha`, `fetch-depth: 0`, `persist-credentials: false`; fetch and verify the binary as the owner's other repos do; `go-semantic-release/action` with `bin`, `allow-initial-development-versions: true`, `changelog-file: .release-notes.md`, no hooks; output `version`); job `deploy` (`needs: release`, `if` as above, `environment: production`, concurrency `deploy` not cancelled, checkout `ref: head_sha`, then today's `deploy.yml` steps from pnpm setup onward, without `pnpm check` and without the Playwright install). Delete `deploy.yml`.
- [ ] **Step 4:** `pnpm vitest run tests/workflows.test.ts` passes.
- [ ] **Step 5:** In `docs/runbooks/go-live.md`, replace "deploy on push to main" wording with: a passing push to `main` releases and deploys; a failed deploy is re-run with "Re-run failed jobs" on that release run, which deploys the same commit and cuts no second tag.
- [ ] **Step 6:** Commit `feat(ci): a passing push to main tags a release and deploys that commit`.

### Task 3: The repo has a front door

**Files:** `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `.github/ISSUE_TEMPLATE/*`, `.github/pull_request_template.md`, `tests/front-door.test.ts`.

- [ ] **Step 1: Failing test** `tests/front-door.test.ts`:
  - each of the files above exists;
  - `README.md` starts with an `<img` of `site/overrides/favicon.svg` (the fork logo), holds the joke block from the spec (the three lines starting `$ sudo food carbonara --for 2`) and the line "It's not a shell command. Say it to your assistant.";
  - `README.md` has no "developer mode", and its ChatGPT line says Business or Enterprise, as `site/overrides/home.html` does;
  - `README.md` holds the agent prompt exactly as the spec's section 2 gives it;
  - `SECURITY.md` names "private security advisory" and not an email address;
  - no file holds a person's name, a handle, an email or `/home/` (scan against the patterns the repo's deny check uses).
- [ ] **Step 2:** `pnpm vitest run tests/front-door.test.ts` fails.
- [ ] **Step 3:** Write the files. README in the owner's voice, opening with the spec's lines ("I love to cook. I hate maintaining recipes and their 1000 variations." … "No app. No subscription. No ads. No bullshit."), then badges (CI, latest release, licence, MCP address), the joke, "Connect any assistant" (three steps + the agent prompt), "Run it" (today's Develop section), "Contribute", licences. CONTRIBUTING: issues first; small PRs with a test; PR title is a Conventional Commit (types from Global Constraints); `pnpm check` before pushing; no signing key needed. CODE_OF_CONDUCT: Contributor Covenant 2.1, contact by private advisory. Issue templates as YAML forms: bug, recipe correction (recipe slug, what is wrong, what you measured), feature; `config.yml` disables blank issues and links security reports to advisories. PR template: what a person can now do, how it was tested.
- [ ] **Step 4:** `pnpm vitest run tests/front-door.test.ts` passes.
- [ ] **Step 5:** Commit `docs: the repo opens with the logo, the joke and how to connect any assistant`.

### Task 4: The site's footer links to the source

**Files:** `site/overrides/main.html`, `e2e/site.spec.ts`.

- [ ] **Step 1: Failing test** in `e2e/site.spec.ts`: on `/` and on one docs page, the footer has a link named `source` with `href="https://github.com/blox-eng/sudofood"`.
- [ ] **Step 2:** `pnpm exec playwright test e2e/site.spec.ts` fails.
- [ ] **Step 3:** Add `<a href="https://github.com/blox-eng/sudofood">source</a>` to the footer's second span.
- [ ] **Step 4:** The e2e test passes.
- [ ] **Step 5:** Commit `feat(site): the footer links to the source`.

### Task 5: Repo settings (controller, after the PR merges, each after the owner's yes)

No code. The controller shows each call, waits for the owner's yes, runs it, and quotes the result:
1. `gh api -X PATCH repos/blox-eng/sudofood` with `allow_merge_commit=false allow_rebase_merge=false allow_squash_merge=true delete_branch_on_merge=true homepage=https://sudo.food squash_merge_commit_title=PR_TITLE`.
2. Topics: `gh api -X PUT repos/blox-eng/sudofood/topics` with `names: [mcp, recipes, cooking, cloudflare-workers, supabase, open-data]`.
3. Ruleset `main` on `refs/heads/main`: deletion, non_fast_forward, required_linear_history, pull_request (0 approvals, thread resolution), required_status_checks `check`, `title`, `CodeQL` (strict); bypass: repository admin role, mode `always` (the spec's emergency bypass).
4. Ruleset `release tags` on `refs/tags/v*`: deletion, non_fast_forward.
5. Secret scanning, push protection: `PATCH repos/blox-eng/sudofood` `security_and_analysis`. Dependabot alerts: `PUT .../vulnerability-alerts`; security updates: `PUT .../automated-security-fixes`.
6. Done when: a `git push --force` to `main` from a scratch clone is refused (run with the owner's yes, against a throwaway commit that is never pushed elsewhere), and `gh api repos/blox-eng/sudofood/rulesets` lists both.

### Task 6: Review

- [ ] Load `builder:review` on the branch with the spec and `pnpm check`; save the review.

## Spec check (this part)

| Spec line | Task |
|---|---|
| A merged `fix:` PR produces a tag, a release and a deploy; a `docs:` PR produces none | Task 2 |
| Force push refused; failing `check` cannot merge; a pushed test secret is blocked | Task 5 |
| CONTRIBUTING, SECURITY, CODE_OF_CONDUCT, issue templates, topics, homepage | Tasks 3 and 5 |
| README opens with the logo and the joke; ChatGPT note matches the site | Task 3 |
| The site's footer links to the GitHub repo | Task 4 |

## Changes from the spec

- No `CODEOWNERS`: the org has no teams, and the only owner entry would be a person's username, which the public repo must not hold. The ruleset needs no code owner review, so nothing depends on it. (Call, 2026-12-13.)

- The spec ships locks first. The ruleset's required checks must name jobs that exist, so the settings come after this PR merges (Task 5). Until then `main` stays as it is today.

## Later parts (own plans, written when this one ships)

2. Landing page for any assistant, agent prompt, joke on the page, `llms.txt`.
3. Photos on, recipe pages, sitemap, canonical URLs, `robots.txt`.
4. Rate-limit exemption.
5. Adapters and migration rules.
6. Deslop pass.
