# Replacements and Open Food Facts: rollout runbook

This runbook takes the replacements and Open Food Facts change (#11, #12, #13) to production. Only the owner runs it.

Do the steps in this order. Each step waits for the owner's yes. Do the check of each step before you start the next step. If a check fails, stop. Do not go to the next step.

The change adds migrations 0028 to 0032. It changes no secret and no Supabase setting.

## 1. Deploy

1. Merge the pull request. Once CI passes on `main`, the release (`.github/workflows/release.yml`) tags a version, applies the migrations and deploys the Worker, as in `docs/runbooks/go-live.md`.
2. Check: `pnpm exec supabase migration list --remote="<the Session pooler URL>"` shows `0028`, `0029`, `0030`, `0031` and `0032` in both the local and the remote column.
3. Check: `curl -s https://api.sudo.food/ingredients?filter=id:egg` answers `codes` holding `en:eggs` and a `credit`.
4. Check: `curl -s 'https://api.sudo.food/recipes?filter=ingredients.code:%22en:pork%22'` answers carbonara and porchetta, and no other recipe.

## 2. Publish the three swap drafts

Migration 0032 made a draft version of calamari, doner and porchetta. Each draft gives a swap its kind (tags) and, for calamari, its grade. The library recipes have no author, so only these drafts can change them.

1. In the chat, as the owner: `list_drafts` with the filter `kind:recipe`. It lists calamari, doner and porchetta, each at version 2.
2. Read each draft's content. Only its swap changes: `tags`, and `grade: "frozen"` on frozen-calamari.
3. Publish each with `publish_draft`: kind `recipe`, the id, version 2, the listed `sha256`, and the recipe's own id as the slug.
4. Check: `get_recipe calamari` shows `grade: "frozen"` on the swap `frozen-calamari`, and `version: 2`.
5. Check: `list_recipe_versions calamari` lists versions 1 and 2. Version 1 is unchanged.

## 3. The two manual runs

These two checks of the spec need a real barcode and a real assistant. Name each barcode in the run's notes.

1. **A free-range egg barcode.** Pick a box of free-range eggs whose product page at `https://world.openfoodfacts.org/product/<barcode>` shows the category `en:eggs` and the label `en:free-range`. In the chat, give the assistant the barcode. Check: `get_kitchen` shows a pantry item with `ingredient_id: "egg"`, `grade: "free-range"`, `codes` holding the barcode, and the `credit`.
2. **An unknown barcode.** Pick a number of 13 digits, and check that `https://world.openfoodfacts.org/api/v2/product/<barcode>` answers that the product is not found. Give it to the assistant. Check: the assistant says Open Food Facts does not know it and asks what it is, and `get_kitchen` shows the pantry as it was.

## 4. Close the issues

When steps 1 to 3 pass, close #11, #12 and #13, and set them to Done on the project board.

## If a step fails

- **A migration fails.** The deploy stops before the Worker changes. Read the failing statement in the deploy log, fix it in a new migration, and deploy again.
- **A swap draft is missing.** Migration 0032 skips a recipe that already had a draft waiting, or whose swap already had tags. Run `list_drafts` with the filter `kind:recipe` to see the drafts that wait. Publish or reject them first. Then the owner can run `select private.backfill_swap_tags();` in the SQL editor.
- **The pork search answers another recipe.** A recipe published after 2026-12-13 may hold pork. Read that recipe's lines and swaps: a line or swap tagged `pork` matches by design.
