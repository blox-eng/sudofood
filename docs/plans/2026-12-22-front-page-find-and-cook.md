# Plan: a visitor finds a recipe on the front page and hands it to their assistant in one click

Spec: docs/specs/2026-12-22-front-page-find-and-cook.md
Spec approved: 2026-12-22
Test command: pnpm check
Plan approved: 2026-12-22 by the owner
Next: builder:build

Cut the build branch `build/front-page-find-and-cook` from `spec/front-page-find-and-cook`. While you work, run one file at a time: `pnpm vitest run tests/<file>.test.ts` or `pnpm exec playwright test e2e/<file>.spec.ts`. Run `pnpm check` before each commit. The machine is slow. When a file times out, run it again alone and quote both runs.

## What exists today

- `wrangler.jsonc` has `"run_worker_first": true`, so the Worker sees `/` before the static files. `src/index.ts:104` serves built files through `c.env.ASSETS.fetch` after the named routes. `/` counts as a page (`sitePage`), against `READ_LIMIT`, and that stays.
- `recipeIndex(env, text)` (`src/web/recipes.ts:23`) answers `{ total, items }`. Each item has `id`, `title`, `level`, `total_minutes`, `by`, `cover`, `photos`, `created_at`, and `strip`: the cover and every step photo, each with `url`, `alt` and `step`. It lists rows in the order /recipes shows them. `keptAMinute` (`recipes.ts:57`, not exported) keeps a 200 at the edge for 60 s.
- The front page is `site/overrides/home.html`, built by mkdocs through `scripts/build-site.ts`. esbuild bundles `site/hero.ts`, `site/recipes.ts`, `site/recipe.ts` and `site/menu.ts` (`build-site.ts:289`). `build-site.ts` checks each inline script's hash and writes the CSP (`build-site.ts:239`): `img-src 'self' data:` and no `manifest-src`.
- `site/hero.ts` draws the dishes on a `<canvas>` with `requestAnimationFrame`. It already stops off screen (an `IntersectionObserver`). It also types the mantra and runs the copy boxes.
- The search palette is `site/recipes.ts`. It opens on **⌘F / Ctrl F** (`recipes.ts:22`, `:404`), not ⌘K. It reads the query from `?filter=` (`recipes.ts:20`), not `?q=`. Its suggestions come from `site/suggest.ts`, and its data from `/recipes/index.json`.
- `agentPrompt(mcp)` (`src/web/agent-prompt.ts:1`) is the one prompt. It names no recipe.
- Fonts: `@font-face` with `font-display: swap` in `tui.css:3` and in `src/web/layout.ts:36`. There is no preload and no fallback metric override.
- E2E tests run Playwright against `wrangler dev` on :8787 with the local Supabase stack (`playwright.config.ts`). `e2e/landing.spec.ts` opens `/` and fails on any console error, any 4xx/5xx, and any request to another origin. It also checks the four dishes, the copy box, the steps and the axe report.
- `site/docs/` is generated: `build-site.ts:277` removes it and writes `index.md` from `home(hosts)` (`build-site.ts:57`), whose front matter carries `mcp_url`, `prompt`, `steps`, `assistants`, `tabbed` and `mantra`. The home page uses the prompt through `page.meta.prompt`; no site script imports `agent-prompt.ts` today.
- `photosOf` (`src/api/photos.ts:10`) lists the recipe's own photos first (`step: null`), then each step photo once, with its first step.
- `tui.css:510` runs the assistants marquee (`animation: assistants 40s`) on the home page today.
- Vitest's Worker serves the built `dist/`, so a test of the home page needs `pnpm build:site` after `home.html` changes. `tests/web-recipes.test.ts:281` spies on `fetch` to `env.SUPABASE_URL`; the same spy can make the store fail.
- On 2026-12-22, image transformations were switched on for the sudo.food zone. `https://sudo.food/cdn-cgi/image/width=320,format=auto/<api photo URL>` answered 200 `image/avif` in 10 KB, where the original is 300 KB (measured). `wrangler dev` has no `/cdn-cgi/image`.

## File map

- `scripts/lighthouse.ts` (create) — runs Lighthouse 12 three times per form factor on a URL and prints the medians against the spec's targets. It exits 1 on a miss.
- `scripts/lighthouse-median.ts` (create) — takes Lighthouse JSON reports and returns the median scores and metrics, with no I/O.
- `tests/lighthouse-median.test.ts` (create) — the tests of `lighthouse-median.ts`.
- `scripts/build-site.ts` (change) — `manifest-src 'self'` in the CSP; the `home` bundle entry; `connect(hosts)`, which writes `site/docs/connect.md` with the front matter `home(hosts)` has today; the burger's slabs into the home front matter.
- `tests/site-build.test.ts` (change) — the built CSP and the built pages.
- `site/overrides/main.html` (change) — preloads the regular font, and adds "connect" to the header menu.
- `site/overrides/assets/stylesheets/tui.css` (change) — the fallback font metrics, the fluid frame to 1680 px, the hero grid, the slider, the cards, the toast and reduced motion.
- `src/web/layout.ts` (change) — the same font preload and fallback for the Worker's pages, and "connect" in their header.
- `src/web/agent-prompt.ts` (change) — `cookPrompt(recipe, mcp)` beside `agentPrompt`.
- `tests/agent-prompt.test.ts` (create) — the tests of `cookPrompt`.
- `src/web/renditions.ts` (create) — `rendition(url, width, env)`: a photo URL through `/cdn-cgi/image` on the site host when the var `IMAGE_TRANSFORMS` is `on`, the original otherwise.
- `wrangler.jsonc` (change) — `IMAGE_TRANSFORMS: "on"` in `env.production` only.
- `tests/renditions.test.ts` (create) — the tests of `rendition`.
- `src/web/slider.ts` (create) — `sliderMarkup(items, total, env)`: the slider section's HTML from `recipeIndex` items. Each card is an escaped link with its cover `srcset`, and its reel sits in a `data-reel` attribute.
- `tests/web-slider.test.ts` (create) — the tests of `sliderMarkup`.
- `src/web/home.ts` (create) — `homeResponse(c)`: the built home page with the slider filled in by HTMLRewriter, kept at the edge for 60 s. Without a slider when the store fails.
- `src/web/recipes.ts` (change) — exports `keptAMinute` and the type `IndexItem = Awaited<ReturnType<typeof recipeIndex>>["items"][number]`.
- `src/index.ts` (change) — answers GET/HEAD `/` with `homeResponse` before `ASSETS`.
- `tests/web-home.test.ts` (create) — the tests of `homeResponse` through the Worker.
- `site/overrides/home.html` (change) — the new hero (title, mantra, search form, chips, `>_` line, a static burger SVG), the slider slot, the pitch. No caption, pause, copy box, steps or tabs.
- `site/overrides/connect.html` (create) — the /connect page's template: the MCP address copy box, Quick start, the stats line, the steps, the assistants marquee and the tabs per assistant, moved from the home page unchanged. Its markdown is generated by `connect(hosts)`.
- `site/connect.ts` (create) — the copy boxes, Quick start, stats and tabs code, moved out of `site/hero.ts`; bundled as `connect`.
- `site/dishes.ts` (create) — the five dishes' slab data: one owner, read by `hero.ts` and by `build-site.ts` for the static burger.
- `site/home.ts` (create) — the home page's one bundle: the dish, the hero search, the slider and the palette.
- `site/toast.ts` (create) — the copy toast with its clipboard-refused fallback, used by the hero matches and the slider.
- `site/hero.ts` (change) — the brick dish as SVG slabs that drop in by CSS when the dish changes; no loop, so nothing runs off screen. A click builds the next dish; the sandwich is the easter egg; the mantra stays.
- `site/search.ts` (create) — the search box behaviour shared by the palette and the hero: suggestions, matches, ↵, the `>_` copy. Moved out of `site/recipes.ts`.
- `site/recipes.ts` (change) — the palette uses `site/search.ts`; its start-up is exported so `site/home.ts` can run it, and the `recipes` entry still runs it on every other page.
- `site/slider.ts` (create) — the slider's behaviour: hover intent, the reel, the ticks and label, touch, focus, the pause control, the still row, the copy and its toast.
- `e2e/landing.spec.ts` (change) — the front page in a browser: layout per viewport, search, chips, easter egg, slider, reel, network, reduced motion, no JS, axe.
- `e2e/connect.spec.ts` (create) — /connect in a browser.

