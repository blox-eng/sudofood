Spec: docs/specs/2026-12-18-reading-at-a-glance.md
Spec approved: 2026-12-18
Test command: pnpm check
Plan approved: 2026-12-18 by the owner (the spec approval asked to plan and build)
Next: builder:build

# Plan: a cook sees where each step starts at a glance

## File map

- `src/web/type-scale.ts` (create) — the one set of text levels and the header bar rules, as a CSS string.
- `site/overrides/assets/stylesheets/tui.css` (change) — carries the same block, between `/* type-scale:start */` and `/* type-scale:end */`, for the docs and the home page.
- `src/web/layout.ts` (change) — uses the type scale; the header gets the menu button.
- `site/overrides/main.html` (change) — the docs' header gets the same menu button markup.
- `src/web/recipes.ts` (change) — drops its rule that hides three header links on a phone.
- `src/web/recipe.ts` (change) — step title on its own line; times through `duration()`.
- `src/web/recipe-text.ts` (no change) — `duration()` is the one time rule.
- `data/standards.json` (change) — `verify` cleared only for figures a source confirms.
- `tests/web-type-scale.test.ts` (create) — the docs copy matches `type-scale.ts`; durations; step markup.
- `e2e/reading.spec.ts` (create) — header on one row and all sections reachable; text levels measured.

## Tasks

### Task 1: one set of text levels, and step titles on their own line

- **Files:** `src/web/type-scale.ts`, `src/web/layout.ts`, `src/web/recipe.ts`, `site/overrides/assets/stylesheets/tui.css`, `tests/web-type-scale.test.ts`, `e2e/reading.spec.ts`.
- **Test first:**
  - `tests/web-type-scale.test.ts`, "the docs carry the same type scale": the text between the two markers in `tui.css` equals `typeScale` from `type-scale.ts`, whitespace-trimmed.
  - Same file, "a step title is its own heading": the recipe page HTML for a fixture recipe has each step as `<li>` holding `<h3>` with the label, then `<p>` with the text; no `<strong>` label.
  - `e2e/reading.spec.ts`, "step titles stand out": on a recipe page at 390 and 1280 px, each step `h3`'s computed font size ≥ 1.25 × the step `p`'s, its colour or font weight differs from the `p`'s, its top is above the `p`'s top (own line), and the details line's font size < the `p`'s.
- **Run:** `pnpm vitest run tests/web-type-scale.test.ts` fails (no file, `<strong>` markup); `pnpm test:e2e -g "step titles"` fails (same size).
- **Do:** export `typeScale: string` from `type-scale.ts`: CSS custom properties for four levels (title, heading, body, meta) and the rules for `h1`, `h2`, `h3`, `p`, `.meta`; monospace only, current colours, body ≥ 14 px on a phone. Add it to `layout.ts`'s `style`. Paste the same text between markers in `tui.css`. In `recipe.ts` render each step as `<li><h3>{n} {label}</h3><p>{text}</p><p class="meta">{figures}</p>…</li>`; keep checkpoint and images.
- **Done when:** both vitest tests and the e2e test pass.
- **Commit:** `feat(site): a step title stands on its own line, above its text`

### Task 2: one header bar that never wraps

- **Files:** `src/web/type-scale.ts` (header rules), `src/web/layout.ts`, `site/overrides/main.html`, `src/web/recipes.ts`, `tui.css`, `e2e/reading.spec.ts`.
- **Test first:** `e2e/reading.spec.ts`, "one header row, every section reachable": at 320, 390 and 1280 px, on `/`, `/recipes`, a recipe page, `/docs/` and `/auth/account`, the header's height ≤ 60 px; the mark is fully visible; at 320 and 390 px a button named "Menu" opens a list with all four section links, each ≥ 44 px tall; at 1280 px the four links show without the button.
- **Run:** fails on `/` at 390 px (header wraps to two rows) and on `/recipes` (three links hidden, no menu).
- **Do:** in both header templates, put the nav inside `<details class="tui-menu"><summary aria-label="Menu">☰</summary><nav aria-label="Site">…</nav></details>`. No script: it works under the pages' CSP. The header rules in `typeScale` show the nav inline and hide the summary above 720 px; below it the summary is a 44 px button at the right and the open nav is a full-width list. Remove the `body>header` hiding rule in `recipes.ts`; keep its own search button beside the menu.
- **Done when:** the e2e test passes at all three widths, and the existing `e2e/site.spec.ts` and `e2e/recipes.spec.ts` pass.
- **Commit:** `feat(site): one header bar on every page, with a menu on a phone`

