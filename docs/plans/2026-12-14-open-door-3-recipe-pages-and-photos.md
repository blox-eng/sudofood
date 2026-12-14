Spec: docs/specs/2026-12-13-sudo-food-open-door.md (part 3: sections 4 and 5, and photos on from #5)
Spec approved: 2026-12-13
Test command: pnpm check
Plan approved: 2026-12-14 by the owner
Next: builder:build

# Open door, part 3: a search finds a recipe page with its photo

A cook searches "porchetta exact grams" and lands on `https://sudo.food/recipes/porchetta`: the dish's photo, the grams, the steps and the connect block. The page is rendered by the Worker from the database, so a recipe the owner publishes is live at once, with no build.

## What exists today

- `src/web/layout.ts` `renderPage` draws the Worker's own pages (404, admin, report) in the TUI look. It always sends `cache-control: no-store`, its CSP allows images only from `'self'`, and it has no meta description, no canonical link and no place for JSON-LD.
- `src/index.ts` serves the site's built files first, then the Worker's pages; any other path gets `notFoundPage`. `/recipes/carbonara` answers 404 today (measured).
- `GET api.sudo.food/recipes/{id}` (`src/api/routes/recipes.ts`) reads `recipes_current` (the recipe joined to its `current_version`) and gives `attachment_ids`. A file that anyone may read has the address `contentUrl(env, id)` (`src/api/attachment.ts`) on the API host, kept at the edge for a year.
- Photos are off: `photosReady` is false in production because the two S3 secrets are not set and `SUPABASE_S3_REGION` is still the `GO-LIVE` placeholder (`wrangler.jsonc:93`). The production database's pooler host names the region `eu-central-1`. `release.yml` already runs `pnpm seed:photos` when both secrets are set, and the seed links each library photo to its recipe, the cover first.
- Production has six published recipes (read-only query, 2026-12-14): calamari, carbonara, doner, porchetta, salmon and smash-burger. smash-burger was published from the chat; the repo holds it only as `library/drafts/smash-burger.json`.
- Library photos exist for calamari, doner and porchetta only. Carbonara, salmon and smash-burger have none.
- The connect steps live in `site/overrides/home.html:8` as a Jinja list; the agent prompt lives in `src/web/agent-prompt.ts` and reaches the landing page through the home page's front matter (`scripts/build-site.ts` `home()`). The site footer links the repo at `https://github.com/blox-eng/sudofood` (`site/overrides/main.html:50`).
- Done cooks are public: the policy "own or public" lets anyone read a cook with `status = 'done' and not hidden`. A cook's `rating` is 1 to 5 or null.
- The site has four built pages: `/`, `/docs/`, `/docs/filters/`, `/docs/data/`. `mkdocs.yml` has no `site_url`, so Material writes no canonical link, and `build-site.ts` deletes mkdocs's `sitemap.xml`. Only the landing page has its own description; the docs pages repeat the site's.
- `https://sudo.food/robots.txt` answers 200 with Cloudflare's managed content-signal comments and no rules. Cloudflare puts those comments before whatever the Worker answers.

## File map

- `wrangler.jsonc` (change): `env.production.vars.SUPABASE_S3_REGION` becomes `eu-central-1`.
- `docs/runbooks/go-live.md` (change): "Switch photos on" says the region is set and lists only the owner's key step and the four secrets.
- `supabase/migrations/0036_recipe_rating.sql` (create): `public.recipe_rating(recipe text)` gives the count and average of the public ratings of one recipe.
- `supabase/tests/recipe_rating.sql` (create): its pgTAP tests.
- `src/web/recipe.ts` (create): reads one published recipe for its page (`readRecipePage`) and draws it with its JSON-LD (`recipeDocument`).
- `src/web/sitemap.ts` (create): `/sitemap.xml` and `/robots.txt` on the site host.
- `src/web/layout.ts` (change): `renderPage` takes a description, a canonical address, JSON-LD, an extra image origin and a cache time.
- `src/index.ts` (change): routes `/recipes/<slug>`, `/sitemap.xml` and `/robots.txt` on the site host only.
- `site/mkdocs.yml` (change): `site_url` from `SITE_ORIGIN`, so each built page has its canonical link.
- `site/docs/docs/*.md`, `scripts/build-site.ts` (change): each docs page gets its own description; the build keeps mkdocs's sitemap as `dist/sitemap-pages.xml`.
- `src/web/agent-prompt.ts` (change): also owns `connectSteps`, the three steps, and `repoUrl`; the build passes both to the home page's front matter, so the landing page and the recipe page show the same words.
- `site/overrides/home.html`, `site/overrides/main.html` (change): read the steps and the repo address from the front matter and `config.extra` in place of their own copies.
- `tests/recipe-page.test.ts`, `tests/sitemap.test.ts` (create); `tests/site-build.test.ts`, `tests/production.test.ts`, `e2e/site.spec.ts` (change).

Two new parts: one SQL function, one web module pair (`recipe.ts`, `sitemap.ts`). No new dependency.

## Global constraints

- Recipe pages and the sitemap come from the Worker at request time, never from the build (ruling 2026-12-13).
- A page shows only a `published` recipe at its `current_version`. Draft, rejected and unknown slugs answer the site's 404 page with status 404.
- Text from the database is escaped in HTML through `html`. In JSON-LD every `<` is written as `<`.
- The JSON-LD claims nothing the page does not show: name, image, yield, total time, ingredients, steps and rating each appear on the page.
- A page shows no cook's handle, notes or observations. The rating is a count and an average only.
- The public repo names no person, email, machine or home path. Grep the staged diff against the deny-list before each commit.
- Copy in the owner's voice, short and blunt. No hint copy.

## Tasks

### Task 1: photos switch on in production

**Files:** `wrangler.jsonc`, `docs/runbooks/go-live.md`, `tests/production.test.ts`

**Test first:** in `tests/production.test.ts`, beside its `production` config: `the production config has its Storage region`: assert and assert `vars.SUPABASE_S3_REGION === "eu-central-1"`. Also assert `photosReady({ ...vars, SUPABASE_S3_ACCESS_KEY_ID: "k", SUPABASE_S3_SECRET_ACCESS_KEY: "s" })` is true.

**Run:** `pnpm vitest run tests/production.test.ts -t "Storage region"`. Before: fails, the value is the `GO-LIVE` placeholder. After: passes.

**Do:** set the region. In the runbook's "Switch photos on", step 2 (the region in `wrangler.jsonc`) becomes "Done: `eu-central-1`, in part 3 of the open door." In "Supabase" step 6, the sentence that asks to put the region in `wrangler.jsonc` says the same. The secret counts in the checks do not change: the region is a var, not a secret.

**Outside the repository, in this order, each after the owner's yes:**
1. The owner: Supabase dashboard, **Storage**, **Settings**, **S3 Connection**, **Enable connection**, **New access key** `sudofood worker`. Keep both values in the password manager.
2. The builder, with the values the owner pastes into the terminal prompt (never into the chat): `pnpm exec wrangler secret put SUPABASE_S3_ACCESS_KEY_ID --env production` and `… SUPABASE_S3_SECRET_ACCESS_KEY …`; `gh secret set SUPABASE_S3_ACCESS_KEY_ID --env production` and the same for the secret key.
3. The next release deploy uploads the library's photos. Check: `curl -s https://api.sudo.food/recipes/porchetta | jq '.attachment_ids | length'` prints 5.

**Done when:** the test passes. After the owner's step and the deploy (outside the build): porchetta, doner and calamari each have at least one `attachment_id` on the API.

**Commit:** `fix(photos): production names its Storage region`

### Task 2: the database gives a recipe's public rating

**Files:** `supabase/migrations/0036_recipe_rating.sql`, `supabase/tests/recipe_rating.sql`

**Test first (pgTAP):**
- three done cooks of `carbonara` rated 5, 4 and null, one cooking cook rated 1, one hidden done cook rated 1: `recipe_rating('carbonara')` is `{"count": 2, "average": 4.5}`.
- a recipe with no rated done cook: `{"count": 0, "average": null}`.
- an unknown recipe: `{"count": 0, "average": null}`.
- the function is `security invoker`, `search_path ''`, and executable by `anon` and `authenticated` only (not `public`).

**Run:** `pnpm test:db`. Before: fails, no such function. After: passes.

**Do:** `public.recipe_rating(recipe text) returns jsonb`, language sql, stable, security invoker. It counts `public.cooks` where `recipe_id = recipe and status = 'done' and not hidden and rating is not null`. The average is a jsonb number rounded to one decimal (`round(avg(rating), 1)`), so the test compares `4.5` as a number. The filter repeats the policy's condition, so a signed-in caller's own cooking cook is never counted. It uses the index `cooks_recipe_idx`.

**Done when:** `pnpm test:db` passes.

**Commit:** `feat(db): a recipe's public rating in one call`

### Task 3: a published recipe reads as a page model

Surface: public content

**Files:** `src/web/recipe.ts`, `tests/recipe-page.test.ts`

**Test first:** against the local stack (as `tests/api-recipes.test.ts` does):
- `readRecipePage(env, "carbonara")` gives title, `level`, `total_minutes`, `base_servings`, the ingredients with grams, the steps with label and text, `rating` and `image` (`undefined` when the recipe has no photo).
- hostile: a draft recipe, a rejected recipe and an unknown slug each give `undefined`.
- hostile: a recipe whose newest version is a draft gives its published `current_version`, not the draft.
- hostile: the returned object has no key `notes`, `handle` or `observations` at any depth (walk it).
- a recipe with a photo gives `image` = `contentUrl(env, attachment_ids[0])`.

**Run:** `pnpm vitest run tests/recipe-page.test.ts`. Before: fails, no module. After: passes.

**Do:** `readRecipePage(env: Env, slug: string): Promise<RecipePage | undefined>`. It reads with `db(env)` (anon), so RLS applies too: `/recipes_current?select=id,title,version,level,total_minutes,body,attachment_ids,created_at,updated_at&id=eq.<slug>&status=eq.published`, and `/rpc/recipe_rating` in parallel. A database that does not answer throws the `ApiError` 503 that `pageError` already turns into the down page. `RecipePage` is exactly:
```ts
type RecipePage = {
  slug: string; title: string; level: "easy" | "medium" | "hard"; totalMinutes: number; servings: number;
  ingredients: { name: string; grams?: number; estimated: boolean }[];
  steps: { label: string; text: string }[];
  rating: { count: number; average: number | null };
  image?: string; updatedAt: string;
  estimatedTotalMinutes: boolean; estimatedServings: boolean;
};
```
`servings` is `body.base_servings`, never scaled. Ingredients and steps keep their order; `part` is not shown. An ingredient is `estimated` when `verify_fields` holds `/ingredients/<i>/grams`; `estimatedTotalMinutes` and `estimatedServings` come from `/total_minutes` and `/base_servings`. Every other pointer is about a figure the page does not show, and is ignored.

**Done when:** the tests pass.

**Commit:** `feat(web): read a published recipe for its page`

### Task 4: the recipe page and its JSON-LD

Surface: public content

**Files:** `src/web/recipe.ts`, `src/web/layout.ts`, `tests/recipe-page.test.ts`

**Test first:** `recipeDocument(c, page)` on fixed `RecipePage` objects, no database:
- hostile: title `</script><script>alert(1)</script>` and a step text `<img src=x onerror=alert(1)>`: the HTML has no `<script>alert` and no `<img src=x`; the JSON-LD block contains `</script>` and parses with `JSON.parse` to the original title.
- the JSON-LD parses as `@type: Recipe` with `name`, `recipeYield` `"2 servings"`, `totalTime` `"PT35M"`, `recipeIngredient` (`"200 g Fresh tagliatelle (raw weight)"`), `recipeInstructions` as `HowToStep` with `name` and `text`, `author` `{ "@type": "Organization", "name": "sudo.food" }`. No `datePublished`: the row's `created_at` is the first draft's date, not the publish date, and Google does not require it.
- each of name, yield, the time, every ingredient line and every step text appears in the page's visible text (tags stripped).
- with `rating.count` 0: no `aggregateRating` and no rating line. With count 2, average 4.5: `aggregateRating` `{ ratingValue: 4.5, ratingCount: 2, bestRating: 5, worstRating: 1 }`, and the page shows `4.5/5 from 2 done cooks`.
- with no `image`: no `image` key and no `<img>`. With one: `image` is that address and the page has `<img alt="<title>">` with it.
- an ingredient with no `grams` shows its name alone, on the page and in `recipeIngredient`.
- a figure marked estimated in `RecipePage` shows with `≈` before it (`≈ 200 g Fresh tagliatelle`, `≈ 35 min`), and the page says `≈ estimate, not yet checked`. With none, no legend.
- the head has `<meta name="description">` (title, servings, minutes, level, at most 160 characters), `<link rel="canonical" href="https://sudo.food/recipes/carbonara">`, `og:title`, `og:url` and `og:image` when there is an image.
- the CSP allows `img-src 'self' <api origin>` on this page only. `renderPage` with no new options gives the same headers and HTML as before (regression: the 404 page snapshot).

**Run:** `pnpm vitest run tests/recipe-page.test.ts`. Before: fails. After: passes.

**Do:**
- `renderPage` takes optional `description`, `canonical`, `jsonLd` (an object, serialized with `JSON.stringify` then `<` → `<`, in `<script type="application/ld+json">`), `imgOrigin` and `cacheSeconds`. With `cacheSeconds`, `cache-control` is `public, max-age=<n>`; without, `no-store` as today.
- `recipeDocument(c: Context, page: RecipePage): Response` draws panels in the TUI look:
  - `[1] <title>`: the photo, then the line `<servings> servings · <minutes> min · <level>`, then the rating line when there is one;
  - `[2] ingredients`: `<grams> g <name>`, one per line;
  - `[3] steps`: numbered, label bold, then text;
  - `[4] cook it with your assistant`: the MCP address `readHosts(env).mcp`, the three `connectSteps` from `agent-prompt.ts` as an ordered list, and a link to `/` for Quick start.
- The Worker layout's footer adds `source` linking `repoUrl`. Move the steps out of `home.html:8` and the address out of `main.html:50` into `agent-prompt.ts`, passed through the home front matter and `mkdocs.yml` `extra.repo` (set by the build), so each fact has one owner. The landing e2e that checks the three steps keeps passing (regression).

**Done when:** the tests pass.

**Commit:** `feat(web): a recipe page with schema.org Recipe JSON-LD`

### Task 5: `/recipes/<slug>` answers on the site, cached at the edge

Surface: public content

**Files:** `src/index.ts`, `src/web/recipe.ts`, `tests/recipe-page.test.ts`, `e2e/site.spec.ts`

**Test first:** through `worker.fetch` with the split hosts (as `tests/site-stats.test.ts`):
- `GET https://sudo.food/recipes/carbonara`: 200, `text/html`, `cache-control: public, max-age=300`, the JSON-LD present.
- `GET …/recipes/carbonara/`: 308 to `/recipes/carbonara`.
- hostile: `/recipes/Carbonara`, `/recipes/..%2fadmin`, `/recipes/carbonara.json` and a draft's slug each answer the 404 page with 404 and `no-store`.
- `GET https://api.sudo.food/recipes/carbonara` still answers the REST JSON (regression).
- a second request within the test answers from `caches.default` with `x-cache: hit` and makes no database call (spy on `fetch`); the first answer has no `x-cache` header. `beforeEach` deletes the page's cache key, as `tests/site-stats.test.ts` does.
- `HEAD` after a `GET` answers 200 from the same cache entry with no body.
- a 404 is never put in the cache: publish a recipe in the test after a 404 for its slug, and the next request answers 200.
- e2e: `/recipes/carbonara` on the local stack shows the title as `h1`, and the page passes the existing axe check of `site.spec.ts`.

**Run:** `pnpm vitest run tests/recipe-page.test.ts` and `pnpm build:site && pnpm test:e2e e2e/site.spec.ts -g recipe`. Before: 404s. After: pass.

**Do:** in the site branch of `src/index.ts`, after the `ASSETS.fetch` lookup (the build makes nothing under `/recipes/`), `GET|HEAD /recipes/:slug` with `slug` matching `^[a-z0-9]+(-[a-z0-9]+)*$` calls `recipeResponse(c, slug)`. It answers from `caches.default` under the key `<site>/recipes/<slug>`, else reads, draws, and puts a 200 response in the cache with `executionCtx.waitUntil`. A trailing slash redirects with 308. A path under `/recipes/` that does not match the pattern never reaches the cache: it falls through to `notFoundPage`, `no-store`. Pages count against `READ_LIMIT` already (the `sitePage` pattern matches).

**Done when:** the tests pass.

**Commit:** `feat(web): recipe pages at sudo.food/recipes/<slug>`

### Task 6: every built page has its own title, description and canonical

**Files:** `site/mkdocs.yml`, `site/docs/docs/filters.md`, `site/docs/docs/data.md`, `scripts/build-site.ts`, `tests/site-build.test.ts`

**Test first:** in `site-build.test.ts`, build into a temp folder with origin `https://sudo.food`, then for each `index.html`:
- it has exactly one `<link rel="canonical">`, equal to the origin plus its path;
- its `<title>` and `<meta name="description">` are unique across the four pages;
- `dist/sitemap-pages.xml` exists and lists the four addresses; `dist/sitemap.xml` does not exist.

**Run:** `pnpm vitest run tests/site-build.test.ts`. Before: no canonical, a shared description. After: passes.

**Do:** `site_url: !ENV [SITE_ORIGIN, "http://localhost:8787"]` in `mkdocs.yml`. A `description:` in the front matter of each docs page, and in `apiDocs()` for `/docs/`. The build renames mkdocs's `sitemap.xml` to `sitemap-pages.xml` and still deletes `sitemap.xml.gz` and `404.html`.

**Done when:** the test passes.

**Commit:** `feat(site): each page has its own description and canonical address`

### Task 7: `/sitemap.xml` and `/robots.txt` from the Worker

Surface: public content

**Files:** `src/web/sitemap.ts`, `src/index.ts`, `tests/sitemap.test.ts`

**Test first:**
- `GET https://sudo.food/sitemap.xml`: 200, `application/xml`, `cache-control: public, max-age=60`. It holds the four built pages and one `<url>` per published recipe with `<loc>https://sudo.food/recipes/<slug></loc>` and `<lastmod>` from `updated_at`.
- hostile: a draft and a rejected recipe are not listed.
- a recipe published in the test, after the cache is cleared as the 60 s would, is listed.
- `GET /robots.txt`: `User-agent: *`, `Allow: /` and `Sitemap: https://sudo.food/sitemap.xml`.
- both answer 404 on the API and MCP hosts.
- the database down: `/sitemap.xml` answers 503 with `no-store`, never a sitemap with no recipes.
- `ASSETS` answers 404 for `/sitemap-pages.xml` (a build that lost it): the sitemap lists `/` and the recipes, and logs `sitemap: the build wrote no sitemap-pages.xml`. Test with an `ASSETS` stub.

**Run:** `pnpm vitest run tests/sitemap.test.ts`. Before: 404. After: passes.

**Do:** `sitemap(c)`: the `<loc>` lines of `env.ASSETS` `/sitemap-pages.xml`, plus `/recipes?select=id,updated_at&status=eq.published&order=id` through `db(env)`, in one `<urlset>`, cached at the edge 60 s as `/stats.json` is. `robots(c)`: the three lines, `text/plain`, max-age 3600.

**Done when:** the tests pass.

**Commit:** `feat(web): sitemap.xml lists every published recipe`

### Task 8: the landing page names the assistants people cook with, and claims only what their makers say

Added 2026-12-14 at the owner's request: "remove vscode and claude code sudo.food is not for fucking coding, its for cooking, lets put all possible assistants PEOPLE could be using", and clean up false claims such as the ChatGPT plan line.

**Files:** `site/overrides/home.html`, `src/web/agent-prompt.ts` (the assistant list), `README.md`, `docs/runbooks/go-live.md` (the ChatGPT line only), `e2e/landing.spec.ts`, `tests/front-door.test.ts`

**Test first:**
- `e2e/landing.spec.ts`: the marquee and the tabs name exactly the list below, in that order; none of `Claude Code`, `VS Code`, `Cursor`, `Windsurf`, `Zed`, `Goose`, `Cline`, `Continue`, `LibreChat`, `Raycast`, `GitHub Copilot` appears on the page.
- `tests/front-door.test.ts`: README has no `Claude Code`, `Cursor`, `Business or Enterprise` or `developer mode`; README names the same assistants as `assistants` in `agent-prompt.ts`.
- Each tab with clicks has a source link to the maker's own domain (`claude.com`, `openai.com`, `google.com`, `mistral.ai`, `perplexity.ai`, `x.ai`, `microsoft.com`) and a "read on" date. A tab with no source link has no plan name (`Free`, `Plus`, `Pro`, `Business`, `Enterprise`, `Team`) in it.

**Run:** `pnpm build:site && pnpm test:e2e e2e/landing.spec.ts` and `pnpm vitest run tests/front-door.test.ts`. Before: fail. After: pass.

**Do:**
1. `assistants` in `agent-prompt.ts`, the one owner of the list: Claude, ChatGPT, Gemini, Copilot, Perplexity, Le Chat, Grok, Meta AI, DeepSeek, Kimi, Qwen. The marquee shows them, then "anything else".
2. For each, the builder reads the maker's own help page on the day of the build (web fetch, read-only). A tab gets the exact clicks and the plans only when that page states them, with the page's link and the date read. Third-party guides never count.
3. When the maker's own pages describe no way to add a remote MCP server, the tab says: "<Name>'s own help says nothing about adding an MCP server (read <date>). If your app has one, the three steps above work. If not, sudo.food can't reach it yet." No guess about plans or menus.
4. Remove the Claude Code and VS Code tabs. Remove the ChatGPT line "Custom MCP servers are available for ChatGPT Business and Enterprise/Edu…" unless OpenAI's own help page says exactly that on the build day; replace it with what that page says.
5. README "Connect any assistant": the three steps, the prompt and the same list; no per-vendor plan claims; no Claude Code line. The go-live runbook's ChatGPT check (step 11) follows OpenAI's page too. The runbook's Claude Code checks stay: they are the owner's test tool, not the site's.

**Done when:** the tests pass, and each plan claim on the page traces to a maker's page linked beside it.

**Commit:** `fix(site): the landing page names the assistants people cook with, and only their makers' facts`

### Task 9: review

Load `builder:review` on the branch, with this plan, the spec and `pnpm check`. Fix each Critical and Important finding test-first, at most two rounds. After the merge and the deploy, check live:
- `https://sudo.food/recipes/porchetta` in Google's Rich Results Test: Recipe, valid (needs Task 1's photos live);
- Lighthouse SEO on `/` and `/recipes/porchetta`: 100;
- `/sitemap.xml` lists the six published recipes named under "What exists today".

