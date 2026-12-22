# A visitor finds a recipe on the front page and hands it to their assistant in one click

## Who, and the moment

A visitor who has just landed on sudo.food. It could be a search result, a link a friend sent, or a link from an assistant. They are on a 16-inch laptop or on their phone. They want to know in a few seconds whether sudo.food has something to cook tonight, and how to start.

Evidence:
- The owner, 2026-12-22: "on my 16 inch macbook the whole website is cramped in the middle". The front page must give the visitor "immediate value out of this, without losing the vibe of the product".
- Today the front page has no recipe on it. A visitor who wants a recipe has to open /recipes or press ⌘K. The hero takes the first screen. The connector steps come after it, before any food.
- The site's width rule is `max-width: 61rem` (`site/overrides/assets/stylesheets/tui.css:120`). On a 1728 px wide screen, about 750 px of that width is empty.
- Lighthouse 12 run on https://sudo.food/ on 2026-12-22 (headless Chromium, default throttling, measured):

| | Performance | Accessibility | Best practices | SEO | LCP | CLS | TBT |
|---|---|---|---|---|---|---|---|
| Mobile | 64 | 100 | 93 | 100 | 1.2 s | 0.461 | 640 ms |
| Desktop | 90 | 100 | 93 | 100 | 0.6 s | 0.205 | 0 ms |

  The causes Lighthouse names: the JetBrains Mono swap moves the hero and the steps list (most of the CLS). `assets/hero.js` keeps the main thread busy (6.9 s over the run, 825 ms of scripting). Two stylesheets block render. The CSP blocks `site.webmanifest`, which logs a console error and costs the best-practices points.
- Recipe photos are served as uploaded: 0.3 MB to 3.9 MB each, up to 2000 px wide (measured on the six recipes with photos, 2026-12-22). A slider of covers at that size would be the heaviest thing on the page.

## Why it matters

- The front page is where most first visits start. Today it has no recipe on it, so a visitor sees no food until they click somewhere.
- Search engines rank on Core Web Vitals. Mobile CLS of 0.461 is "poor" (the threshold is 0.25). Google's "good" bar is CLS ≤ 0.1, LCP ≤ 2.5 s and INP ≤ 200 ms (https://web.dev/articles/vitals).
- The owner, 2026-12-22: "lets not damage the lighthouse score of the page and SEO, we must improve it".

## The experience

The layout follows the pattern of two sister sites of the owner (2026-12-22): a two-column hero of text 1fr and animation 0.9fr in a frame of at most 1680 px, and below about 860 px one column with the animation first and about 220 px tall. On desktop the animation is on the right and the text and search are on the left. On a phone the animation sits on top, small, and the search follows. The page uses the full width up to 1680 px, with fluid side padding. It keeps the terminal look: JetBrains Mono, the site's colours, `>` and `>_` marks.

**First screen, desktop (1440 × 900 and up):** header, then the hero row, then the top of the recipe slider. The visitor sees all three without scrolling.

**The hero.**
- The title and the mantra stay.
- The search box is the main element of the left column. Its label is `> find a recipe` and its placeholder is `carbonara, eggs, under 30 min…`. It shows the ⌘K hint.
- It is the ⌘K palette's search, mounted in the page: the same modules (`site/suggest.ts`, `site/recipes.ts`), the same `/recipes/index.json` index and the same suggestions. There is one search code path, not two.
- Under the box are four filter chips. Each one adds its term to the query, joined with ` AND `, and a chip whose term is already in the query adds nothing:

| Chip | Term |
|---|---|
| `+ under 30 min` | `total_minutes:[* TO 30]` |
| `+ with eggs` | `ingredients.tags:egg` |
| `+ easy` | `level:easy` |
| `+ with photos` | `photos:[1 TO *]` |

- Typing opens a list of up to 5 matches. ↵ opens the first match. Each match has a `>_` button.
- With no match, the list says: "Nothing matches. Ask your assistant to write it, and save it here."
- **The animation:**
  - The brick dish builds on the right.
  - A click or a tap builds the next dish: burger, steak, pizza, spaghetti.
  - Typing "sudo make me a sandwich" into the search builds a sandwich and closes the result list. This is the easter egg. When the phrase leaves the box, the animation goes back to the dish it showed before.
  - The animation has no caption and no pause button. With reduced motion it shows the finished dish and does not move.
