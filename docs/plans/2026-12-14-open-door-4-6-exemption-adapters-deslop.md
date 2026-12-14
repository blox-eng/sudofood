Spec: docs/specs/2026-12-13-sudo-food-open-door.md (parts 4 to 6: sections 10, 12 and 11)
Spec approved: 2026-12-13
Test command: pnpm check
Plan approved: no
Next: builder:build

# Open door, parts 4 to 6: the owner cooks without limits, every outside call has one door, and the code says only what it must

Three PRs, in this order: part 4 (Tasks 1 to 4), part 5 (Tasks 5 to 7), part 6 (Tasks 8 to 11). Task 12 reviews each PR before it ships.

> Part 4 (the exemption, Tasks 1–4) is replaced by docs/specs/2026-12-14-sudo-food-staircase.md (approved 2026-12-15). Parts 5 and 6 stand.

## What exists today

- **Write limits live in the database.** `private.write_refusal(cook, write_kind)` (last defined in `supabase/migrations/0021_account_daily_caps.sql`) checks four things in this order:
  1. the storage ceiling (PT507);
  2. the daily pool for everyone (PT503, "sudo.food is taking a breather…");
  3. the account's daily cap (PT429, "You've reached today's limit for your account…");
  4. the account's hourly cap (PT429).
  The caps live in `private.settings`: drafts 10 a day per account and 200 for everyone.