## Tasks

### Task 1: one command measures the front page as the spec does

- **Files:** `scripts/lighthouse-median.ts`, `tests/lighthouse-median.test.ts`, `scripts/lighthouse.ts`.
- **Test first:** `median of three reports takes the middle score and metric`. Input: three report objects shaped as Lighthouse JSON (`categories.performance.score` 0.62, 0.64, 0.70; `audits["cumulative-layout-shift"].numericValue` 0.5, 0.46, 0.4). Assert performance 64 and CLS 0.46. Also `a target miss is named`: `misses(medians, targets)` returns `["mobile performance 64 < 90"]`.
- **Run:** `pnpm vitest run tests/lighthouse-median.test.ts`. Before: fails, the module is missing. After: passes.
- **Do:**
  - `median(reports)` returns `{ performance, accessibility, bestPractices, seo, lcp, cls, tbt, consoleErrors }`.
  - `misses(medians, targets)` takes `{ mobile, desktop }` medians and `{ mobile, desktop }` targets, and returns the lines that miss.
  - The targets are the spec's Done-when numbers, mobile and desktop.
  - `scripts/lighthouse.ts <url>` runs `npx -y lighthouse@12` with the Playwright Chromium (`CHROME_PATH` from `~/.cache/ms-playwright/chromium-*/chrome-linux64/chrome`, found by glob; it needs the network), `--chrome-flags="--headless=new --no-sandbox"`, three times mobile and three times `--preset=desktop`. It writes the reports to `node_modules/.cache/sudofood/lighthouse/`, prints the medians and `misses`, and exits 1 on any miss.
  - Run it once on https://sudo.food/ and paste the medians into the plan's Changes during build as the baseline.
- **Done when:** the test passes, and `node scripts/lighthouse.ts https://sudo.food/` prints medians close to the spec's baseline and exits 1.
- **Commit:** `build(perf): a Lighthouse median script with the front page targets`

### Task 2: the manifest loads under the CSP

- **Files:** `scripts/build-site.ts`, `tests/site-build.test.ts`.
- **Test first:** `the site CSP lets the page load its own manifest`. Assert the built `_headers` CSP contains `manifest-src 'self'`.
- **Run:** `pnpm vitest run tests/site-build.test.ts`. Before: fails, no `manifest-src`. After: passes.
- **Do:** add `"manifest-src 'self'"` to the `csp` list at `build-site.ts:239`.
- **Done when:** the test passes, and `e2e/landing.spec.ts` still shows no console error.
- **Commit:** `fix(site): the CSP lets the page load its manifest`

### Task 3: the font swap no longer moves the page

- **Files:** `site/overrides/main.html`, `site/overrides/assets/stylesheets/tui.css`, `src/web/layout.ts`, `e2e/landing.spec.ts`.
- **Test first:**
  - Name: `the font swap moves nothing`.
  - Hostile input: in Playwright, route `**/JetBrainsMono-*.woff2` to answer after 800 ms. This forces the swap after the first paint, as a slow phone does.
  - Measure: open `/`, and sum `layout-shift` entries without recent input through a `PerformanceObserver` until 2 s after the font loads.
  - Assert the sum ≤ 0.05, and that the head of `/` and of `/recipes` (a Worker page) has `<link rel="preload" as="font" type="font/woff2" crossorigin href="/assets/fonts/JetBrainsMono-Regular.woff2">`.
- **Run:** `pnpm exec playwright test e2e/landing.spec.ts -g "font swap"`. Before: fails on the missing preload; quote the measured shift. After: passes.
- **Do:**
  - Preload the regular weight in `main.html` and in the `layout.ts` head.
  - Add a fallback face, `@font-face { font-family: 'JetBrains Mono fallback'; src: local('Menlo'), local('DejaVu Sans Mono'), local('Courier New'); size-adjust / ascent-override / descent-override / line-gap-override }`, with values measured so its advance and line box match JetBrains Mono at 14 px.
  - List it right after `'JetBrains Mono'` in every font stack.
- **Done when:** the test passes, and the shift sum is quoted in the commit body.
- **Commit:** `perf(site): the font swap keeps the layout still`

### Task 4: one prompt cooks one recipe