- One line under the chips says that `>_` copies a prompt your assistant cooks from, with a link "exact clicks per assistant" to the connect page.

**The `>_ cook` button.** It copies one prompt for that recipe. A new function next to `agentPrompt` in `src/web/agent-prompt.ts` builds it from the recipe's id and title and the MCP address, in these words:

> Cook "<title>" with sudo.food. If sudo.food is not connected yet, add `<mcp address>` as a remote MCP server and sign me in with my email. Open the recipe `<id>`, fit it to my kitchen and how many we are, then walk me through it step by step and ask me at each checkpoint.
 A toast confirms the copy: "copied · Paste it into your assistant." When the clipboard is refused, the toast shows the prompt text, selected, so the visitor can copy it.

**The recipe slider.**
- It runs across the full width under the hero, with the heading `── cooking now on sudo.food · <n> recipes` and the link `all recipes →`.
- It scrolls slowly and without end: about 30 px a second, at a steady speed.
- The slider holds the published recipes in the order the /recipes page lists them. It has the same row data as /recipes, including each row's step photos.
- At rest, each card is a photo only: the recipe's cover. A recipe with no photo shows its title and `# no photo yet`.
- The cards repeat enough times to fill twice the widest frame (2 × 1680 px), so the loop has no gap. The repeats are `aria-hidden` and out of the tab order.
- **On hover (desktop) or tap (touch):**
  - The whole slider stops.
  - After 250 ms of hover the card plays its photos: each step photo in step order, then the cover. Each step photo shows for 1.8 s and the cover for 3 s, then the reel starts again.
  - A row of ticks shows the position. The label names the photo and its place in the reel: `step 3 · 4/8` is the fourth photo of eight, taken at step 3, and `done · 8/8` is the cover.
  - A recipe with one photo shows it and plays nothing. Its label is `1 photo`.
  - On touch, the first tap on a card plays it and shows the details. A second tap on the same card, or a tap on `open →`, opens the recipe.
- With fewer cards than fill one frame, the row stands still and does not loop.
  - The card shows the title, the time, the level, the author, `open →` and `>_ cook`.
  - When the pointer leaves or another card is tapped, the card goes back to its cover and the slider runs again.
- **Keyboard:** each card can take focus once. Focus acts as hover does. Enter opens the recipe.
- **Reduced motion:** the slider does not move and the reel does not play. The visitor scrolls the row by hand, and the photos change only when the visitor steps through them.
- A small `[❚❚]` control stops the scroll for visitors who want it still. WCAG 2.2.2 requires a way to stop content that moves for more than 5 seconds. With reduced motion on, the control is hidden, because nothing moves.

**Below the slider:** the pitch list keeps its place. The connector steps, the MCP address copy box and the tabbed clicks per assistant move to a new page, /connect. It is built by mkdocs from the same `agent-prompt.ts` data as today, with a "connect" item in the header menu and an entry in the sitemap. The line under the chips links to it. The footer's "privacy" link comes with the privacy spec, not with this work.

**Ways it goes wrong, and what the visitor sees:**
- **The recipe store does not answer:** the Worker serves the page without the slider section. The section is never in the HTML, so nothing collapses after the first paint. The search still works. The page never shows an empty slider or "0 recipes".
- **A photo fails to load:** that card shows the `# no photo yet` tile with its title.
- **JavaScript is off or fails:** the hero shows the finished burger, the search box submits to /recipes?q=…, and the slider is a row the visitor can scroll by hand, with real links.

## Non-goals

- No new recipe data and no ranking. The slider shows the published recipes, newest first, as /recipes lists them.
- No change to the MCP tools.
- No privacy page in this work: it has its own spec.
- No cookie banner and no analytics: the page sets no tracking.
- No kitchen-fit badges on the front page: that is the search-results spec.

## Anti-goals

- **Lighthouse goes down.** Any score or Core Web Vital on mobile or desktop is worse than the 2026-12-22 baseline above.
- **The layout jumps:** the font swap, photos that load late, or a slider that comes in after the first paint moves the content the visitor reads.
- **Hidden recipes:** the recipes in the slider are in the HTML that crawlers fetch as real `<a href="/recipes/<id>">` links, not painted in by script.
- **Megabytes before the visitor asks:** the page downloads step photos before the visitor hovers or taps a card, or it downloads a photo larger than the card needs.
- **Motion the visitor cannot stop:** the slider or the reel moves with reduced motion on, or the slider has no control that stops it.
- **A wrong prompt:** the copied prompt names a recipe other than the card's, or a dead MCP address.