- **Per-minute limits live in the Worker.** `src/limits.ts` `allowed()` keys Cloudflare's rate-limit bindings by `cook:<id>` when a checked sign-in exists, and otherwise by address. `readAllowed`, `cookCallsAllowed` and `assetAllowed` take a `cookId`. `formAllowed` and the anonymous reads have no cook.
- **Owner tools are REST routes.** They live in `src/api/routes/owner.ts`, marked `x-access: "owner"`, and `addOwnerAccess` puts `cookAccess` and `ownerCheck` in front of each one. MCP exposes each route as a tool named by its `operationId`, to the owner alone (`src/mcp/server.ts:459`). `ownerOnlyMessage` is "Only sudo.food's owner can do this."
- **Outside calls already go through modules:**
  - `src/store/db.ts` (PostgREST, the cook's token);
  - `src/store/privileged.ts` (PostgREST, the service role; `tests/privileged-guard.test.ts` lists who may import it);
  - `src/storage.ts` (Storage S3);
  - `src/turnstile.ts` (siteverify);
  - `src/auth/session.ts` `auth()` (Supabase Auth).
  One more raw call reaches Supabase Auth: `src/auth/verify.ts:124` `checkSessionLive` (`fetch(config.userUrl)`). `src/auth/pages.ts:86` is browser script, not a Worker call. `env.ASSETS.fetch` and `app.fetch` are in-process. The Worker never calls Open Food Facts: the kitchen tool tells the agent to read it itself (`src/api/routes/kitchens.ts:134`). Supabase Auth sends email; the Worker sends none.
- **Tests run against the real local Supabase stack** (`pnpm db:start`). About fifteen tests wrap `globalThis.fetch` to inject one failure (a 500, an unreachable host) and pass every other call through to the stack.
- **Migrations run 0001 to 0039, with no duplicate number today.** Nothing checks for duplicates or for a migration that fails on a second run.

## File map

**Part 4: the rate-limit exemption**
- `supabase/migrations/0040_rate_exempt.sql` (create): the table `private.rate_exempt`, `write_refusal` with the exemption, and three service-role functions: `rate_exempt(account)`, `admin_add_exemption(account)` and `admin_remove_exemption(account)`.
- `supabase/tests/rate_exempt.sql` (create): pgTAP for the caps, the pools and the functions' grants.
- `src/limits.ts` (change): `allowed()` skips the binding for an exempt cook; `isExempt(env, cookId)` caches each answer for 60 s per isolate.
- `src/api/routes/owner.ts` (change): two routes, `add_exemption` and `remove_exemption`.
- `tests/exemption.test.ts` (create): the Worker side, both tools, and the 30-a-day done-when line.
- `docs/runbooks/go-live.md` (change): one step: after the deploy, the owner runs `add_exemption` with their own account id.

**Part 5: adapters and migration rules**
- `src/auth/session.ts` (change): gains `userOf(config, token)`, the one call to Supabase Auth's `/user`. `auth()` stays the adapter for the rest of Supabase Auth.
- `src/auth/verify.ts` (change): `checkSessionLive` calls `userOf`, not `fetch`.
- `tests/adapters-guard.test.ts` (create): no `fetch(` to an outside host outside the adapter files.
- `scripts/check-migrations.sh` (create): fails on two migrations with one number, and runs each migration numbered 0040 and up a second time against the local database.
- `scripts/check.sh` (change): runs `check-migrations.sh` after `db:reset`.
- `CONTRIBUTING.md` (change): the migration rules, four lines.

**Part 6: deslop**
- Files under `src/`, `scripts/`, `supabase/tests/` and `docs/`. The builder picks them by the deslop list. No migration file changes.

## Tasks

### Task 1: the database lets an exempt account past its own caps, never past the pools

Surface: Rate limits / abuse.

**Files:** `supabase/migrations/0040_rate_exempt.sql`, `supabase/tests/rate_exempt.sql`.

**Test first:** `supabase/tests/rate_exempt.sql`, with two accounts, A (exempt) and B (not exempt):
1. With A in `private.rate_exempt`, `private.write_refusal(A, 'draft')` is null after 10 draft rows in today's ledger. For B with 10 rows it is `PT429`.
2. The hourly cap, with write_kind `cook` (drafts have no hourly cap): A with `limit_cook_per_hour` `cook` rows in the last hour gets null; B gets `PT429`.
   Rows go into `private.write_ledger (user_id, kind)` the way `supabase/tests/daily_pools.sql:35` inserts them; pools are lowered the way `daily_pools.sql:51` does.
3. **Hostile:** the pool still counts A. With `limit_drafts_per_day` set to 3 and A's 3 rows in the ledger, `write_refusal(A, 'draft')` is `PT503`, and `write_refusal(B, 'draft')` is `PT503` too.
4. The storage ceiling still refuses A with `PT507`.
5. `admin_add_exemption(<random uuid>)` returns false and adds no row. `admin_add_exemption(A)` returns true. A second call returns true and adds no second row.
6. `admin_remove_exemption(A)` returns true; then `rate_exempt(A)` is false. Removing an account that is not exempt returns false.
7. **Hostile:** the `anon` and `authenticated` roles cannot execute the three functions (`function_privs_are`) and cannot select from `private.rate_exempt`.

**Run:** `pnpm db:reset && pnpm test:db`. Before: `rate_exempt.sql` fails, because the relation `private.rate_exempt` does not exist. After: all files pass.

**Do:**
- `create table if not exists private.rate_exempt (user_id uuid primary key references auth.users (id) on delete cascade, added_at timestamptz not null default now())`.
- Run `create or replace` on `private.write_refusal`, as in 0021, with one change: insert `if exists (select 1 from private.rate_exempt e where e.user_id = cook) then return; end if;` between the pool block (PT503) and the account daily block (PT429). The anonymous-report branch and the storage ceiling come before it and are unchanged; `handle` skips the pool block already and gets the same early return.
- `public.rate_exempt(account uuid) returns boolean`: stable, security definer, `search_path = ''`.
- `public.admin_add_exemption(account uuid) returns boolean`: false when `auth.users` has no such id; otherwise insert `on conflict do nothing`, then true.
- `public.admin_remove_exemption(account uuid) returns boolean`: true when it deleted a row.
- Revoke execute on all three from `public`, `anon` and `authenticated`, and grant it to `service_role`.
- The file is safe to run twice. Use `if not exists`, `create or replace` and grants. See Task 6.

**Done when:** `supabase/tests/rate_exempt.sql` passes.
**Commit:** `feat(db): an exempt account skips its own write caps, never the pools`

### Task 2: the owner adds and removes an exemption from the chat

Surface: Authorization.

**Files:** `src/api/routes/owner.ts`, `tests/exemption.test.ts`.

**Test first:** `tests/exemption.test.ts`. Use the existing owner and cook fixtures (`tests/auth-setup.ts`).
1. **Hostile:** a cook who is not the owner calls `POST /v1/owner/exemptions` with their own id. The answer is 403, code `owner-only`, and `rate_exempt` stays false for that cook.
2. The owner adds an account that does not exist (a random UUID). The answer is 404, with the message exactly "No account has that id."
3. The owner adds the cook: 200 `{ account_id, exempt: true }`. The same call again answers the same.
4. The owner sends `DELETE /v1/owner/exemptions/{id}`: 200 `{ account_id, exempt: false }`. A second delete answers 404 "That account is not exempt."
5. Over MCP, the owner's tool list holds `add_exemption` and `remove_exemption`. A cook's tool list holds neither.

**Run:** `pnpm vitest run tests/exemption.test.ts`. Before: the first test fails with 404, because the route does not exist. After: it passes.

**Do:**
- Add two routes in `owner.ts`: `add_exemption`, `POST /owner/exemptions` with `ownerWrite` and body `{ account_id: uuid }`; `remove_exemption`, `DELETE /owner/exemptions/{id}` with `{ ...ownerWrite, method: "delete" }`, as `remove_cook` does at `owner.ts:280`.
- Each calls its RPC with `privileged(env, "/rpc/admin_add_exemption", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account }) })`, as `ownerId` does. A false answer maps to the 404 above.
- The descriptions are scripts for an agent. For example: "Lets an account skip its own per-minute, hourly and daily limits. The daily pools for everyone still count it."
- Export them in the owner route list that `src/api/app.ts` passes to `addOwnerAccess` and registers, as `hideCook` and `removeCook` are.

**Done when:** the five tests pass, and `tests/mcp-parity.test.ts` and `tests/api-contract.test.ts` still pass.
**Commit:** `feat(api): the owner adds and removes rate-limit exemptions`

### Task 3: an exempt cook skips the Worker's per-minute limits

Surface: Rate limits / abuse.

**Files:** `src/limits.ts`, `tests/exemption.test.ts`.

**Test first:**
1. Exempt the cook through the RPC. Then send 125 single tool calls (one per POST, never a batch: `maxBatch` is 20) with a `cf-connecting-ip` header; 120 is `COOK_LIMIT` in `wrangler.jsonc`, read by the test from that file. None answers `rate-limited`. A cook who is not exempt gets `rate-limited` on the first call past the limit. Use the binding's limit from `wrangler.jsonc`, not a copy of the number.
2. **Hostile:** a request with no sign-in, from the same address, still meets the address limit. The exemption is never keyed by address.
3. The cache: export `resetExemptions()` from `limits.ts` (as `resetAnonymousReads` is) and call it in `beforeEach`. Remove the exemption, call `resetExemptions()`, and the next call past the limit is refused. The 60 s expiry itself is checked with `Date.now` stubbed by `vi.spyOn(Date, "now")`.
4. A failed lookup (wrap fetch: `/rpc/rate_exempt` answers 500) counts as not exempt. The call still gets its normal answer, with no 503.

**Run:** `pnpm vitest run tests/exemption.test.ts`. Before: test 1 fails with `rate-limited`. After: it passes.

**Do:**
- In `src/limits.ts`, add `isExempt(env, cookId): Promise<boolean>`. It keeps a `Map<cookId, { exempt, until }>` for 60 s. On any failure it logs one line and returns false, and it caches nothing.
- In `allowed()`, when `cookId !== undefined && await isExempt(env, cookId)`, return true before the binding.
- `limits.ts` is already on the privileged-guard list.

**Done when:** the four tests pass, and `tests/limits.test.ts` still passes.
**Commit:** `feat(limits): an exempt account skips the per-minute limits`

### Task 4: the owner's 30 recipes in a day

**Files:** `tests/exemption.test.ts`, `docs/runbooks/go-live.md`.

**Test first:** the spec's done-when line, through the REST API as a cook would call it.
- An exempt account creates 30 recipe drafts (`POST /v1/recipes`; each new recipe writes one `draft` ledger row, `supabase/tests/draft_counted_once.sql`) in one test, with no refusal. Before the loop, raise `limit_drafts_per_day` for the test and restore it after, so the 200 pool shared with other tests is not the thing measured.
- A second account that is not exempt gets 429 on its eleventh draft, with `accountDailyMessage`.
- Clean up through `stack()` (`tests/auth-setup.ts`): `set session_replication_role = replica; delete from recipes where id like 'draft-%' and author = <the two accounts>; delete from private.write_ledger where user_id in (...)`.

**Run:** `pnpm vitest run tests/exemption.test.ts`. This passes on Tasks 1 to 3, and it stays as the done-when line's guard. Prove that it can fail: remove the exemption row before the loop, and see a 429 at 11.

**Do:**
- Add the go-live step: "After the first deploy with 0040, ask your assistant to run `add_exemption` with your account id (`me` gives it)."
- No account id goes into the repo.

**Done when:** the test passes. The runbook step names no id, handle or email.
**Commit:** `test(limits): the owner adds 30 recipes in a day, a cook stops at 10`

### Task 5: Supabase Auth has one door

**Files:** `src/auth/session.ts`, `src/auth/verify.ts`, `tests/adapters-guard.test.ts`.

**Test first:** `tests/adapters-guard.test.ts`, written as `tests/privileged-guard.test.ts` is.
- List each `src/**/*.ts` file with a line matching `(?<![.\w])fetch\(` (a bare `fetch(`, so `env.ASSETS.fetch(`, `restApp.fetch(` and `handlerFor(env).fetch(` never match), leaving out `src/auth/pages.ts`, whose only one sits in the browser script.
- Expect the list to equal the adapter files: `src/store/db.ts`, `src/store/privileged.ts`, `src/storage.ts`, `src/turnstile.ts` and `src/auth/session.ts`.
- The test also asserts that the pattern finds `src/storage.ts`, so an empty match means something.

**Run:** `pnpm vitest run tests/adapters-guard.test.ts`. Before: it fails and lists `src/auth/verify.ts`. After: it passes.

**Do:**
- Add `userOf(config: AuthConfig, token: string): Promise<Response>` to `session.ts`. It makes the same request `checkSessionLive` makes today: the `authorization` header, plus `apikey` when one is set.
- `checkSessionLive` calls it. Its error mapping stays as it is.

**Done when:**
- The guard passes.
- `tests/mcp-auth.test.ts` (sign-in outage) and `tests/auth.test.ts` still pass.
- `rg 'fetch\(' src` lists outside hosts only in the five adapter files.

**Commit:** `refactor(auth): one module calls Supabase Auth`

### Task 6: a migration that shares a number or fails on a second run stops the check

**Files:** `scripts/check-migrations.sh`, `scripts/check.sh`, `tests/migrations.test.ts` (create), `tests/fixtures/migrations-dup/0001_a.sql`, `tests/fixtures/migrations-dup/0001_b.sql`, `tests/fixtures/migrations-ok/0001_a.sql`, `tests/fixtures/migrations-ok/0002_b.sql` (create, each `select 1;`).

**Test first:** `tests/migrations.test.ts` runs `sh scripts/check-migrations.sh --numbers-only <folder>` (node `child_process.spawnSync`; `tests/library-photos.test.ts:94` runs psql the same way) on two fixture folders:
- `tests/fixtures/migrations-dup/`, with `0001_a.sql` and `0001_b.sql`: exit 1, and the output names `0001`;
- `tests/fixtures/migrations-ok/`: exit 0.

**Run:** `pnpm vitest run tests/migrations.test.ts`. Before: it fails, because the script does not exist. After: it passes.

**Do:**
- `check-migrations.sh [--numbers-only] [dir]`. Step one: a duplicate 4-digit prefix in `dir` (default `supabase/migrations`) exits 1 and names it.
- Step two, skipped with `--numbers-only`: for each file numbered `0040` or higher, run `psql "$DB_URL" -v ON_ERROR_STOP=1 -q -f <file>` once more, where `DB_URL=$(supabase status -o env | sed -n 's/^DB_URL="\(.*\)"$/\1/p')` (psql is at /usr/bin/psql locally and on the CI runner image). A failure exits 1 and names the file.
- `check.sh` runs `sh scripts/check-migrations.sh` on the line after `pnpm db:reset`, before `pnpm test`.
- 0040 passes it, because Task 1 wrote it to be safe to run twice.

**Done when:** the test passes, and `pnpm check` runs the script and passes.
**Commit:** `ci: a duplicate migration number or a migration that fails twice stops the check`

### Task 7: the migration rules are written where contributors read them

**Files:** `CONTRIBUTING.md`.

**Check, not a test:** `rg -n "run twice" CONTRIBUTING.md` finds nothing before the change and one line after it.

**Do:** add four lines under the PR rules:
- a migration is safe to run twice where Postgres allows it;
- a backfill touches only the rows that need it;
- no table rewrite under load;
- each migration has its own number, and `pnpm check` enforces the first and the last.

**Commit:** `docs: the migration rules`

### Tasks 8 to 11: deslop, one area per commit

Each task follows the same steps:
1. Record the counts of `pnpm check`: vitest passed and skipped, pgTAP, and e2e.
2. Go over the area with the spec's list (section 11): a comment that restates the line under it; code no path reaches; an export no file imports (for each `export`, `rg -l '<name>' src tests scripts` finds only its own file); an option no caller passes; filler words ("simply", "basically", "just", "in order to"). Remove only those; a comment that says why stays.
3. Run `pnpm check` again. The counts are the same or higher, and no test file loses an assertion.

The tasks:
- **Task 8, `src/`.** Commit: `refactor(src): cut what the code does not need`.
- **Task 9, `scripts/`.** Commit: `refactor(scripts): cut what the scripts do not need`.
- **Task 10, `supabase/tests/`.** Never touch a file in `supabase/migrations/`. Commit: `test(db): cut what the database tests do not need`.
- **Task 11, `docs/`, except `docs/specs/` and `docs/plans/`.** Those are records. Commit: `docs: cut filler`.

**Guard for all four:** `git diff --stat main -- supabase/migrations` is empty, and the counts hold.

### Task 12: review each part before it ships

For each PR, after the plan is approved (header line `Plan approved:`), load `builder:review` with this plan, the spec and `pnpm check`. Part 4's review runs the security pass: Authorization and Rate limits are touched.

## Lens findings

- **Scope, part 5.** Four of the five adapters already exist. The work is one stray call (Task 5), a guard (Task 5) and the migration check (Task 6).
  The spec line "each adapter has an in-memory fake that the tests use" does not fit this repo. The tests run against the real local Supabase stack and wrap `fetch` only to inject a failure. A fake PostgREST would test a copy of the database, not its policies and triggers.
  Change: no fakes are planned. This goes to Calls for the owner, because it changes a spec line.
- **Scope, part 4.** One table and two routes are the minimum. There is no `list_exemptions` tool. The owner sees an account's exemption when they add or remove it, and the spec asks for two tools.
  No change, because the spec names two.
- **Architecture.** The exemption has one owner: the table. The Worker only reads it, through a 60 s cache.
  A failure in production: the lookup times out on every request, and an exempt owner is limited like a cook. That is safe, because it fails closed into the normal limits. Task 3, test 4 covers it.
- **Regression.** `write_refusal` changes for every write. Tests that keep it: `supabase/tests/rate_limits.sql`, `supabase/tests/daily_*.sql`, `tests/limits.test.ts` and `tests/daily-pools.test.ts`. Task 1 copies the 0021 body and adds one early return, so the order of the other checks does not move.
- **Performance.** `allowed()` adds at most one RPC per cook per 60 s per isolate. The read is a primary-key lookup.
- **MCP activity cap.** `limit_mcp_activity_per_day` (2,000) protects storage, not writes. A call past the cap still answers, and only its activity row is dropped.
  No change: the exempt owner keeps it, because 30 recipes is about 100 calls.
- **Design.** Only the two tool answers are new. Each refusal names its cause: "No account has that id." and "That account is not exempt." A non-owner gets the existing owner-only message.

## Calls

- **The in-memory fakes of spec section 12 are cut.** Reason: see the Lens findings, part 5. The cost if wrong: an adapter swap later needs its fake written then. The owner's yes needed.
- **The tool names are `add_exemption` and `remove_exemption`.** The spec does not name them.
- **The re-run check covers migrations from 0040.** The old ones stay as they are (the spec's non-goal). A few of them are not safe to run twice.

## Spec check

| Spec line | Task |
|---|---|
| The owner's account adds 30 recipes in a day with no refusal; a second account still stops at 10 | Task 4 |
| `rg 'fetch\(' src` finds calls to outside hosts only inside the adapters | Task 5 |
| After the deslop pass, `pnpm check` passes with the same test count or more | Tasks 8–11 |
| Anti-goal: the exemption lets an account write past the daily pools | Task 1, test 3 |
| Anti-goal: a non-owner adds an exemption | Task 2, test 1; Task 1, test 7 |
| Anti-goal: the deslop pass changes behaviour | Tasks 8–11 guard |
| Anti-goal: a file names a person, an email, a machine or a home path | Task 4 (no id in the runbook); a deny-list grep before each commit |
| Section 10: "No account has that id." | Task 2, test 2 |
| Section 10: the edge rule still applies to everyone | no change (`scripts/edge-rate-rule.sh` keys by address); Task 3, test 2 |
| Section 12: migration rules (safe twice, backfills, no rewrite, unique numbers) | Tasks 6 and 7 |
| Section 11: no edit of applied migrations | Task 10 guard |
| Surface, Authorization: the tools are owner-only | Task 2 |
| Surface, Rate limits: an exempt account is still counted | Task 1, test 3 |

## Cold read

2026-12-14, one fresh reader (under 300 lines). Its paraphrase matched the plan. Its 14 gaps, all fixed in the plan: Task 1 hourly test names `cook`, the exact place of the early return, `write_ledger` and the pgTAP pattern; Task 2 the delete method, the route list in `app.ts`, the RPC call; Task 3 the cache reset, the batch limit and the 120; Task 4 draft rows and cleanup; Task 5 `userOf`'s argument and the guard regex; Task 6 the DB URL, the fixtures, the test file and the line in `check.sh`; Tasks 8–11 the deslop list inlined, and no `tsc` claim; Task 12 the approval first.
