# A cook glances at sudo.food from arm's length and sees where each step starts

## Who, and the moment

A home cook has their phone on the counter, propped against the tiles. Their hands are wet. They look over to find the next step. Later they open the same page on a laptop to plan tomorrow's cook.

Evidence (the owner, 2026-12-18; screenshots at 390 px and 1280 px of the live site):
- "I cannot distinguish between the steps because the font is the same everywhere (title vs paragraph)." The pages from `src/web/layout.ts` (recipe, account, sign-in) set all text to 14 px, and `h1` has `font-size: inherit`. A step title is a bold run in the same line as its text: "**Salt the ribs** Mix the salt…". The recipes list (`src/web/recipes.ts`) has its own sizes, 11–24 px.
- On the home page at 390 px, `[3] account` wraps to a second row. Two header templates exist: the docs' (`site/overrides/main.html`, also the home page) and the pages' (`src/web/layout.ts`). The recipes list reuses the pages' header and hides three of its links on a phone (`recipes.ts`, the `body>header` rule). So the same four links wrap on one page and vanish on another.
- The short ribs page says "≈ 2700 min". A cook reads 45 h. The list already says "45 h" through `duration()` in `src/web/recipe-text.ts`; the recipe page and its step lines do not use it.
- The owner's short ribs list only a `pot` on the sous-vide step, and the glaze step carries a stray "Core 63 °C" target. The three live sous-vide recipes show "swaps" even in a kitchen with a circulator, because their steps do not list one.
- `data/standards.json` holds 8 food-safety standards. Each one cites a source. 4 of them still have `verify: true`.

## Why it matters

A cook at the stove reads in glances of about one second (estimated). When the title and the text look the same, the cook reads the whole paragraph again to find their place. That costs attention at the moment the pan needs it.

The bar is Steve Jobs's, inside the terminal look: one obvious thing per screen, nothing to decode, and no part that looks broken (a wrapped header, "2700 min").

## The experience

1. On a phone, every page has the same single bar: the sudo.food mark on the left, then the page's own search button where the page has search (the recipes list), and a menu button. The menu button opens `[0] recipes [1] api docs [2] filters [3] account` as large rows. The bar never wraps, at any width from 320 px. On a laptop the full row of links shows, as today.
2. Text has clear levels, in monospace. The recipe title is the largest. A step title is the next level, on its own line, with its number, and it differs from the body in size and in colour or weight, not in size alone. The step text is body size under it. Times, temperatures and equipment are a smaller, quieter line under the text. At arm's length the cook sees the step titles before they can read any words.
3. Long times read as people say them, by the rule `duration()` already uses: under 60 min in minutes ("35 min"), else hours and leftover minutes ("4 h 40", "45 h"). The recipe page, its step lines and the list all use it. The JSON-LD keeps its ISO time (`PT2700M`), and the API keeps `total_minutes`.
4. The four sous-vide recipes fit the new library: `teriyaki-agrodolce-short-ribs` (the owner's, cook-written), `modernist-mayonnaise`, `sous-vide-hollandaise` and `sous-vide-vanilla-creme-anglaise` (library recipes, the owner's to change). Each sous-vide step lists `immersion-circulator` in its `equipment_ids`, so a kitchen with a circulator sees "fits". The fit logic does not change. A step shows only the targets that belong to it.
5. Each standard's figures match the source it cites. The builder opens the source page (or its `archived` copy when the page is gone) and records, in the pull request, the line of the source that holds each figure. A figure that matches loses `verify`. A figure that does not match is corrected to the source. A figure no source shows keeps `verify: true`.

Ways it goes wrong, and what the cook sees:
- A very long recipe title. It wraps inside the page. It never pushes the menu button off the bar.
- A page with no steps (a list page, a docs page). It uses the same levels for its own headings.
- A source page for a standard is gone, and so is its archived copy. The figure keeps `verify: true`, and the pull request says so.

## Non-goals

- A cook mode with one step per screen, timers, or a screen kept on. Not asked for (the owner, 2026-12-18).
- Changes to the MCP tools or the photo upload flow. That is the next piece of work.
- New colours, a new font, light mode, or a design away from the terminal look.
- New standards or new recipes.

## Anti-goals (failure even if it works)

- The terminal look turns into a generic web page: rounded cards, shadows, sans-serif body text.
- A link or button on a phone is smaller than 44 px, or a control is hidden behind a hover.
- A cook who cooked a recipe yesterday sees different grams or steps today. Only labels, layout, equipment lists and fit change.
- A header fits on one row by hiding a section or cutting the mark: every section stays one tap away on every page.
- A standard's figure is changed without its source showing the new figure.
- A recipe page that a search engine indexed changes its address.

## Surfaces

No sensitive surface touched. Checked: authentication (the account link only moves into the menu), personal data, uploads, money, secrets, webhooks and an agent's tools. Recipe text stays escaped by `html` as today.

## Rulings

- 2026-12-18 — Order: the reading fixes first, then a slimmer MCP with one-step photos. — because the reading fixes are small, visible each day and need no new idea. — the owner.
- 2026-12-18 — Header on a phone: one bar with a menu button (way A), not a bottom tab bar (way B). — because it keeps the screen for the recipe and stays in the terminal look. — the owner.
- 2026-12-18 — No cook mode and no "app" features in this work. — the owner.
- 2026-12-18 — Recipe and standards content fixes ride with this work. The recipes are the owner's. — the owner.
- 2026-12-18 — The ways to build the levels were: A, one shared set of sizes used by the docs' header, the pages' header and the page styles; B, fix each page on its own. Pick: A. — because the two headers already drift apart, and one set of sizes stops the next drift. — the owner, with the spec.
- 2026-12-18: spec approved. Decided by: the owner.

## Left to the builder

- The exact sizes, weights and spacing of each level, inside these limits: monospace only, the site's current colours, body text at least 14 px on a phone.
- Where the shared sizes live, so the docs build and the server pages read the same values.
- Which other recipes need a content fix, after `pnpm library:diff` shows the fit.

## Calls to check

- Content fixes go through the recipe tools (`update_recipe`, then publishing a new version), not a migration, for all four recipes. Recommendation: yes. Reason: recipes are versioned, so a cook who started version 1 keeps it, and the library migration never overwrites a live recipe. Cost if wrong: a migration would rewrite a recipe behind its version history. The library files for the three library recipes change too, so a fresh database matches.

## Done when

- At 320, 390 and 1280 px, the home page, `/recipes`, a recipe page, a docs page and the account page each show one header bar on one row. On a phone, the menu button opens all four sections.
- On a recipe page, each step title is on its own line, at least 1.25 times the body size, and the step's details line is smaller than the body; a browser test measures it at 390 px and 1280 px.
- The owner, with the short ribs page at 390 px at arm's length, finds the start of each of the 7 steps without reading.
- The short ribs page says "≈ 45 h". No recipe page, step line or list card shows a time of 60 min or more in minutes only; a test checks it.
- With a kitchen that has a circulator, `list_recipes` shows "fits" for the four sous-vide recipes.
- The short ribs glaze step shows no core temperature.
- Each of the 8 standards has been checked against its cited source, and the pull request quotes the source line for each figure. Each figure the source confirms has no `verify`.

## Cold read

2026-12-18, a fresh reader. Found and fixed: the "14 px everywhere" and "three headers" claims were wrong (now two templates, the list reuses one); the time rule, the four recipes, the circulator field and the standards' check record were not named (now named); the step title could pass at 1.25× in the same colour (now also colour or weight); a header could fit by hiding links (new anti-goal). Left as is: the arm's-length check is the owner's, by design; the measured line beside it is the test.