### Task 3: long times read in hours

- **Files:** `src/web/recipe.ts`, `tests/web-type-scale.test.ts`.
- **Test first:** "times read in hours": the recipe page for a fixture with `total_minutes` 2700 and a step of 480 min and a rest of 3 min shows "45 h", "8 h" and "rest 3 min"; no text matches `/\b([6-9]\d|\d{3,}) min\b/`; the JSON-LD still has `"totalTime":"PT2700M"`; `describe()` says "45 h".
- **Run:** fails ("2700 min").
- **Do:** use `duration()` from `recipe-text.ts` in the facts line, `stepFigures` and `describe`. Leave `totalTime` and the API untouched.
- **Done when:** the test passes.
- **Commit:** `fix(site): a recipe says 45 h, not 2700 min`

### Task 4: the standards match their sources

- **Files:** `data/standards.json`, the PR body.
- **Test first:** the existing standards tests; no new behaviour. Check before and after: `jq '[.standards[]|select(.verify==true)]|length'` (4 before).
- **Do:** for each of the 8 standards, open `source.url` (else `source.archived`). Quote the line that holds `core_c` and `rest_minutes` into a table for the PR. Correct a figure that differs. Clear `verify` only where every figure is quoted. A standard with no reachable source keeps `verify: true`.
- **Done when:** the PR table quotes a source line for each cleared figure, and `pnpm vitest run tests/standards*` passes.
- **Commit:** `fix(standards): each standard's figures match the source it cites`

### Task 5: the four sous-vide recipes fit (after deploy, live data)

- **Files:** none in the repo; live recipe versions through the owner's recipe tools.
- **Check first:** `list_recipes` with a kitchen holding `immersion-circulator` shows "swaps" or "missing" for `teriyaki-agrodolce-short-ribs`, `modernist-mayonnaise`, `sous-vide-hollandaise`, `sous-vide-vanilla-creme-anglaise`.
- **Do:** for each, add `immersion-circulator` to the sous-vide step's `equipment_ids` and publish a new version; on the short ribs, remove `target` from the glaze step. The three without an author: find the owner's path to a new version first. If the API has none, stop and hand it to the owner.
- **Done when:** the same `list_recipes` call shows "fits" for all four, and the short ribs page shows no core temperature on the glaze step.
- **Commit:** none (live data); recorded in the PR comment.

### Task 6: review

Load `builder:review` with this plan, the spec and `pnpm check`.

## Lens findings

- Engineering: two CSS sources drift → one string plus a test that the docs copy matches (Task 1). Changed the plan: no new served stylesheet, so the pages' CSP (`style-src 'nonce-…'`) stays as strict.
- Design: a script-driven menu needs a CSP change and fails without JS → `<details>` menu (Task 2).
- Architecture: no API, boundary or tool change; JSON-LD and `total_minutes` stay (Task 3). Recipe content goes through versions, not a migration (Task 5).

## Spec check

| Spec line | Task |
|---|---|
| One header bar on one row at 320/390/1280, menu opens all four sections | Task 2 |
| Step title own line, ≥ 1.25× body, details smaller, measured | Task 1 |
| Owner finds each step at arm's length | Task 6 (owner check after deploy) |
| "≈ 45 h", nothing ≥ 60 min in minutes | Task 3 |
| Four sous-vide recipes "fit" with a circulator | Task 5 |
| Glaze step shows no core temperature | Task 5 |
| Standards checked, source line quoted, `verify` cleared only where confirmed | Task 4 |
| Anti-goal: no generic web look | Task 1 (monospace, current colours) |
| Anti-goal: nothing under 44 px, no hover-only control | Task 2 |
| Anti-goal: grams and steps unchanged | Tasks 3, 5 |
| Anti-goal: standard changed without source | Task 4 |
| Anti-goal: header fits by hiding | Task 2 |
| Anti-goal: recipe address changes | Task 3 (no route change) |

## Changes during build

- 2026-12-18, Task 4: the cited source (fsis.usda.gov) and FoodSafety.gov both answer HTTP 403 to automated reads, so no figure could be quoted. As the spec's failure path says, every standard keeps its `verify` as it is and the pull request says so; no data change and no commit. The owner can check the 8 rows by eye. Decided by: the build.

## Cold read

Not cold-read: the spec was cold-read this morning and the plan only maps it to files named above.
