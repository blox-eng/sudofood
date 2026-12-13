# A Rejected Draft Frees Its Slug: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Spec: issue #2 (https://github.com/blox-eng/sudofood/issues/2)
Spec approved: 2026-12-13 (the owner picked #2 as the next item)
Test command: pnpm check
Plan approved: 2026-12-13 by the owner
Next: builder:build

**Goal:** The owner rejects a starter-library recipe draft, then publishes another draft under the same slug, and the publish succeeds.

**Architecture:** Only drafts whose id is already a slug hold that slug. These are the starter-library drafts from migration 0014, such as `smash-burger`. A cook's draft is `draft-<uuid>` until it is published. A new `BEFORE UPDATE OF status` trigger on `public.recipes` renames a recipe that is rejected and was never published from `<slug>` to `draft-<uuid>`. The foreign keys cascade the rename (`recipe_versions`, `cooks.recipe_draft_id`). The `uuid` column stays the same, so links that use the uuid still resolve. `private.check_slug` then finds the slug free. No TypeScript changes: `reject()` in `src/api/routes/admin.ts` already sets the recipe to `rejected`, and the trigger does the rest.

**Tech Stack:** Postgres (Supabase) migrations, pgTAP.

## Global Constraints

- A migration never edits an earlier migration. New file: `supabase/migrations/0034_rejected_draft_frees_slug.sql`.
- A published recipe's id never changes (`private.keep_published_version`, 0013).
- A recipe's `uuid` never changes (0028).
- Comments in migrations say why, in the house style: short sentences, dated incident.

## Review Focus

1. A published recipe whose newer draft is rejected keeps its slug, and the recipe stays `published`. The trigger must not fire when `current_version` is set. Covered by Task 1, test 3.
2. A rejected recipe keeps its uuid, and a lookup by that uuid still finds it as `rejected`. Covered by Task 1, test 2.
3. A cook's own draft (`draft-<uuid>` id) that is rejected keeps its id unchanged. A second rename must not stack prefixes. Covered by Task 1, test 4.
4. A rejected slug-id row already in production (none today: `select id from public.recipes where status='rejected'` returned 0 rows on 2026-12-13) is freed by the migration's one-line backfill. Covered by Task 1, step 3.

## File map

- `supabase/migrations/0034_rejected_draft_frees_slug.sql` (create): the trigger function `private.free_rejected_slug()`, its trigger on `public.recipes`, and the backfill.
- `supabase/tests/rejected_slug.sql` (create): the pgTAP tests of the issue's done-when lines and the Review Focus.

---

### Task 1: A rejected, never-published recipe gives up its slug

**Files:**
- Create: `supabase/migrations/0034_rejected_draft_frees_slug.sql`
- Test: `supabase/tests/rejected_slug.sql`

**Interfaces:**
- Consumes: `private.publish_version(recipe_id text, version integer, expected_sha256 text, slug text) returns text` (0013); `private.content_sha256(jsonb)` and `private.version_content(public.recipes, public.recipe_versions)` (0013) to compute the reviewed hash.
- Produces: `private.free_rejected_slug() returns trigger`, and the trigger `free_rejected_slug` `before update of status on public.recipes`.

- [ ] **Step 1: Write the failing test** `supabase/tests/rejected_slug.sql`, `plan(5)`, inside `begin; … rollback;`.

  Setup, as postgres:
  - A slug-id draft `pgtap-held`, with recipe status `draft` and version 1 `draft`, as 0014 seeds them.
  - A second draft `draft-<uuid>` with title `Pgtap other`, using a body like the one in `catalog.sql`.
  - A published recipe `pgtap-kept`, with version 1 published through `private.publish_version` and a version 2 draft.
  - A cook draft `draft-…` with title `Pgtap cook draft`.

  Reject the way `reject()` does, as `service_role`: `update public.recipe_versions set status='rejected' where recipe_id=<id> and version=<n> and status='draft'`, then `update public.recipes set status='rejected' where id=<id> and status='draft'`.

  Tests:
  1. `lives_ok`: after `pgtap-held` is rejected, `private.publish_version(<Pgtap other id>, 1, <its sha>, 'pgtap-held')` succeeds. *Name:* 'a slug held only by a rejected, never-published draft is free'.
  2. `results_eq`: `select status from public.recipes where uuid = <pgtap-held's uuid saved before the reject>` gives `rejected`, and its id matches `'^draft-'`. *Name:* 'the rejected draft keeps its uuid under a draft id'.
  3. `throws_ok`: reject `pgtap-kept`'s version 2 as above (its recipe row is `published`, so the second update matches no row), then `publish_version(<another draft>, 1, <sha>, 'pgtap-kept')` raises `PT409`, 'The slug pgtap-kept is in use.' *Name:* 'a published recipe keeps its slug after its newer draft is rejected'.
  4. `is`: after the cook draft is rejected, its id is the same `draft-…` as before. *Name:* 'a rejected cook draft keeps its id'.
  5. `is`: `pgtap-kept`'s status is still `published`. *Name:* 'the published recipe stays published'.

- [ ] **Step 2: Run it and see it fail**

  Run: `npx supabase test db supabase/tests/rejected_slug.sql`
  Expected: test 1 fails with `PT409: The slug pgtap-held is in use.`, and test 2 fails on the id pattern. Tests 3–5 pass.

- [ ] **Step 3: Write the migration** `supabase/migrations/0034_rejected_draft_frees_slug.sql`
  - `private.free_rejected_slug()`: plpgsql, `set search_path = ''`. When `new.status = 'rejected' and old.status = 'draft' and old.current_version is null and old.id not like 'draft-%'`, set `new.id := 'draft-' || old.uuid`. Return `new`.
  - `revoke all … from public, anon, authenticated`.
  - `create trigger free_rejected_slug before update of status on public.recipes for each row execute function private.free_rejected_slug();`
  - Backfill: `update public.recipes set id = 'draft-' || uuid where status = 'rejected' and current_version is null and id not like 'draft-%';`
  - Header comment: the 2026-12-11 `smash-burger` incident, where a rejected starter draft blocked its slug and the rows were deleted by hand. Say why the row is renamed and not deleted: it keeps the rejection on the record, and its uuid.

- [ ] **Step 4: Run the test, then the full suite**

  Run: `npx supabase db reset && npx supabase test db supabase/tests/rejected_slug.sql`
  Expected: `Result: PASS`, 5 of 5.

  Run: `pnpm check`
  Expected: exit 0.

- [ ] **Step 5: Commit** (signed, after a grep of the staged diff for private names)

  ```bash
  git add supabase/migrations/0034_rejected_draft_frees_slug.sql supabase/tests/rejected_slug.sql
  git commit -S -m "fix(db): a rejected draft that was never published frees its slug"
  ```

### Task 2: Review

- [ ] Load `builder:review` on the branch, with issue #2 as the spec and `pnpm check` as the test command. Save the review to `~/.config/builder/reviews/sudofood/<branch>.md`.

## Spec check

| Issue #2 line | Task |
|---|---|
| Reject a never-published draft, then publish another under its slug: the publish succeeds | Task 1, test 1 |
| A published recipe's slug stays taken after its newer draft is rejected | Task 1, tests 3 and 5 |
| "the rejected recipe goes" | Changed, see Calls |

## Calls

- **The rejected recipe is renamed, not deleted.** The issue says "the rejected recipe goes". A rename frees the slug just as well. It also keeps the rejection and the row's uuid, and it needs no exception to `keep_published_version`, which refuses to delete a version that is no longer a draft. Proposed, not confirmed: the owner can say "delete it" instead.
- **Only recipes.** Every starter technique and piece of equipment is published (local check, 2026-12-13: techniques 20 published, equipment 27 published, no slug-id drafts), so neither table can hold a rejected slug.