## Lens findings

- **Scope.** `GET /recipes/{id}` in `recipes.ts` already reads a recipe, but it scales, expands codes and returns JSON for agents. The page needs a smaller, read-only shape. `readRecipePage` reuses `db`, `readRows`, `contentUrl` and the `html` escaper, and adds no second reader of drafts. Ten files change; two new parts. No change.
- **Rating in one call.** Reading every done cook's rating row by row grows with each cook. Added Task 2 (one SQL function on an existing index).
- **Edge cache and publishing.** Cloudflare's Cache API deletes in one data centre only, so a purge on publish cannot clear every edge. Ruling: no purge; short cache times instead. A new slug is never cached as 404, so it is live at once; a changed version shows within 5 minutes; the sitemap within 60 s, which meets "a recipe published a minute ago is on it".
- **Failure in production: the database is down.** The page and the sitemap answer the down page or 503, never an empty sitemap (tenet 7). In Tasks 5 and 7.
- **Failure: a cook's text in a title.** Recipes are published by the owner, but a draft from a stranger can become one. Escaping is tested with hostile text in Task 4.
- **Design: states of the recipe page.** Success: the page. Not found: the existing 404 page ("404: dinner not found"), rating 9. No photo: the page without an image, rating 8; a 10 shows the dish, which needs the owner's photo (Calls). No rating: no rating line, rather than "0 cooks", rating 9. Down: the existing down page.
- **Design: estimates.** `verify_fields` marks grams nobody has checked. The page marks them `≈` with one plain legend line, so the page claims no more than the API does. Added to Task 4.
- **Architecture: one owner per fact.** The site's pages stay owned by the build (`sitemap-pages.xml`); recipes stay owned by the database. The Worker joins the two and owns neither.
- **Regression.** `renderPage` changes for every Worker page: the 404 page test in Task 4 pins the old output. The REST route on the API host is pinned in Task 5.
- **Performance.** A page is two database calls, and none on a cache hit. The sitemap is one call for up to a few hundred rows, once a minute per data centre.