## Surfaces

- **Photo hosts and CSP:** photos live on the API host (`/attachments/<id>/content`, `src/api/photos.ts`). Renditions are `https://sudo.food/cdn-cgi/image/width=<w>,format=auto/<photo URL>`. api.sudo.food is in the same zone, so transformations may fetch it. The home page's CSP (`scripts/build-site.ts`, `img-src 'self' data:`) stays as it is for renditions, which are on 'self'. No page loads an original photo on the front page. The anti-goal: a photo is blocked by the CSP, or the CSP is widened to any host.
- **Personal data:** cooks' handles show on the cards ("by <handle>"). They are public on /recipes today. The anti-goal: the card shows no field that /recipes does not already show publicly.
- **Third-party content in the page:** recipe titles, handles and photo alt text are written by cooks. The anti-goal: a recipe title with markup or script runs or changes the page. All cook text is escaped, as on /recipes.
- **Cost and quota:** photo renditions must fit Workers Free and the zone's free image allowance. The anti-goal: the front page creates a new paid charge. Each photo has at most two rendition widths, each in up to three formats (AVIF, WebP and the original's), so a photo costs at most six transformations a month: about 130 for today's 22 photos, far under the free 5,000.
- No auth, payment or secret surface touched. Checked: authentication, secrets, payments, uploads.

## Rulings

- 2026-12-22: the layout follows the sibling sites. The animation is on the right on desktop and on top, small, on a phone. Decided by: the owner.
- 2026-12-22: no caption and no pause button on the animation. A click builds the next dish. The sandwich is the easter egg. Decided by: the owner.
- 2026-12-22: per-recipe `>_ cook` copies one prompt, and the longer setup lives elsewhere. Decided by: the owner.
- 2026-12-22: an endless horizontal slider of recipes. At rest it shows photos only. On hover or tap it stops, plays the step photos first to last, and shows the details and `>_ cook`. Decided by: the owner.
- 2026-12-22: sensible timings (the values in The experience). Lighthouse and SEO must improve, not only hold. Decided by: the owner.
- 2026-12-22: **how the slider gets its recipes.** Three ways:
  - (A) The Worker serves `/` and fills the slider into the static home page with HTMLRewriter, cached at the edge as /recipes is. The cards are in the first HTML, so they cause no layout shift and crawlers see them. The cost is one Worker route and a database read per cache miss.
  - (B) The static page fetches `/recipes/index.json` after load. It is simple, but crawlers miss the cards and they move the layout when they arrive.
  - (C) The site build writes a snapshot of recipes into the page. It costs no request, but the page is stale until the next deploy.

  Pick: A, because only A meets both the layout-jump and the hidden-recipes anti-goals. Proposed by the agent, confirmed by the owner on 2026-12-22.
  How A works: `src/index.ts` answers `/` before it falls back to `ASSETS`. It fetches the built home page from `ASSETS` and fills an empty slider slot (an element the template marks for it) with HTMLRewriter. It takes its rows from the same query that /recipes uses. The page has the same edge cache as /recipes (60 s today). `/` does not count as a /recipes page view for the rate limit, because a front page visit runs no filter.
- 2026-12-22: **photo renditions** use Cloudflare image transformations on the sudo.food zone (`/cdn-cgi/image/width=…,format=auto/…`). They are free up to 5,000 unique transformations a month. 22 photos today × 2 sizes is well under that. Proposed by the agent. The owner said yes to enabling them on 2026-12-22.

