Spec: docs/specs/2026-12-14-recipe-process-photos-and-family.md
Spec approved: 2026-12-14
Test command: pnpm check
Plan approved: 2026-12-14 by the owner
Next: builder:build

# Recipe pages show each step as it should look, the cooks' photos, and the family

## What exists today

- A version's body is JSON checked by `versionJsonSchema` (`src/domain/version.ts`, `steps.items` has `additionalProperties: false`), by `checkRecipeDraft` in `src/api/routes/recipes.ts`, and by the trigger `check_body` (`private.check_recipe_body`) on `recipe_versions`.
- **A published version never changes**: the trigger `keep_published` (`private.keep_published_version`, 0013:254) refuses any change to a published version's body. A recipe's current version moves only through `private.publish_version` (last defined in 0034) and the trigger `publish` (`private.publish_recipe`, 0013:287).
- `recipes.attachment_ids` is the recipe's photos. The trigger `check_attachment_ids` (0013:961) lets a signed-in caller add only their own confirmed files. `update_recipe` refuses `attachment_ids` on a published recipe (`recipes.ts:584`). Library files belong to no user (`user_id is null`).
- Who may read a photo: the policy "own or linked" (0013:1143): the owner, or a file named by a readable cook, observation or recipe. RLS on `cooks` lets anyone read done, non-hidden cooks only.
- A cook has `attachment_ids` and `body` (the version it cooked); an observation has `step`, `attachment_ids` and belongs to a cook.
- `scripts/seed-library-photos.ts` uploads `library/photos/<recipe>/*.jpg` and PATCHes `recipes.attachment_ids` with the cover first. Porchetta's files `1.jpg`, `2.jpg`, `5.jpg`, `14.jpg` match its steps 1, 2, 5 and 14 (Prepare the belly, Butterfly the loin, Roll and tie, Serve).
- The page (`src/web/recipe.ts`) reads `recipes_current` and `recipe_rating`, and shows the first photo when `photosReady(env)`. Pages are cached at the edge for 300 s.

## Changes to the spec

- **The seed cannot write step photos into the current version in place:** `keep_published` forbids it, and that guard is what makes "an old version keeps the photos it had" true. Proposed: when a library recipe's current version lacks its step photos, the seed adds a new version (the current body plus the step photos) and publishes it through `private.publish_version`, so porchetta becomes v3. Approved by the owner with the plan, 2026-12-14.

- **A rejected parent's title would leak, and a caller cannot see it anyway.** RLS hides a rejected recipe from everyone but its author, so a `security invoker` family walk stops at it, and the spec's "based on <the rejected recipe's title>" would put a rejected title on a public page, against the spec's own surface rule. Ruling (2026-12-14, the builder, reported to the owner): `recipe_family` is `security definer` with `search_path ''`, walks every row, and returns published rows only, with `parent_title` null and `parent_published` false when the parent is not published. The page says "based on a removed recipe", with no title and no link.

## File map

- `src/domain/version.ts` (change): a step may carry `attachment_ids` (at most 10 UUIDs).
- `supabase/migrations/0037_step_photos.sql` (create): checks a step's photos when a version is written; publishing adds them to the recipe's photos.
- `supabase/migrations/0038_recipe_page_reads.sql` (create): `recipe_cook_photos(recipe, max)` and `recipe_family(recipe)`, read as the caller.
- `supabase/tests/step_photos.sql`, `supabase/tests/recipe_page_reads.sql` (create): their pgTAP tests.
- `scripts/seed-library-photos.ts` (change): a library recipe's `<n>.jpg` goes on step n through a new published version.
- `src/web/recipe.ts` (change): step photos, `from the cooks`, the family and "based on"; JSON-LD images.
- `tests/recipe-page.test.ts`, `tests/library-photos.test.ts`, `tests/api-recipes.test.ts`, `e2e/site.spec.ts` (change).

## Global constraints