## Spec check

| Spec line | Task |
|---|---|
| `/recipes/<slug>` shows title, photo, time, level, servings, grams, steps, rating, connect block | Task 4, Task 5 |
| The page carries schema.org Recipe JSON-LD | Task 4 |
| Rendered on request and cached; publishing makes the page live at once, with no build | Task 5 (no 404 cache), Lens findings |
| Newest published version; a slug with none answers the 404 page | Task 3, Task 5 |
| Photos switched on; each library recipe has its photo | Task 1 |
| No photo: the page still renders, no `image` in its JSON-LD | Task 4 |
| Every page has its own title, description and canonical | Task 4, Task 6 |
| `sitemap.xml` lists the landing page, the docs pages and every published recipe | Task 6, Task 7 |
| `robots.txt` allows everything and names the sitemap | Task 7 |
| Done when: Rich Results Test passes for Recipe | Task 9 (on porchetta; see Calls) |
| Done when: a recipe published a minute ago is on the sitemap | Task 7 |
| Done when: Lighthouse SEO 100 on the landing page and one recipe page | Task 9 |
| Owner, 2026-12-14: only assistants people cook with; no false claims | Task 8 |
| Anti-goal: a page shows a draft, a rejected recipe or a cook's notes | Task 3, Task 5, Task 7 |
| Anti-goal: the JSON-LD claims a rating or time the page does not show | Task 4 |
| Non-goal: no recipe pages built at deploy time | Task 5 (Worker only) |
| Surface: public content, escaped text | Task 4 |