- **Files:** `src/web/agent-prompt.ts`, `tests/agent-prompt.test.ts`.
- **Test first:**
  - `the prompt names the recipe and the server`: `cookPrompt({ id: "porchetta-crispy", title: "Crispy Porchetta" }, "https://mcp.sudo.food")` equals ``Cook "Crispy Porchetta" with sudo.food. If sudo.food is not connected yet, add `https://mcp.sudo.food` as a remote MCP server and sign me in with my email. Open the recipe `porchetta-crispy`, fit it to my kitchen and how many we are, then walk me through it step by step and ask me at each checkpoint.``
  - `a title cannot break the prompt`: the title `Mama's "best"\nribs <b>` gives a one-line prompt. The title's `"` become `'`, and the newline becomes a space.
- **Run:** `pnpm vitest run tests/agent-prompt.test.ts`. Before: fails, no `cookPrompt`. After: passes.
- **Do:** `cookPrompt({ id, title }: { id: string; title: string }, mcp: string): string`, with the spec's words. The site reads `mcp` from the slider section's `data-mcp` attribute and imports `cookPrompt` from this file into the `home` bundle; `agent-prompt.ts` has no Worker-only import, so esbuild can bundle it.
- **Done when:** both tests pass.
- **Commit:** `feat(web): a prompt that cooks one named recipe`

### Task 5: photos reach the front page at card size

- **Files:** `src/web/renditions.ts`, `tests/renditions.test.ts`, `wrangler.jsonc`.
- **Test first:**
  - `with transformations on, a photo goes through the zone`: with `env.IMAGE_TRANSFORMS = "on"` and site `https://sudo.food`, `rendition("https://api.sudo.food/attachments/a/content", 320, env)` equals `https://sudo.food/cdn-cgi/image/width=320,format=auto/https://api.sudo.food/attachments/a/content`.
  - `with transformations off, the original stays`: unset, it returns the URL unchanged. Local dev, tests and any preview host run this way.
  - `only the two widths exist`: 480 throws.
- **Run:** `pnpm vitest run tests/renditions.test.ts`. Before: fails, the module is missing. After: passes.
- **Do:** `rendition(url: string, width: 320 | 640, env: Env): string`. The site origin comes from `readHosts(env).site`. 320 and 640 are the 1× and 2× of a 280 px card; the card crops with `object-fit: cover`. Cloudflare answers `/cdn-cgi/image/` at the zone before the Worker, so `getLimit` never counts it (Task 12 checks it on production).
- **Done when:** the three tests pass.
- **Commit:** `feat(web): card-size photo renditions through the zone's image transformations`

### Task 6: the slider's HTML, in the page, safe from cooks' words

- **Files:** `src/web/slider.ts`, `tests/web-slider.test.ts`, `src/web/recipes.ts` (the `IndexItem` type).
- `Surface: third-party content in the page`. `Surface: personal data`.
- **Test first, hostile first:** `a recipe title is text, not markup`. An item titled `<img src=x onerror=alert(1)>` by `"><script>` gives markup with neither `<img src=x` nor `<script>`, and with the escaped title as the link's accessible name. Then:
  - `each recipe is a real link`: three items give three `<a href="/recipes/<id>">` outside the `aria-hidden` repeats.
  - `the reel is the step photos in order, then the cover`: an item whose `strip` is an own photo and step photos at steps 1, 2 and 2 gives `data-reel` JSON of four frames, labels `step 1`, `step 2`, `step 2`, `done`. Each frame has `src` = `rendition(…, 320)` and `srcset` with the 640.
  - `the cover`: the first `strip` photo with `step: null`; with none, the last step photo, which is then the `done` frame and not repeated as a step. Other own photos are not in the reel.
  - `no step photo is in an img`: the markup's `<img>` tags carry covers only.
  - `a card shows only public fields`: the markup holds no field beyond `id`, `title`, `level`, `total_minutes`, `by` and the photo URLs.
  - `a card without photos is a titled tile`: it shows the title and `# no photo yet`, and has no `data-reel`.
  - `few recipes stand still`: when the cards' own width, n × 298 px (280 px card plus 18 px gap), is under 1680 px, the section has `data-still` and no repeats. 5 items: still, 5 cards.
  - `more recipes loop`: 8 items (2384 px) render `ceil(2 × 1680 / 2384) + 1` = 3 copies, 24 cards; every card after the first 8 has `aria-hidden="true"` and its links `tabindex="-1"`.
  - `the slider holds at most 24 recipes`: 30 items give 24 unique cards, the first 24 in the given order; the heading counts `total`, not 24.
  - `no recipe, no slider`: 0 items gives empty markup.
  - `covers have a size`: every `<img>` has `width="280" height="210"`, `decoding="async"`, and `loading="lazy"` after the first six.
- **Run:** `pnpm vitest run tests/web-slider.test.ts`. Before: fails, the module is missing. After: passes.
- **Do:**
  - `sliderMarkup(items: IndexItem[], total: number, env: Env): Markup`, built with `html` from `layout.ts`, which escapes.
  - The section holds the heading `── cooking now on sudo.food · <n> recipes` with `all recipes →`, the `[❚❚]` button, and the track.
  - Each card is an `<a>` with the cover `<img srcset>`, the visible details (hidden until active), the `>_ cook` button with `data-id` and `data-title`, and `data-reel`. The section carries `data-mcp` with `readHosts(env).mcp`.
- **Done when:** all the tests pass.
- **Commit:** `feat(web): the front page slider's markup`

### Task 7: the Worker serves the front page with its recipes in it

- **Files:** `src/web/recipes.ts`, `src/web/home.ts`, `src/index.ts`, `tests/web-home.test.ts`, `site/overrides/home.html` (the slot only).
- **Test first:**
  - `the front page has a link to each published recipe`: GET `/` through the Worker answers 200 `text/html`, and the body has `href="/recipes/<id>"` for each seeded published recipe.
  - `a store that fails leaves the page without a slider, and it is not kept`: spy on `fetch` so requests to `env.SUPABASE_URL` reject (as `tests/web-recipes.test.ts:281` spies). GET `/` answers 200 with no `data-slider` section and no `0 recipes`, and its `cache-control` is the static page's, not `max-age=60`.
  - `the front page keeps the site's headers`: the answer carries the CSP of the built page (`manifest-src 'self'`).
  - `HEAD / answers like GET without a body`.