- A page shows only published recipes, and only done, non-hidden cooks. No handle, no note, no rating per photo.
- Every value from the database is escaped (`html`); JSON-LD writes `<` as `<`.
- Photos show only when `photosReady(env)`. Every photo but the cover has `loading="lazy"`.
- Copy: the owner's blunt voice, no hint copy, no vendor small print.
- Deny-list grep on each staged diff; signed Conventional Commits.

## Tasks

### Task 1: a step carries its photos, checked when the version is written

Surface: authorization

**Files:** `src/domain/version.ts`, `supabase/migrations/0037_step_photos.sql`, `supabase/tests/step_photos.sql`, `tests/api-recipes.test.ts`

**Test first:**
- hostile (pgTAP): as user B, a draft version of B's recipe whose step 2 names user A's confirmed photo is refused with `Step 2 names a photo that is not yours, or not yet confirmed.`
- hostile: a step naming B's own photo still `pending` is refused with the same message.
- a step naming B's own confirmed photo is accepted; a step naming a photo already in the recipe's `attachment_ids` (a library photo) is accepted.
- `tests/api-recipes.test.ts`: `update_recipe` on a published recipe with `steps[0].attachment_ids` makes a draft version holding them (no 409); a step with 11 ids answers 400.

**Run:** `pnpm test:db` and `pnpm vitest run tests/api-recipes.test.ts -t "step photo"`. Before: the schema refuses the unknown property; no check exists. After: pass.

**Do:** add `attachment_ids: { type: "array", items: uuid, maxItems: 10 }` to a step's properties. In 0037, a `before insert or update of body` trigger on `recipe_versions` (or an extension of `check_recipe_body`) that, for each step's ids, requires a file that is the caller's own and `uploaded`, or already in the recipe's `attachment_ids`; the error names the step by its 1-based number. Map the error as `check_attachment_ids`'s errors are mapped today (PT403/PT409 → 403/409 with its message).

**Done when:** the pgTAP and API tests pass.

**Commit:** `feat(recipes): a step carries its photos`

### Task 2: publishing a version adds its step photos to the recipe's photos

Surface: public content

**Files:** `supabase/migrations/0037_step_photos.sql`, `supabase/tests/step_photos.sql`

**Test first (pgTAP):**
- publishing a version whose steps name photos P1 and P2 leaves the recipe's `attachment_ids` holding P1 and P2 after its existing photos, each once, the cover still first.
- anon can read P1's attachment row after publishing, and cannot before (the draft's photo stays the author's).
- hostile: rejecting the draft adds nothing to the recipe's photos.

**Run:** `pnpm test:db`. Before: fails. After: passes.

**Do:** in `private.publish_recipe` (or `publish_version`), when the recipe moves to a newly published version, append the ids of its steps that the recipe does not hold yet. It runs as the function's definer, so `check_attachment_ids` sees no caller and lets the already-checked ids through.

**Done when:** `pnpm test:db` passes.

**Commit:** `feat(recipes): publishing a version adds its step photos`

### Task 3: the library seed puts `<n>.jpg` on step n

**Files:** `scripts/seed-library-photos.ts`, `tests/library-photos.test.ts`

**Test first:** with `LIBRARY_PHOTOS` pointing at a fixture folder holding `cover.jpg` and `2.jpg` for a library recipe, a seed run leaves the recipe's current version with step 2's `attachment_ids` = the id of `2.jpg`, step 1 with none, and the version number one higher. A second run publishes no new version. A file named `99.jpg` for a 14-step recipe fails the run with `<path>: the recipe has no step 99.`

**Run:** `pnpm vitest run tests/library-photos.test.ts`. Before: fails. After: passes.