## Calls

- **Carbonara has no photo,** and Google lists a recipe as a rich result only with an image. The spec's done-when names carbonara. Recommendation: run the Rich Results Test on porchetta, which has five photos; carbonara, salmon and smash-burger pass once the owner adds a photo of each to `library/photos/<slug>/cover.jpg` (or through the API). Cost if wrong: the check fails on carbonara until then.
- **Region `eu-central-1`** is read from the production database's pooler host. The S3 settings page shows it too; the owner confirms it there in step 1.
- **No list page at `/recipes/`.** The spec does not ask for one; the sitemap is how search finds the pages. Cost if wrong: one more page later.
- **Cache times:** recipe pages 300 s, sitemap 60 s, robots 3600 s ("Left to the builder").

## Cold read

Cold read: 2026-12-14, 1 fresh reader. Blocker 0, major 8, nit 6. Fixed 12, contested 1, for the person 0, declined 1. Second read: 11 left (5 major, 6 nit), for the person with the approval request.

- Contested, major 1 ("six published recipes", smash-burger): production holds six published recipes, smash-burger among them (`select id,status from public.recipes`, 2026-12-14). Added to "What exists today" so the plan says it.
- Declined, nit 13: "Plan approved: no" is the state before approval.

## Changes during build

- 2026-12-14: Task 8 added before the review at the owner's request (assistants for cooking, no coding tools, no unsourced claims). The review is now Task 9. The second cold read's five answers were approved with the plan: a stub `ASSETS` in the sitemap test; `image` only when `photosReady`; steps and repo address pass through the home front matter as the prompt does; the trailing-slash redirect runs before the `ASSETS` lookup; Task 9 checks robots.txt in Lighthouse.