- 2026-12-22: the answers to the second cold read: the chip uses `photos:[1 TO *]`, the touch rules, the still row below one frame, the hidden control under reduced motion, a median of three Lighthouse runs, the Playwright check against the local Worker, and the privacy link with the privacy spec. Proposed by the agent, approved by the owner.
- 2026-12-22: **the `>_ cook` prompt names the recipe by its id only**, never its title. A cook writes the title, and the visitor pastes the prompt into their own assistant, where it reads as the visitor's own words. The assistant reads the title through sudo.food, which marks cooks' words as untrusted. This replaces the prompt wording in The experience and the "contains "Crispy Porchetta"" Done-when line. Found by a security review during build. Decided by: the owner.
- 2026-12-22: **card-size photos come through the API's photo route** (`/attachments/<id>/content?w=320|640`), not `/cdn-cgi/image` URLs. The route checks that the photo is public and clears its sizes when the photo is deleted, so a deleted or hidden photo stops loading at once. The front page's CSP allows images from the API origin, as /recipes does. This replaces the Surfaces line on photo hosts and the rendition URL in Rulings. Found by a security review during build. Decided by: the owner.
- 2026-12-22: the front page's photos are Worker requests and count against the Workers Free plan's 100,000 requests a day (about 4,000–5,000 visits that hover a few cards). Accepted; watch the daily count, and move to the paid plan if it nears the limit. Decided by: the owner.
- 2026-12-22: spec approved. Decided by: the owner.

## Left to the builder

- How the brick animation is drawn (SVG plus CSS or a lighter canvas loop), within the TBT target. It must pause when it is off screen or the tab is hidden.
- The font fix: preload the regular weight, and a fallback with `size-adjust` metrics, or another way that keeps CLS within the target.
- The rendition widths and the `srcset`. Card covers are about 280 px wide, so a 1× and a 2× size cover it.
- How the card HTML carries its step photo URLs (a data attribute or a small JSON block), as long as no step photo downloads before a hover or tap.

## Calls to check

- **The CSP blocks `site.webmanifest`.** Recommendation: add `manifest-src 'self'` in this work, because it is the best-practices point the page loses today. Cost if wrong: the score stays at 93.

## Done when

- A script in the repository runs Lighthouse 12 on https://sudo.food/ three times per form factor, with the baseline's settings, and reports the median. The median gives:
  - **Mobile:** performance ≥ 90 (64 today), CLS ≤ 0.05 (0.461), TBT ≤ 150 ms (640 ms), LCP ≤ 2.0 s.
  - **Desktop:** performance ≥ 98 (90), CLS ≤ 0.05 (0.205).
  - **Both:** accessibility 100, best practices 100 (93), SEO 100, no console error.
- On a 1440 × 900 window and on a 1728 × 1117 window, the hero row and the top of the slider show without scrolling. On 1728 the content uses the width up to 1680 px.
- On a 390 × 844 phone, the animation is on top, small, and the search shows without scrolling.
- `curl https://sudo.food/` returns HTML that has an `<a href="/recipes/<id>">` for each published recipe.
- In the Playwright end-to-end suite, against the local Worker with the new `/` route, hovering a card with step photos stops the slider. After 250 ms the card shows its first step photo, after 1.8 s more its second, and after the last step its cover. Moving away starts the slider again. `[❚❚]` stops it, and the card that has focus acts as on hover.
- That test's network log has no request for a step photo before a hover or tap. It has no request to `/attachments/` from the front page that is not through `/cdn-cgi/image/`.
- A unit test: the prompt for the recipe `porchetta-crispy` contains `porchetta-crispy` and the MCP address from config, and no recipe title. The owner pastes it once into a new Claude chat and the cook of that recipe starts (owner check, after deploy).
- /connect shows the connector steps, the MCP address and the clicks per assistant. The header menu links to it.
- With reduced motion on, nothing on the page moves.
- With JavaScript off, the hero shows the finished burger, the search submits to /recipes?q=…, and the slider row scrolls by hand with working links.
- With the recipe store stopped (local Supabase down), `/` answers 200 with no slider section.
- A recipe titled `<img src=x onerror=alert(1)>` shows as text on its card.

## Cold read
Cold read: 2026-12-22, 1 fresh reader. Blocker 3, major 8, nit 4. Fixed 15, contested 0, for the person 0, declined 0. Second read: 17 left (2 blocker, 10 major, 5 nit). The owner approved the answers to the 9 that change the build (Rulings, 2026-12-22). The other 8 are details for the plan: prompt escaping, the config key, the rate-limit path, the HTMLRewriter slot, the stale-asset fallback, best practices beyond the manifest, the /connect nav entry, the sandwich dish in `site/hero.ts`.