**Do:** after linking the recipe's photos as today, build the step map from file names (`^\d+\.jpg$`). When the current version's steps already hold exactly those ids, do nothing. Otherwise insert the next version (the current body with each step's `attachment_ids` set from the map) as a draft through the privileged client, then call `private.publish_version` with its sha256, as `/admin` publishes. Log `<recipe>: steps <n,…> photographed, version <v>`.

**Done when:** the test passes; a second run logs no new version.

**Commit:** `feat(photos): the library's step photos go on their steps`

### Task 4: the database reads a recipe's cook photos and its family

Surface: public content

**Files:** `supabase/migrations/0038_recipe_page_reads.sql`, `supabase/tests/recipe_page_reads.sql`

**Test first (pgTAP), as anon:**
- `recipe_cook_photos('carbonara', 12)` returns, newest finished cook first, each done cook's own photos (`step_label` null) and its observations' photos with `step_label` = the label of that step in the cook's `body`.
- hostile: photos of a hidden cook, a cooking cook, an abandoned cook and another recipe's cook are absent. The result has no handle, note or user id column.
- `max` caps the rows.
- `recipe_family('porchetta')` returns every published recipe below it, any depth, each with `id`, `title`, `parent_id`, `parent_title`, `parent_published`, ordered by depth then title. A rejected variation is absent, and its published child lists with `parent_title` null and `parent_published` false; no column anywhere holds the rejected recipe's title.
- `recipe_family('<a variation>')` returns its own descendants only.
- `recipe_cook_photos` is `security invoker`; `recipe_family` is `security definer` (it returns published rows only); both `search_path ''`, executable by anon and authenticated only.

**Run:** `pnpm test:db`. Before: fails. After: passes.

**Do:** two SQL functions returning `jsonb` arrays: the cook photos from `cooks` and `observations` (RLS applies); the family by a recursive CTE over `recipes.based_on_uuid` limited to `status = 'published'` rows for the listed recipes, depth at most 20.

**Done when:** `pnpm test:db` passes.

**Commit:** `feat(db): a recipe's cook photos and family in one call each`

### Task 5: the page shows photos at their steps

Surface: public content

**Files:** `src/web/recipe.ts`, `tests/recipe-page.test.ts`

**Test first:**
- a `RecipePage` whose step 5 has two photos draws both under step 5's text, with `alt` = the recipe title and the step label, escaped; hostile: a label `"><script>` stays text.
- every `<img>` but the cover has `loading="lazy"`.
- JSON-LD `image` lists the cover first, then the step photos; each `HowToStep` with photos has `image`. With `photosReady` false: no `<img>`, no `image`.
- `readRecipePage` returns each step's photo addresses from the current version's body.

**Run:** `pnpm vitest run tests/recipe-page.test.ts`. Before: fails. After: passes.

**Do:** `RecipePage.steps[i]` gains `images: string[]`; `recipeDocument` draws them; the JSON-LD gains the list.

**Done when:** the tests pass.

**Commit:** `feat(web): a recipe page shows each step's photos`

### Task 6: the page shows the cooks' photos

Surface: public content

**Files:** `src/web/recipe.ts`, `tests/recipe-page.test.ts`

**Test first:**
- `readRecipePage` calls `recipe_cook_photos` with max 12 and returns `cookPhotos: { image, stepLabel?: string }[]`.
- the page draws a panel `from the cooks` with each photo and its step label below it when it has one; no panel when empty; every image lazy.
- hostile: a step label `<img src=x onerror=alert(1)>` stays text. The page HTML holds no handle of the fixture cook.
- the JSON-LD has no cook photo.
- through `worker.fetch`: a done cook with an observation photo at step 3 shows on the page; after `hide_cook`, a request past the cache shows it gone.

**Run:** `pnpm vitest run tests/recipe-page.test.ts`. Before: fails. After: passes.

**Do:** read in parallel with the recipe; one panel after the steps.

**Done when:** the tests pass.

**Commit:** `feat(web): a recipe page shows its cooks' photos`

### Task 7: the page shows the family and what a variation is based on

Surface: public content

**Files:** `src/web/recipe.ts`, `tests/recipe-page.test.ts`, `e2e/site.spec.ts`

**Test first:**
- a mother with two variations, one of them a variation of the other, draws a panel `variations` listing both with links and their rating lines; the deeper one says `based on <its parent title>`.
- a variation's page says `based on <parent title>` linking the parent, and `family: <mother title>` linking the mother when they differ; a variation whose parent is rejected says `based on a removed recipe`, with no title and no link.
- a recipe with no family draws no panel.
- e2e: publish `porchetta-rosemary` based on porchetta in the local stack; `/recipes/porchetta` lists it and its page links back.

**Run:** `pnpm vitest run tests/recipe-page.test.ts` and `pnpm build:site && pnpm test:e2e e2e/site.spec.ts -g family --project chromium`. Before: fail. After: pass.

**Do:** read `recipe_family` for the mother of this recipe (walk `based_on` up from the page's recipe in the same SQL, or read the recipe's mother first); rating lines from `recipe_rating` per listed recipe in one call or the family function's own column, never one request per row.

**Done when:** the tests pass.

**Commit:** `feat(web): a recipe page shows its family`

### Task 8: review

Load `builder:review` with this plan, the spec and `pnpm check`. After the merge and deploy, check live: porchetta v3 shows its photos under steps 1, 2, 5 and 14; Rich Results Test still passes; the owner's carbonara cook photo at step 3 shows, then goes after hiding.

## Lens findings

- **Scope.** Step photos reuse the version body, the existing draft-and-publish flow and the existing photo-read policy; the only new parts are two read functions and one write-time check. Nine files plus tests. No change.
- **One owner per fact.** A step's photos are owned by its version; the recipe's photo list is derived on publish, never edited for steps. The family is derived from `based_on`. No change.
- **Production failure: a cook photo whose file is gone.** The page shows its `alt`; nothing breaks. No change: Storage answers 404 and the image shows alt text.
- **Production failure: N+1 reads.** The family's rating lines must not cost one request per variation: Task 7 says so.
- **Performance.** A page view: four database calls in parallel on a cache miss, none on a hit; photos are edge-cached for a year.
- **Design: states.** Step with no photo: text only (9). No cook photos: no panel (9). No family: no panel (9). Photo fails: alt text (7; a 10 would show a placeholder frame — no change, the TUI look has none).
- **Architecture: agents.** `get_recipe` returns step `attachment_ids` in the body; `expand=attachments` still covers the recipe's list, which now holds step photos after publish. No new operation.

## Spec check

| Spec line | Task |
|---|---|
| Photos at their steps; porchetta 1, 2, 5, 14 | Task 3, Task 5 |
| A step's photos follow it across versions | Task 1 (in the body), Task 2 |
| An agent sets them with `create_recipe`/`update_recipe`; refusal names the step | Task 1 |
| Publishing adds step photos to the recipe's photos | Task 2 |
| `from the cooks`: every done cook, newest first, step label, no handle | Task 4, Task 6 |
| Hidden cook's photo gone within 5 minutes | Task 6 |
| Family list on a mother; "based on" and "family:" on a variation | Task 4, Task 7 |
| Rejected variation leaves; its child still lists | Task 4, Task 7 |
| Photo fails: alt text | Task 5 |
| Below the fold loads on scroll | Task 5, Task 6 |
| Rich Results still passes | Task 5 (JSON-LD), Task 8 (live) |
| Anti-goal: photo from hidden/unfinished cook or draft/rejected recipe | Task 2, Task 4, Task 6 |
| Anti-goal: a step shows another step's photo after a new version | Task 1, Task 3 |
| Anti-goal: handle, notes or metadata on the page | Task 4, Task 6 |
| Anti-goal: dozens of photos at once | Task 5, Task 6 |
| Anti-goal: JSON-LD claims an image the page does not show | Task 5 |

## Calls

- The seed publishes a new version (see "Changes to the spec").
- Cook photos: the newest 12, no "more" link yet. Cost if wrong: an extra click later.

## Cold read

Not cold-read. Reason: the spec's reader already checked these code paths today; the one new fact (`keep_published`) is stated above for the owner.