- **Run:** `pnpm build:site && pnpm vitest run tests/web-home.test.ts`. Before: fails, `/` is the static page with no links. After: passes.
- **Do:**
  - Export `keptAMinute`.
  - `homeResponse(c)`:
    - fetch `/index.html` from `c.env.ASSETS`;
    - read `recipeIndex(c.env, undefined)`;
    - with HTMLRewriter, replace the element `<div data-slider-slot></div>` with `sliderMarkup(items, total, env)`, or remove it when `recipeIndex` throws (log the error with its cause);
    - keep the asset's headers;
    - only the answer with the slider goes through `keptAMinute`; a failed read answers the bare page directly, so the edge never keeps a page without recipes.
  - In `src/index.ts`, answer `path === "/"` GET/HEAD with `homeResponse`, right after the `recipeData` line.
  - Add the empty slot to `home.html` between the hero and the pitch.
- **Done when:** the four tests pass, and `curl -s localhost:8787/ | grep -c 'href="/recipes/'` counts the seeded recipes.
- **Commit:** `feat(web): the front page serves its recipes from the Worker`

### Task 8: the front page layout: search first, the dish on the right, the full width

- **Files:** `site/overrides/home.html`, `site/overrides/connect.html`, `site/docs/connect.md`, `site/overrides/main.html`, `src/web/layout.ts`, `site/overrides/assets/stylesheets/tui.css`, `scripts/build-site.ts`, `tests/site-build.test.ts`, `e2e/landing.spec.ts`, `e2e/connect.spec.ts`.
- **Test first:**
  - `the first screen holds the hero and the slider`: at 1440 × 900 and at 1728 × 1117, the `h1`, the search input and the top of the first slider card are inside the viewport. At 1728 the hero frame's width is > 61rem and ≤ 1680 px.
  - `on a phone the dish comes first, small`: at 390 × 844 the dish SVG's top is above the search input's, its height is ≤ 240 px, and the search input is in the viewport.
  - `/connect has the setup`: `/connect` shows the MCP address copy box, the three `connectSteps` and a tab per `withClicks` assistant. The front page shows none of them. Both headers (mkdocs and Worker pages) have a "connect" link. The sitemap lists `/connect`.
  - The existing axe check passes on `/` and `/connect`.
- **Run:** `pnpm exec playwright test e2e/landing.spec.ts e2e/connect.spec.ts` and `pnpm vitest run tests/site-build.test.ts`. Before: all fail, there is no /connect, and the hero is 61rem with the steps on the front page. After: all pass.
- **Do:**
  - `home.html`:
    - the hero is a two-column grid: the text 1fr, then the dish 0.9fr;
    - the title and the mantra;
    - a `<form action="/recipes" role="search">` with `<label for="find">&gt; find a recipe</label>`, `<input id="find" name="filter" placeholder="carbonara, eggs, under 30 min…">` and the palette key hint (⌘F or Ctrl F, as `recipes.ts` shows it);
    - the four chip buttons with `data-term`;
    - the `>_` line linking `/connect`;
    - then the slot, then the pitch.
  - Below 860 px the hero is one column, with the dish first and 220 px tall.
  - The frame is `max-width: 1680px` with `padding-inline: clamp(16px, 4vw, 64px)`.
  - Move the copy box, Quick start, the stats line, the steps, the assistants marquee and the tabs to `connect.html` unchanged, with their code in `site/connect.ts`. `build-site.ts` writes `connect.md` with `connect(hosts)`: the same front matter keys as `home(hosts)` today, `template: connect.html`.
  - Move the `landing.spec.ts` tests of the copy box, Quick start, stats, steps, marquee and tabs to `e2e/connect.spec.ts`, pointed at `/connect`. Delete the tests of the caption and the pause button.
- **Done when:** the tests pass at the three viewports.
- **Commit:** `feat(site): the front page leads with search, and /connect holds the setup`

### Task 9: the dish is light, clickable and still when asked

- **Files:** `site/hero.ts`, `site/overrides/home.html`, `site/overrides/assets/stylesheets/tui.css`, `e2e/landing.spec.ts`.
- **Test first:**
  - `a click builds the next dish`: four clicks on the dish button cycle its `aria-label` through burger, steak, pizza, spaghetti.
  - `the sandwich`: typing `sudo make me a sandwich` in the search builds the sandwich and shows no match list. Clearing it goes back to the dish before.
  - `reduced motion stills the dish`: with `reducedMotion: "reduce"`, the hero's `getAnimations()` has none running 1 s after load. The whole page is checked in Task 11.
  - `without JavaScript the burger stands`: with `javaScriptEnabled: false`, the dish SVG has the burger's slabs.
  - The script cost is measured by Lighthouse TBT in Task 12, not by a trace here.
- **Run:** `pnpm exec playwright test e2e/landing.spec.ts -g "dish|sandwich|reduced|JavaScript"`. Before: fails (a canvas, a pause button, no sandwich). After: passes.
- **Do:**
  - Move the dish data to `site/dishes.ts`. Replace the canvas with an inline SVG of slabs. `build-site.ts` renders the burger's slabs from `dishes.ts` into the home front matter, and the template prints them, so the page shows it with no JS. The dish drops once per change and does not loop.
  - `hero.ts` swaps the slab set on click. Each slab drops by a CSS animation with a per-slab delay.
  - It listens to the search input for the sandwich phrase. With reduced motion, the CSS sets `animation: none`.
  - Remove the caption and the pause button. Keep the mantra. The copy-box code moved to `site/connect.ts` in Task 8.
- **Done when:** the four tests pass.
- **Commit:** `perf(site): the brick dish as SVG, a click builds the next one`

### Task 10: the front page search is the palette's search

- **Files:** `site/search.ts`, `site/recipes.ts`, `site/home.ts`, `site/toast.ts`, `scripts/build-site.ts`, `site/overrides/home.html` (scripts), `e2e/landing.spec.ts`, `e2e/recipes.spec.ts`.
- **Test first:**
  - `typing in the hero box lists matches`: `carbo` lists ≤ 5 matches from the seeded recipes. ↵ opens the first one's page.
  - `a chip adds its term once`: clicking `+ with eggs`, then `+ easy`, then `+ with eggs` gives the input `ingredients.tags:egg AND level:easy`. The four chips add exactly the spec's four terms.
  - `nothing matches says what to do`: `zzzz` shows "Nothing matches. Ask your assistant to write it, and save it here."
  - `>_ in a match copies its prompt`: the clipboard holds `cookPrompt` of that match.
  - `without JavaScript the form searches`: submitting `carbo` lands on `/recipes?filter=carbo`.
  - The existing `e2e/recipes.spec.ts` palette tests still pass.
