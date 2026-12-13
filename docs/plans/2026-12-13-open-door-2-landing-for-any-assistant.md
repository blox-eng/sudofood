# A cook with any assistant connects from the landing page in one paste

Spec: docs/specs/2026-12-13-sudo-food-open-door.md (sections 1, 1b, 2, 3 on the page, and `/llms.txt`)
Spec approved: 2026-12-13
Test command: pnpm check
Plan approved: 2026-12-13 by the owner
Next: builder:build

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** the landing page speaks to any assistant: one address, three steps, a Quick start button, exact clicks per assistant in tabs, the joke, a hero line typed out like a terminal, and `/llms.txt` for agents.

**Architecture:** the page stays a static MkDocs page (`site/overrides/home.html`), bundled script `site/hero.ts`. The agent prompt has one owner, `src/web/agent-prompt.ts`; the build puts it into the page's meta and writes `dist/llms.txt` from it. The hero lines have one owner, `site/mantras.ts`, read by the build (first line into the page) and by `hero.ts` (rotation). No Worker change: `/llms.txt` is a static asset.

**Tech stack:** MkDocs Material + Jinja, esbuild, TypeScript, Playwright + axe, Vitest.

## Global constraints

- The agent prompt, verbatim (the README already carries it): "You can cook with sudo.food. Add `<mcp>` as a remote MCP server and sign in with my email. First ask me what I cook with and save my kitchen. Then find a recipe that fits, scale it to how many we are, and walk me through it step by step. Ask me at each checkpoint. When we're done, save what worked." with `<mcp>` = the token audience (`readHosts().mcp`); in production `https://mcp.sudo.food`.
- The 18 hero lines, verbatim and in order, from spec section 1b. The first is "Every recipe is a guess. Every cook debugs it." (it matches the social card's alt text).
- The three steps: "Add a remote MCP server." / "Paste the address." / "Sign in with your email when it asks." The no-MCP line: "Your assistant needs remote MCP. If it has none, sudo.food can't reach it yet."
- The joke block and its line, verbatim from spec section 3, as text in a `<pre>`, never inside a copy button.
- Clipboard blocked: select the text and say "Press Ctrl+C or ⌘C to copy". Never "Copied" when nothing was copied.
- The prompt is not shown on the page. The **Quick start** button carries it (from meta `prompt`). A click copies it, the button turns green with "✓ copied", and a terminal toast (bottom right, titled `chef@sudo.food: ~` and `quick start`) types three lines: `$ sudo food quick-start`, `[sudo] password for chef: ********`, `✓ copied. paste it into your assistant.` It closes after 5 s, and the button goes back to "Quick start". With the clipboard blocked, the toast's last lines read `clipboard: permission denied` and `✗ press Ctrl+C or ⌘C, then paste it into your assistant.`, and a read-only box with the prompt opens under the button, focused and selected. Under reduced motion the toast shows its lines at once. The toast is `aria-hidden`; a `role=status` says "Copied. Paste it into your assistant." (visually hidden) or "Press Ctrl+C or ⌘C to copy" (visible, so a sighted cook sees what to do). The address button turns green with "✓ copied" for 2.5 s.
- The headline (h1, `<title>`, social card, README tagline): "Give your agents **root access** to the kitchen." with "root access" in green. `<title>`: `sudo.food · Give your agents root access to the kitchen.` Meta description: "An open cookbook for cooking by feel. Your AI assistant writes the recipe down, does the grams and swaps what you're out of; sudo.food keeps every version. One MCP address. No app, no subscription, no ads." (the owner approved the mockup with this headline, 2026-12-13)
- No implicit copy: no hint text that says what a button or a field obviously does (the owner, 2026-12-13: "all such implicit stuff leave them out").
- Every vendor tab carries its source link and the date read. A vendor whose page the builder cannot read gets no tab.
- No inline script, no outside request (`headers()` in `scripts/build-site.ts` refuses both).
- No private names in the diff (grep against the deny-list before each commit).

## Review focus

1. Clipboard denied or missing: both Copy buttons select their text and say "Press Ctrl+C or ⌘C to copy". Pinned in Task 2.
2. No script: all tab panels show, one under the other, and the first hero line shows in full. The Quick start button cannot work without script, so it is `hidden` in markup and the script shows it; the address copy box still shows the address. Pinned in Task 2 and Task 4.
3. A 360 px phone: the tabs wrap, the joke's `<pre>` scrolls inside itself, the page does not scroll sideways. Pinned by the existing 360 px axe test, which now covers the new blocks.
4. A screen reader: the typed line is not a live region, and its typing half is `aria-hidden`; the line carries the full text as its accessible name, so it is not read out a letter at a time. Pinned in Task 4.
5. Keyboard: the tabs move with the arrow keys, Home and End, and only the selected tab is in the tab order. Pinned in Task 2.

## File map

- `src/web/agent-prompt.ts` (create): `agentPrompt(mcp: string): string`, the one owner of the prompt text.
- `site/mantras.ts` (create): `export const mantras: readonly string[]`, the 18 lines.
- `scripts/build-site.ts` (change): writes `prompt` and `mantra` into the home page's meta, and `dist/llms.txt`.
- `site/overrides/home.html` (change): the Connect block, the tabs, Quick start, the joke, the first hero line from meta.
- `site/hero.ts` (change): a copy box that works for any `[data-copy]` box, the tabs, the hero line's rotation.
- `site/overrides/assets/stylesheets/tui.css` (change): styles for the tabs, the Quick start button states, the typed line and the joke.
- `site/overrides/main.html` (change): the social card's alt text comes from `mantras[0]` through meta, not a second copy.
- `tests/front-door.test.ts` (change): the README's prompt equals `agentPrompt("https://mcp.sudo.food")`.
- `tests/site-build.test.ts` (change): `llms.txt` and the home page's meta.
- `tests/mantras.test.ts` (create): the 18 lines.
- `e2e/landing.spec.ts` (change): the Connect block, Quick start, the tabs, the joke, the rotation.
- `e2e/site.spec.ts` (change): `/llms.txt` answers.

---

### Task 1: an agent reads `/llms.txt` and gets the prompt and the API addresses

**Files:** `src/web/agent-prompt.ts`, `scripts/build-site.ts`, `tests/front-door.test.ts`, `tests/site-build.test.ts`, `e2e/site.spec.ts`.

**Interfaces:**
- Produces: `agentPrompt(mcp: string): string` (Task 2 uses it through meta key `prompt`); `llmsTxt(hosts: Hosts): string` exported from `scripts/build-site.ts`.

- [ ] **Test first:**
  - `tests/front-door.test.ts`: replace the `AGENT_PROMPT` constant with `agentPrompt("https://mcp.sudo.food")`. The README test still asserts that the README contains it.
  - `tests/site-build.test.ts`, `llmsTxt names the prompt, the REST base and the OpenAPI address`: for hosts `{ site: "https://s.test", api: "https://a.test", mcp: "https://m.test" }`, the result starts with `"# sudo.food\n"`, contains `agentPrompt("https://m.test")`, `"https://a.test"` and `"https://a.test/openapi.json"`, and contains no `<`.
  - `e2e/site.spec.ts`, `/llms.txt answers the agent prompt as plain text`: GET `/llms.txt` is 200, its content type starts with `text/plain`, and its body contains `agentPrompt(local.mcp)`.
- [ ] **Run:** `pnpm vitest run tests/front-door.test.ts tests/site-build.test.ts`. Before: fails, `agent-prompt.ts` does not exist. After: passes. The e2e test runs in Task 5's full check.
- [ ] **Do:**
  - Write `agentPrompt` with the text in Global constraints.
  - Write `llmsTxt(hosts)` in the llms.txt format: an H1, a one-line `>` summary ("An open cookbook your assistant cooks from: recipes in grams, fitted to your kitchen."), a `## Connect` section with the prompt, and a `## Read without an account` section with the REST base and the OpenAPI address.
  - In `build()`, write `dist/llms.txt` after MkDocs runs.
  - Add `prompt` to the front matter of `home(hosts)`, with `JSON.stringify`, as `mcp_url` is.
- [ ] **Done when:** both test files pass, and `dist/llms.txt` exists after `pnpm build:site`.
- [ ] **Commit:** `feat(site): agents read the prompt and the API addresses at /llms.txt`

### Task 2: the landing page connects any assistant, with Quick start and the exact clicks in tabs

**Files:** `site/overrides/home.html`, `site/hero.ts`, `tui.css`, `e2e/landing.spec.ts`.

**Interfaces:**
- Consumes: meta `prompt` (Task 1) and `mcp_url`.
- Produces: the copy box markup `<div class="copybox" data-copy>` with a `[data-copy-text]` element, a button and a `[role=status]`.

- [ ] **Read the vendor pages first** and write down each page's URL and today's date:
  - Claude and ChatGPT: keep the current steps and sources (read 2026-12-08).
  - Claude Code: https://code.claude.com/docs/en/mcp. `claude mcp add --transport http sudofood <mcp>`, then `/mcp`, pick sudofood, and sign in in the browser.
  - VS Code: https://code.visualstudio.com/docs/copilot/customization/mcp-servers. Run "MCP: Add Server", choose "HTTP (HTTP or Server-Sent Events)", paste the address, give it the ID sudofood, then use "Authenticate" when it asks.
  - Cursor: Cursor's MCP docs URL redirected to another host on 2026-12-13. If the builder cannot read Cursor's own page on Cursor's own domain, there is no Cursor tab: Cursor stays in the marquee and is covered by the three steps. Record that as a Call.
- [ ] **Test first** (`e2e/landing.spec.ts`; replace the two "Add to …" tests and the hero test):
  - `the hero gives the address, the three steps and a Quick start button, and names no vendor`: `.hero-text` has no link named "Add to Claude" or "Add to ChatGPT". The steps are the three in Global constraints. The page does not contain the prompt's text. `.hero-text` does not contain "Claude" or "ChatGPT".
  - `Quick start puts the agent prompt on the clipboard, and a terminal toast says to paste it into the assistant` (with clipboard permissions): click "Quick start". The clipboard reads `agentPrompt(mcp)`, the status says "Copied. Paste it into your assistant.", the button reads "✓ copied"; the toast types the three lines; after 5 s (`page.clock`) the toast is gone and the button reads "Quick start". The toast has `aria-hidden="true"`.
  - Under reduced motion, the toast shows all three lines at once.
  - `the address button turns to copied and back`: the button reads "✓ copied", then "Copy" after 2.5 s.
  - `with the clipboard blocked, both Copy buttons select the text and say how to copy`: use an init script that makes `navigator.clipboard.writeText` reject. For the address, click Copy: the status says "Press Ctrl+C or ⌘C to copy" and `getSelection().toString()` equals the address. For the prompt, click Quick start: the toast ends with the Ctrl+C line, a read-only textarea named "Agent prompt" shows, is focused, and its selected text equals `agentPrompt(mcp)`. The status never says "Copied".
  - `each assistant tab shows its steps, the address and its source with the date read`: the tablist named "Exact clicks" has one tab per vendor that has a tab. For each one: click it, and the panel is visible and contains `mcp`, a link to the source, and "read on 20". The other panels are hidden.
  - `the tabs move with the arrow keys, Home and End`: focus the first tab, press ArrowRight, and the second tab is selected and focused. End selects the last tab, Home the first, and ArrowRight on the last tab wraps to the first. Only the selected tab has `tabindex="0"`.
  - `without script, every assistant's steps show`: `test.use({ javaScriptEnabled: false })`. Every tab panel is visible.
  - `an assistant without MCP is told so`: `.connect` contains the no-MCP line.
  - Keep: the address Copy tests (they now use `.copybox`), the axe tests at 1280 px and 360 px, and the 390 px headline test.
- [ ] **Run:** `pnpm test:e2e e2e/landing.spec.ts`. Before: the new tests fail, because the page still has "Add to Claude". After: all pass.
- [ ] **Do:**
  - `home.html`, the hero: the address copy box, then the "Quick start" button (`hidden` until the script starts; the prompt in a `data-prompt` attribute, from meta), a hidden read-only textarea for the blocked case, one visually hidden `role=status`, then the three steps.
  - `home.html`, below the fold: a `section.connect` panel "[1] exact clicks". It holds the tablist (`role=tablist`, `aria-label="Exact clicks"`), one `<button role=tab>` and one `role=tabpanel` per vendor, and the panel "[2] any other assistant" with the three steps and the no-MCP line.
  - In markup, every panel is visible. The script adds `hidden` to all panels but the selected one, so the page works without script.
  - `hero.ts`, `copyText(text): Promise<boolean>` (true when the clipboard took it), `startAddressCopy(box)` and `startPromptCopy(button)`: the button and toast states in Global constraints, with the same clear-then-set status as today. The toast markup is in `home.html` (hidden); the script fills and shows it, never builds it with `innerHTML`.
  - `hero.ts`, `startTabs(list)`: the WAI-ARIA tabs pattern with automatic activation.
- [ ] **Done when:** every test in `e2e/landing.spec.ts` passes.
- [ ] **Commit:** `feat(site): the landing page connects any assistant, with a Quick start button`

### Task 3: the joke is on the landing page, as text to read

**Files:** `home.html`, `tui.css`, `e2e/landing.spec.ts`.

- [ ] **Test first:**
  - Delete the `not.toContainText("$ sudo")` assertion. It was a guard against a shell command in the hero, and the joke now lives below the fold.
  - `the joke is text to read, with its line, outside any copy box`: `pre.joke` has the three joke lines verbatim, and the next element reads "It's not a shell command. Say it to your assistant." `.joke` is not inside `.copybox` or `.hero-text`.
- [ ] **Run:** `pnpm test:e2e e2e/landing.spec.ts -g joke`. Before: fails. After: passes.
- [ ] **Do:** put the `<pre class="joke">` and its line between the pitch and the Connect block. In CSS, `overflow-x: auto` on the joke, with the same muted border as the panels.
- [ ] **Done when:** the joke test and the 360 px test pass.
- [ ] **Commit:** `feat(site): the landing page tells the sudo joke`

### Task 4: the hero line types out like a terminal, through the approved lines

**Files:** `site/mantras.ts`, `tests/mantras.test.ts`, `scripts/build-site.ts`, `home.html`, `main.html`, `hero.ts`, `e2e/landing.spec.ts`.

**Interfaces:**
- Produces: `mantras: readonly string[]`, and meta `mantra` = `mantras[0]`.

- [ ] **Test first:**
  - `tests/mantras.test.ts`: `mantras` equals the 18 lines of spec 1b, in order. Every line ends with "." and has no duplicate.
  - `e2e`, `the hero line types the first line, holds it, erases it and types another approved line`: with `page.clock.install()`. Before script, `.mantra` reads `$ ` + `mantras[0]`. The accessible name of `.mantra` is always the whole current line. During typing, the visible text is a prefix of a line in `mantras`. After the hold it erases to `$ ` and then types a line that is not the last one. It has no `aria-live` and no `role=status`.
  - `e2e`, `either pause button stops the hero line`: click the assistant line's pause button, run the clock 20 s, and the visible text has not changed. Do the same with the hero's pause button.
  - `e2e`, under reduced motion: the line stays `mantras[0]` after 20 s on the clock.
  - The existing hero test's `.mantra` assertion now reads `mantras[0]`.
- [ ] **Run:** `pnpm vitest run tests/mantras.test.ts && pnpm test:e2e e2e/landing.spec.ts -g "hero line"`. Before: fails. After: passes.
- [ ] **Do:**
  - The build writes `mantra: mantras[0]` into the home meta. `home.html` renders it.
  - `main.html`'s `og:image:alt` stays literal, because the card is an image. A unit test asserts that it contains `mantras[0]`.
  - `hero.ts`, `startMantra(el, isPaused)`: `$ ` and a blinking block cursor `▌` (CSS steps animation, none under reduced motion). The markup holds the first line in full. The script erases it after the hold, then types a random other line one key at a time (55 to 115 ms a key), holds it 5 s, and erases it at 18 ms a key. The line's `aria-label` is set to the whole line when the line changes, and the typed span is `aria-hidden`.
  - Skip a tick while the page is hidden or paused. Do nothing under reduced motion.
  - The paused state is true while either pause button has `aria-pressed="true"`.
- [ ] **Done when:** the unit test and the three e2e tests pass.
- [ ] **Commit:** `feat(site): the hero line types out the cook jokes like a terminal`

### Task 5: under Quick start, the landing page shows sudo.food right now, like `top`

The owner, 2026-12-13: show how many cooks, recipes and chefs there are, like `top`, right below Quick start (picked from the mockup). This adds to the spec's "no new analytics": these are totals of rows that already exist, with no tracking and no new fields.

**Files:** `supabase/migrations/0035_site_stats.sql` (create), `supabase/tests/site_stats.sql` (create), `src/web/stats.ts` (create), `src/index.ts`, `site/overrides/home.html`, `site/hero.ts`, `tui.css`, the data page text in `scripts/build-site.ts` (`dataDoc`), `tests/site-stats.test.ts` (create), `e2e/landing.spec.ts`.

**Interfaces:**
- Produces: `public.site_stats() returns jsonb`, SECURITY DEFINER, `search_path = ''`, EXECUTE granted to `anon` and `authenticated` only: `{"since": date, "chefs": int, "recipes": int, "cooking": int, "done": int, "kitchens": int, "per_hour": [n1h, n24h, n7d]}`.
  - `since` is the first account's day.
  - `recipes` counts recipes with a published version.
  - `cooking` and `done` count cooks by status.
  - `per_hour` holds cooks started per hour, averaged over the last hour, 24 hours and 7 days, with 2 decimals.
- Produces: `GET /stats.json` on the site host only. It answers that object with `Cache-Control: public, max-age=60`, and caches it at the edge for 60 s. A database error answers 503 with no body numbers.

- [ ] **Test first:**
  - pgTAP `site_stats.sql`: with 2 accounts, 1 published recipe and 1 draft, 1 cook done and 1 cooking (one started 2 hours ago, one 3 days ago), `site_stats()` answers `chefs` 2, `recipes` 1, `cooking` 1, `done` 1, and `per_hour` `[0, 0.04, 0.01]`. Its keys are exactly the seven above, so no handle, email, id or recipe name can leak. `anon` can execute it.
  - Vitest `site-stats.test.ts`: `/stats.json` on the site host answers 200 with the object and `Cache-Control: public, max-age=60`. On the API host and the MCP host it does not answer the object. With the database adapter's fake failing, it answers 503.
  - e2e: the block under the Quick start button reads `top - HH:MM:SS up N days, C chefs, load average: a, b, c` and `Recipes: R published · Cooks: K cooking, D done · Kitchens: N`, with the numbers from `/stats.json`. With `/stats.json` routed to fail (`page.route`), the block is not shown and the page shows no 0. The block is not a live region, and the clock updates at most once a second.
- [ ] **Run:** `pnpm test:db` and `pnpm vitest run tests/site-stats.test.ts`, then the e2e. Before: fails. After: passes.
- [ ] **Do:**
  - The migration: safe to run twice (`create or replace`).
  - `src/web/stats.ts`: the route, through the existing Supabase adapter. Add it to `src/index.ts`'s site-host branch, before the assets fall-through.
  - `home.html`: the block, `hidden` in markup, under the Quick start button.
  - `hero.ts`, `startStats(el)`: fetch `/stats.json` once, fill the block and show it. The clock ticks once a second, and not under reduced motion (it then shows the load time).
  - The data page gets one sentence: "The numbers under Quick start are totals: accounts, recipes with a published version, cooks by status, saved kitchens, and cooks started per hour over the last hour, day and week. They name nobody."
- [ ] **Done when:** the three test files pass.
- [ ] **Commit:** `feat(site): the landing page shows how many chefs, recipes and cooks there are, like top`

### Task 6: search and the social card say "Give your agents root access to the kitchen."

**Files:** `site/overrides/home.html`, `site/overrides/main.html`, `site/mkdocs.yml`, `scripts/make-icons.ts`, `site/overrides/og.png`, `README.md`, `tests/front-door.test.ts`, `tests/site-build.test.ts`, `e2e/landing.spec.ts`.

- [ ] **Test first:**
  - `e2e`: the h1 reads "Give your agents root access to the kitchen.". The landing page's `<title>` is `sudo.food · Give your agents root access to the kitchen.`. Its meta description is the one in Global constraints.
  - `tests/site-build.test.ts`: `og:image:alt` contains the headline and not "Every recipe is a guess".
  - `tests/front-door.test.ts`: the README's first heading block holds the headline in bold, under the logo.
- [ ] **Run:** `pnpm vitest run tests/front-door.test.ts tests/site-build.test.ts`. Before: fails. After: passes.
- [ ] **The intent line** (from feedback on 2026-12-13: a reader thought they would have to teach an AI to cook so it could teach them back; the owner's answer: you cook by inspiration, the assistant saves the writing, the formatting and the swap when an ingredient is missing, and new recipes come from that). In the site's own tone, no "you don't teach it". The lede under the headline, the README's pitch, the meta description and the llms.txt summary carry it. The lede, verbatim: "You cook by feel. Your assistant writes it down, does the grams and swaps what you're out of. sudo.food keeps every version." Tests: the e2e asserts the lede; `tests/front-door.test.ts` asserts the README holds it; the site-build test asserts the meta description and `llmsTxt`'s summary hold "You cook by feel."
- [ ] **Do:** set the h1, the home page's title (front matter `title`, so `main.html` writes `sudo.food · …`; other pages keep `<page> · sudo.food`), `site_description` in `mkdocs.yml`, the README tagline. Redraw the card in `scripts/make-icons.ts` with the headline, and rebuild `og.png`.
- [ ] **Done when:** the tests pass, and `og.png` shows the headline.
- [ ] **Commit:** `feat(site): the headline gives your agents root access to the kitchen`

### Task 7: review

- [ ] Run `pnpm check`. Quote the summary lines (vitest, pgTAP, e2e).
- [ ] Load `builder:review` on `main..HEAD`, with this plan, the spec and `pnpm check`. Save the review at `~/.config/builder/reviews/sudofood/build-open-door-2.md`.
- [ ] Ship with `builder:ship`. The PR title is `feat(site): the landing page connects any assistant`, so the merge releases and deploys. Then check https://sudo.food and https://sudo.food/llms.txt live.

## Spec check

| Spec line | Task |
|---|---|
| One Connect block replaces the two vendor buttons; the address with Copy; three steps | Task 2 |
| Tabs with exact clicks for Claude, ChatGPT, Claude Code, Cursor, VS Code, each with its source and date | Task 2 (Cursor only if its page can be read) |
| Quick start copies the agent prompt | Task 2 |
| The marquee stays; the footer links to GitHub | unchanged (the footer shipped in part 1) |
| Clipboard blocked → selects and says Ctrl+C; never a false "Copied" (anti-goal) | Task 2 |
| No MCP → said plainly | Task 2 |
| The hero line rotates: first line at load, then a random other line, paused by the pause button, still under reduced motion, no line names a person (the owner, 2026-12-13: typed out like a terminal) | Task 4 |
| The agent prompt, no vendor named; `/llms.txt` adds OpenAPI and REST | Task 1 |
| The joke on the landing page; it does not read as a command to run (anti-goal) | Task 3 |
| Done when: Quick start puts the prompt on the clipboard | Task 2 |
| Done when: `/llms.txt` answers the prompt and the API addresses | Task 1 |
| Live totals under Quick start (the owner, 2026-12-13) | Task 5 |
| Headline for search and the card (the owner, 2026-12-13) | Task 6 |
| No private names (anti-goal) | Global constraints, and the grep before each commit |

## Calls

- The tabs follow the WAI-ARIA pattern and fall back to all panels without script. An exclusive `<details name>` accordion is less code, but it does not look like tabs, and the spec says tabs.
- Both pause buttons stop the hero line. The spec names the marquee's button. The hero's button sits next to the line, and WCAG 2.2.2 wants the pause control near the moving content.
- Cursor gets a tab only if Cursor's own page can be read at build time. Its docs URL redirected to another host on 2026-12-13.
- The hero keeps the address copy box. The Quick start button sits under it. The prompt is not on the page (the owner, 2026-12-13); the button holds it.
- The hero line holds a typed line for 5 s, then erases it and types the next. The spec said 8 s per line: typing, a 5 s hold and erasing come to about 8 s.

## Lens findings

- Engineering: one owner each for the prompt and the hero lines. The README test reads the same function, so README and site cannot drift. No Worker change.
- Design: the vendor buttons leave the hero, so a cook sees no "this is for Claude" signal first. The exact clicks stay one click away in the tabs.
- Architecture: not touched. There is no API, boundary or data change.

## Cold read

Not cold-read. The plan is a page change over a spec that was cold-read, and the owner reviews it with the mockup.