- **Run:** `pnpm exec playwright test e2e/landing.spec.ts -g "hero box|chip|Nothing|match copies|form searches"`, then `pnpm exec playwright test e2e/recipes.spec.ts` with no grep. Before: the new ones fail. After: all pass.
- **Do:**
  - Move the suggestion, lookup, match drawing and selection code of `recipes.ts` into `search.ts` as `searchBox({ input, list, matches, limit, copy }: { input: HTMLInputElement; list: HTMLElement; matches: HTMLElement; limit: number; copy?: (item: Item) => void }): { refresh(): void }`.
  - The palette calls it with no limit; the hero with `limit: 5` and `copy` that shows the toast from `site/toast.ts`.
  - The home page loads one script, `home.js` (entry `site/home.ts`), which starts the dish, the hero search, the slider and the palette, so the search code is in it once. Every other page keeps `recipes.js`.
  - The hero list shows at most 5 matches, each with a `>_` button.
- **Done when:** the tests pass, and `recipes.ts` has no copy of the moved code.
- **Commit:** `feat(site): the front page search shares the palette's code`

### Task 11: the slider stops for a hover or a tap and plays the steps

- **Files:** `site/slider.ts`, `site/home.ts`, `site/toast.ts`, `site/overrides/assets/stylesheets/tui.css`, `e2e/landing.spec.ts`.
- Seed photos locally with `pnpm seed:photos`, so one recipe has a cover and at least two step photos.
- **Test first** (Playwright: `page.clock` drives the JS timers; the row's motion is read from the section's `data-paused` and the track's computed `animation-play-state`, never from its position):
  - `a hover stops the row and plays the steps`:
    - hover the photo card;
    - at 200 ms the track's `animation-play-state` is `running` and the card shows its cover;
    - at 250 ms it is `paused` and the image is frame 1 (`step 1 · 1/n`);
    - at +1.8 s it is frame 2;
    - after the last step the label is `done · n/n`, for 3 s, then frame 1 again;
    - moving away shows the cover and the row runs again.
  - `no step photo loads before a hover or tap`: the request log has no URL from any `data-reel` until the hover. The page makes no request to `/attachments/` except through `rendition`. Locally, the log must not have the step URLs before the hover.
  - `touch: first tap plays, second tap opens`: on a `hasTouch` iPhone 13 context, the first tap shows the details and stays on `/`. The second tap on the same card goes to its page.
  - `focus acts as hover`: Tab to the first card plays it. Enter opens it.
  - `[❚❚] stops and starts the row`: the button sets `aria-pressed="true"` and the row's animation is paused.
  - `>_ cook copies the card's prompt`: the clipboard holds `cookPrompt` for that card, and the toast says "copied · Paste it into your assistant." With clipboard permission denied, the toast shows the prompt text, selected.
  - `a card with one photo does not play`, with the label `1 photo`.
  - `few recipes stand still`: with `data-still`, the row does not move, and the repeats are not rendered.
  - `reduced motion`: the whole page's `getAnimations()` has none running, `[❚❚]` is hidden, a hover changes no frame by itself, and the active card shows `‹` `›` buttons that step its frames.
  - `the toast leaves the card free`: on the iPhone context, after `>_ cook`, the toast's box does not overlap the tapped card's box.
  - `a photo that fails becomes a tile`: route the cover of one card to abort; that card shows its title and `# no photo yet`.
- **Run:** `pnpm exec playwright test e2e/landing.spec.ts -g "slider|hover|tap|focus|❚❚|cook copies|one photo|stand still|reduced"`. Before: fails, the cards have no behaviour. After: passes.
- **Do:**
  - `site/slider.ts`, started by `site/home.ts`.
  - The row scrolls by a CSS animation at 30 px/s (the duration is computed from the track width). It pauses through a class on the section.
  - The timings are the spec's constants: hover intent 250 ms, step 1.8 s, cover 3 s.
  - A step `<img>` is created only when its frame first shows.
  - Every timer stops on `visibilitychange` to hidden.
- **Done when:** the tests pass.
- **Commit:** `feat(site): the recipe slider plays a recipe's steps on hover or tap`

### Task 12: the scores are met before and after the change ships

- **Files:** none new. A miss goes back to the task that owns the code, with its own test and commit.
- **Run, before the PR:** `pnpm build:site && pnpm dev --port 8787`, then `node scripts/lighthouse.ts http://localhost:8787/`. Locally, photos are originals (`IMAGE_TRANSFORMS` off), so this gate checks every target except LCP on mobile; quote the medians. Render-blocking CSS, if it is what still costs points, is fixed here.
- **Run, right after the deploy that ship makes:** `node scripts/lighthouse.ts https://sudo.food/`, `curl -s https://sudo.food/ | grep -c 'href="/recipes/'`, and one rendition `curl -sI https://sudo.food/cdn-cgi/image/width=320,format=auto/<a cover URL>` (200, image/avif or webp).
- **Done when:** the script prints no miss on production for desktop and mobile, with every target the spec names. The medians are in the PR. A miss on production is reported to the owner with the revert ready; it is not left live without the owner's word.
- **Commit:** none, unless a fix is needed.

### Task 13: review the whole change

- Load `builder:review` with this plan, the spec `docs/specs/2026-12-22-front-page-find-and-cook.md` and the test command `pnpm check`.

### The owner's answers to the second cold read (2026-12-22, approved with the plan)

These override any task text that says otherwise.

1. `sliderMarkup(items: IndexItem[], total: number, env: Env): Markup` everywhere. Task 7 passes `recipeIndex`'s `total`.
2. Each commit stays green. Task 8 lands the new `home.html`, `/connect` with `site/connect.ts`, and `site/home.ts` as the home page's one script. At first, `home.ts` starts only the existing dish code, which `hero.ts` adapts so it never looks for a removed element. Task 9 swaps the dish, Task 10 adds the search to `home.ts`, and Task 11 adds the slider.
3. The reel: the step photos (`step` set), sorted by step and stable within a step, then the cover. The cover is the first `strip` photo with `step: null`, or `strip[0]` when there is none. A photo plays once: frames dedupe by URL, and the cover is not repeated as a step.
4. Each card is an `<article>`. Inside it are an `<a href="/recipes/<id>">` holding the photo and title, and as siblings of that link the `>_ cook` `<button>` and the `open →` link. No interactive element is nested in another. Axe `nested-interactive` passes.
5. The MCP address is on the home page's `<main data-mcp>`, written by the build from `mcp_url`. It does not come from the slider, so the hero's `>_` works when the slider is absent.
6. A hover or focus pauses the row at once. The 250 ms is only the wait before the reel's first step photo. Task 11's test asserts `paused` right after the hover, the cover until 250 ms, and frame 1 at 250 ms.
7. Locally, the network check is that no `data-reel` step URL loads before a hover or tap. "No original photo from the front page" is checked on production in Task 12.
8. `tests/web-home.test.ts` seeds and publishes recipes as `tests/web-recipes.test.ts` does, and joins `publishingTests` in `vitest.config.ts`. It uses the same rate-limit setup as `tests/web-recipes.test.ts`.
9. `misses` returns lines `<form> <metric> <value> <op> <target>`, e.g. `mobile cls 0.12 > 0.05`. The targets are `{ mobile: Targets, desktop: Targets }`, with `Targets = { performance, accessibility, bestPractices, seo, cls, tbt?, lcp? }`.

The nits: the builder fixes each one in passing and writes one line for each under Changes during build.
- Task 7 adds `data-slider` to the section.
- `IMAGE_TRANSFORMS` is declared in `env.d.ts`.
- The reel JSON is on the first copy only; the repeats are `aria-hidden` and read it by `data-id`.
- `recipeIndex` takes a cap of 24 for the home page.
- The burger is first, so four clicks go steak, pizza, spaghetti, burger.

## Lens findings

- **Engineering:**
  - The palette opens on ⌘F, not the ⌘K of the mockup. The hero shows the real key, from the same constant as `recipes.ts`. Changed Task 8.
  - /recipes reads `?filter=`, not the spec's `?q=`. The no-JS form uses `name="filter"`. Changed Tasks 8 and 10. Recorded under Changes during build for the spec.
- **Engineering:** `recipeIndex` already returns every photo with its step, so the slider needs no new query. The Worker reads the same rows as /recipes. No change, because Task 7 already uses it.
- **Engineering:** HTMLRewriter on an ASSETS answer must keep the built `_headers` (the CSP). Task 7's third test pins it.
- **Engineering:** `wrangler dev` has no `/cdn-cgi/image`, so local pages keep originals. Task 5 makes that explicit, and Task 11's network test checks reel URLs, not the transformation path.
- **Design:** the hover reel must not start on a sweep. The 250 ms hover intent is in Task 11's first test. Reduced motion hides `[❚❚]` (spec ruling). Task 11.
- **Design:** the toast must not cover the slider's `>_` buttons on a phone. It sits at the bottom right on desktop and full width at the bottom on a phone, above the safe area. Task 11 checks that the toast does not overlap the tapped card.
- **Architecture:** `/` moves from a static file to a Worker answer. One owner per fact: the rows come from `recipeIndex`, the page from the build. A failure is never kept at the edge. Changed Task 7: when the store fails, it answers without `keptAMinute`, and its test checks the header.
- **Architecture:** the rate limit is unchanged. `/` is a page against `READ_LIMIT`, and an edge hit costs no database read. No change, because the spec's ruling holds as the code stands.

## Changes during build

- 2026-12-22, from the plan's reading of the code: the hero shows the palette's real key, ⌘F / Ctrl F, not ⌘K. The no-JS form submits `?filter=`, which /recipes reads, not `?q=`. Locally and on any preview the front page serves original photos, because `/cdn-cgi/image` exists only on the sudo.food zone; the spec's "no original from the front page" line is checked on production in Task 12. The dish no longer loops, so "pause when off screen" has nothing to pause. The slider shows at most 24 recipes, and its heading counts all of them.
- 2026-12-22, Task 1, baseline: `node scripts/lighthouse.ts https://sudo.food/`, Lighthouse 12, median of 3 per form factor, exit 1. Times in ms. Console errors are the median count of the `errors-in-console` audit.

  | | Performance | Accessibility | Best practices | SEO | LCP | CLS | TBT | Console errors |
  |---|---|---|---|---|---|---|---|---|
  | Mobile | 81 | 100 | 93 | 100 | 1852 | 0.277 | 0 | 2 |
  | Desktop | 91 | 100 | 93 | 100 | 627 | 0.185 | 0 | 2 |

  Misses: mobile performance, best practices, CLS and console errors; desktop performance, best practices, CLS and console errors. It runs lighter than the spec's single-run baseline (mobile 64, CLS 0.461, TBT 640 ms): a median of three and a quieter machine. The targets stay the spec's; TBT and LCP already meet theirs, so they must not regress.
- 2026-12-22, Task 1: `scripts/lighthouse-median.ts` also exports `targets`, the spec's numbers, so `scripts/lighthouse.ts` and the tests share one owner. `misses` also names a console error (`mobile consoleErrors 2 > 0`), because the spec says "no console error".
- 2026-12-22, Task 5: `IMAGE_TRANSFORMS` is declared in `src/env.d.ts` (the owner's nit), and `worker-configuration.d.ts` is regenerated by `pnpm types`. `tests/production.test.ts` lists the production-only vars, so it names `IMAGE_TRANSFORMS` and pins it to `"on"`, absent locally.
- 2026-12-22, Task 6: the cover follows the owner's answer 3, not the task text: with no own photo it is `strip[0]`, and the reel plays the other step photos, then it as `done`. The test is `with no own photo, the first photo is the cover and plays once`.
- 2026-12-22, Task 6: the section carries no `data-mcp`; the owner's answer 5 puts the MCP address on `<main data-mcp>`. `>_ cook` carries `data-id` and `data-title`; no prompt text is built in the markup.
- 2026-12-22, Task 6 (the owner's nits): the section has `data-slider`; `data-reel` is on the first copy of each card only, and the `aria-hidden` repeats carry `data-id`. `src/web/slider.ts` exports `sliderCap = 24`, so Task 7 reads `recipeIndex(env, undefined, sliderCap)`.
- 2026-12-22, Task 6: the cover `<img>` has `alt=""`, because the title is the link's text; an alt equal to the title would read it twice. The test file runs in the node pool (`vitest.config.ts`), as it needs no store.
- 2026-12-22, Task 7: the slider's `[❚❚]` and `>_ cook` buttons take the hero pause button's style in `tui.css`, because the unstyled slider failed `e2e/landing.spec.ts`'s axe contrast check and each commit stays green; Task 8 restyles them.
- 2026-12-22, Task 7: the slider page's `cache-control` is `public, max-age=60` (`cached`, now exported from `recipes.ts`) and it drops the built file's `etag`; the bare page keeps the asset's headers. The markup is one line, so the done-when's `grep -c` counts 1; `grep -o 'href="/recipes/[^"]*"' | sort -u | wc -l` counted 5 links for 5 published recipes on `wrangler dev`.
- 2026-12-22, Task 8: /connect is `/connect/` (mkdocs directory URLs, as `/docs/`), and both headers add it last as `[4] connect`; `e2e/reading.spec.ts` counts five links. `data-mcp` is on the landing wrapper `<div class="landing">`, because Material's `<main>` is outside the page template (the owner's answer 5 allows the wrapper). The lede moved to /connect as its intro; the hero keeps the title and the mantra only.
- 2026-12-22, Task 8: `findKey` moved from `site/recipes.ts` to `site/keys.ts`, so the hero's hint and the palette share one constant; the static hint reads `Ctrl F` and `home.ts` sets the platform's key (a fixed 6ch box, so it does not move the input).
- 2026-12-22, Task 8: until Task 9 the canvas dish names its dish in `data-dish` on the figure (the caption is gone), and the figure is as tall as the burger (aspect 1 : 0.65, 338 px wide on a phone, so 220 px tall), so a dish change never moves the page. The off-screen frame test runs at 1280 × 360, because the page under the hero is now shorter than a laptop screen. The `either pause button stops the hero line` test is deleted with the hero pause: the typed mantra now has no stop control on the front page (WCAG 2.2.2). Task 9 or 11 should let `[❚❚]` stop it too.
- 2026-12-22, Task 8: the slider gets a hand-scrolled row (`overflow-x: auto`), its own button styles and a sized `# no photo yet` tile; motion, hiding the details at rest and the reel stay with Task 11. `e2e/site.spec.ts` and `e2e/hosts.spec.ts` name `home.js` and `connect.js` instead of `hero.js`. The shared `open` and `seriousIssues` helpers live in `e2e/page-checks.ts`.
- 2026-12-22, after Task 8 (a review finding): the front page is kept at the edge under its origin's `/`, whatever the query (`keptAMinute` takes an optional key), because a key per full URL let `/?a=1`, `/?a=2`, … each make a database read and broke the one-read-a-minute cap. `tests/web-home.test.ts` drops that copy before each request, as a unique query no longer isolates the tests.
- 2026-12-22, Task 9: Task 8 removed the hero pause, so the typed mantra had no stop control (WCAG 2.2.2). It now types once and stays: the first line holds 5 s, is erased, and one random other line is typed in under 5 s with keys of 40 to 80 ms; the cursor blinks 5 times, then stays lit. Reduced motion shows the line complete at load. Test: `the mantra types once and stops`. No `[❚❚]` needs to stop it in Task 11.
- 2026-12-22, Task 9 (the owner's nit): the burger is first, so four clicks go steak, pizza, spaghetti, burger. `site/dishes.ts` exports `cycle`, the five dishes' layers, `dishLabel` and `dishSvg`; the build writes the first dish into the home front matter as `dish: {name, label, svg}`. The dish is a `<button class="dish">` in the figure, so the test `the hero shows only the dish, with no caption and no button` now allows that one button. The CSP has no `'unsafe-inline'` style, so the per-slab delays are `:nth-child` rules in `tui.css`, not style attributes. A slab drops 0.42 s, 0.14 s after the one under it: the burger stands in about 1.5 s.
- 2026-12-22, Task 9: the canvas tests of frames, off-screen and pixel framing go with the canvas. `the dish builds once and rests, and asks for no animation frame` and `each built dish sits centred, and a dish change never moves the page` replace them. The sandwich test checks that no `listbox` shows; Task 10's match list must stay shut for the phrase.
- 2026-12-22, Task 10: the index's word search wants whole words (`carbo` matches nothing in the store; `carbonara` does), so a match list also leads with the recipes a half-typed title word names, the same rows the suggestions offer to open. One rule for the palette and the hero; the count says how many are shown that way too. With none, both say "Nothing matches. Ask your assistant to write it, and save it here."
- 2026-12-22, Task 10: `searchBox` also takes the error line (`error`) and `photos`, and returns `draw`, `picked` and `first` beside `refresh`; the caller owns Enter and Escape. The hero's rows have no thumbnail: the home CSP lets only this site's images in, and the index names the photo host's originals. The hero's list sits over the page under the chips, so opening it moves nothing, and the full index is read when the box is first focused, not with the page.
- 2026-12-22, Task 10: the home page has no ⌘F overlay of its own: ⌘F / Ctrl F moves to the hero box, which is the palette's search mounted in the page, and a second press is the browser's find, as in the palette. The overlay's styles live in the /recipes page only. ↵ in the hero opens the first match drawn for what the box holds; a picked suggestion or no match lets the form apply the query on /recipes, as without script.
- 2026-12-22, Task 10: the toast (`site/toast.ts`) is a `role="status"` box made on the first copy, so nothing is in the page before it. A refused clipboard leaves it open with the prompt in a read-only textarea, focused and selected, and an `esc` button.
- 2026-12-22, Task 10: `without JavaScript the form searches` passed before the change: Task 8's form already submits `?filter=`.
- 2026-12-22, Task 11: `pnpm seed:photos` cannot give the e2e slider photos: no published recipe had a cover and two step photos, and wrangler dev passes only the secrets `wrangler.jsonc` requires, so the local Worker has no Storage S3 key and draws no photo at all (as `e2e/recipes.spec.ts` notes for the strip). The slider tests serve the Worker's own `/` with the section `sliderMarkup` draws for eight recipes whose photos are routed on this site; the still-row test uses the real page (five recipes). Nothing was seeded.
- 2026-12-22, Task 11 (the owner's answer 6): a hover, focus or tap pauses the row at once; the 250 ms is the wait before the first step photo. The test asserts `paused` right after the hover, no step photo at 200 ms and frame 1 at 250 ms. The row is read from `data-paused` and the track's `animation-play-state`.
- 2026-12-22, Task 11: the row runs by CSS only once `site/slider.ts` marks the section `live` (it sets `--loop`, one copy's measured width, and `--slide`, that width at 30 px/s); without script it stays a row scrolled by hand. With `data-still` or reduced motion it does not run, `[❚❚]` is hidden, and under reduced motion the `aria-hidden` repeats are hidden too.
- 2026-12-22, Task 11: at rest a card is its photo: the title, facts, `>_ cook` and `open →` lie over the photo with `opacity: 0` and no pointer events, so opening a card moves nothing and the title still names the link. An open card is `.active`; its label and ticks are a `.where` line, `aria-hidden`, so a screen reader does not hear every frame. A cover that fails, before or after the script starts, becomes the `# no photo yet` tile with its title shown.
- 2026-12-22, Task 11: on touch a tap focuses the link before its click, so the card open before the touch decides whether the tap opens the card or follows the link. A touch outside the open card closes it.
- 2026-12-22, Task 11: `copyWithToast` answers the toast, and `>_ cook` scrolls the page up by the overlap when the toast lies over the card (on a phone it spans the bottom of the screen).
- 2026-12-22, after Task 11 (review finding 1): a shared photo's content read counts against `ASSET_LIMIT` per address, before the database read, and never the anonymous day's pool; a private file or an unknown id also counts as a REST read, as before (`restReadRefusal` in `src/limits.ts`). `counts every download, a cached one too, against the minute's reads` became `a front page's card photos do not spend the anonymous minute's reads` and a private-photo test. The spec's cost line says six transformations a photo (2 widths × 3 formats), and `src/env.d.ts` points `IMAGE_TRANSFORMS` at `attachments.ts`.
- 2026-12-22, after Task 11 (review finding 2): the browser gets `/` with `public, max-age=0, must-revalidate`; the edge still keeps it 60 s, now under `/?build=<the built index.html's etag>` (`frontPageKey` in `src/web/home.ts`), so a deploy never pairs the previous build's page with the fixed-name `home.js` / `tui.css`. One copy per build whatever the query. Bundles keep their names. Tests: `the browser asks again for the page each time, and only the edge keeps it a minute` and `a new build's page never gets the previous build's kept copy`.
- 2026-12-22, after Task 11 (review round 2, finding 1): `content()` lowercases the photo id once, so `readOne`, the edge keys and `fileKey` use one form and an upper-case id is the same cached copy; test: `an upper-case id is served from the same cache and charges nothing`. The budget is still charged before the Storage read, not after it as the fix round asked, because `tests/daily-pools.test.ts` holds that a refused download never reads Storage; with ids in one case a failed read is only a stored file gone missing.
- 2026-12-22, after Task 11 (review round 2, finding 2): `frontPageKey` keys the edge copy of `/` on the deploy, `/?deploy=<CF_VERSION_METADATA.id>`, because index.html's etag stays the same when only the slider's Worker code, `home.js` or `tui.css` change; the etag key stays only for a runtime without the binding. `wrangler.jsonc` adds `version_metadata` locally and in env.production (an environment does not inherit it), `pnpm types` declares it in `worker-configuration.d.ts`, so `src/env.d.ts`, which holds what `wrangler types` leaves out, needs no line. The test runtime has the binding (Miniflare gives each start its own id). Tests: `the front page's edge copy belongs to one deploy, whatever the query`, and the etag test is now `without a version id, a new build's page never gets the previous build's kept copy`; `tests/production.test.ts` pins the binding in both.

## Spec check

| Spec line | Task |
|---|---|
| Lighthouse medians meet the mobile and desktop targets, no console error | Task 1, Task 12 |
| Best practices 100 | Task 2, Task 12 |
| 1440 × 900 and 1728 × 1117 show hero and slider top; width to 1680 px | Task 8: the front page layout |
| A photo fails to load: a titled tile | Task 11 |
| The recipe store does not answer: no slider, never kept | Task 7 |
| 390 × 844: animation on top, small, search visible | Task 8 |
| `curl /` has a link for each published recipe | Task 7: the Worker serves the front page |
| Hover stops, 250 ms, 1.8 s steps, cover, resumes; `[❚❚]`; focus as hover | Task 11 |
| No step photo before hover; no original photo from the front page | Task 6 and Task 11 (no step URL before hover), Task 5 (the rendition URL), Task 12 (the production rendition) |
| `cookPrompt` unit test; owner pastes it once | Task 4 (the owner's paste is a ship check) |
| /connect with steps, address, clicks; header link | Task 8 |
| Reduced motion: nothing moves | Task 9, Task 11 |
| No JavaScript: burger, form search, scrollable links | Task 9, Task 10, Task 6 |
| Store stopped: `/` 200 with no slider | Task 7 |
| Hostile title shows as text | Task 6 |
| Anti-goal: Lighthouse goes down | Task 1, Task 12 |
| Anti-goal: the layout jumps | Task 3, Task 6 (sized images), Task 7 (cards in the first HTML) |
| Anti-goal: hidden recipes | Task 7 |
| Anti-goal: megabytes before the visitor asks | Task 5, Task 6, Task 11 |
| Anti-goal: motion the visitor cannot stop | Task 9, Task 11 |
| Anti-goal: a wrong prompt | Task 4, Task 10, Task 11 |
| Surface: personal data (public fields only) | Task 6 |
| Surface: third-party content | Task 6 |
| Surface: photo hosts and CSP | Task 2, Task 5, Task 7 |
| Surface: cost and quota (two widths) | Task 5 |

## Cold read
Cold read: 2026-12-22, 1 fresh reader. Blocker 1, major 11, nit 2. Fixed 14, contested 0, for the person 0, declined 0. Second read: 21 left (1 blocker, 8 major, 12 nit). The owner approved the answers to the blocker and majors (above); the nits go to the builder.
- 2026-12-22, after Task 11 (a security review finding, the owner approved): `cookPrompt(id, mcp)` names the recipe by its id only, and throws on an id that is not a recipe path, because a cook-written title in the pasted prompt would read as the visitor's own instruction. `>_ cook` drops `data-title`. Test: `tests/agent-prompt.test.ts`.
- 2026-12-22, after Task 11 (a security review finding, the owner approved): card photos no longer use the zone's `/cdn-cgi/image`, which Cloudflare keeps outside the Worker, so a deleted or hidden photo kept loading. `rendition(url, width)` is `<url>?w=320|640`; `GET /attachments/{id}/content?w=` runs the same visibility check, then with `IMAGE_TRANSFORMS` on asks Cloudflare's image service for the width through a subrequest to the original (format by `Accept`, avif or webp), off serves the original bytes; each copy is kept under its width and format, and the delete clears them all. The static pages' `img-src` names the API origin. `rendition` and `sliderMarkup` no longer take `env`. The Workers test runtime has no image service, so the route is tested with transforms off, and with transforms on against a stand-in for the service (the subrequest's `cf.image`); the real resize is a production check in Task 12. This replaces the first Changes line's "/cdn-cgi/image exists only on the sudo.food zone".
