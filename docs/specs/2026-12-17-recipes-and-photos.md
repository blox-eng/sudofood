# A cook finds tonight's recipe by its photo, and their own photos go live with their recipe

## Who, and the moment

Two people, one loop.

**The browsing cook.** It is 18:00. They open sudo.food on a laptop or a phone to pick dinner. Today the site has no recipe list: `src/index.ts` serves only `/recipes/<id>`, so a recipe is reachable by its address, the sitemap or an assistant. They want to see the dishes, narrow them to "under 45 minutes, pork", and open one.

**The cook who just finished.** They cooked the porchetta with an assistant, recorded a photo of the skin at step 1 (`put_observation` `attachment_ids`) and a photo of the plate (`update_cook` `attachment_ids`), and said "save this as my version". The version goes live (spec 2026-12-16), but `save_cook_as_recipe` creates it with `attachment_ids: []` (`src/api/routes/cooks.ts`), so the photos stay behind. Adding one to the live recipe answers 409 "A published recipe's photos are the owner's to change." (`src/api/routes/recipes.ts`, `update_recipe`).

Evidence: the owner, 2026-12-17: "recipes and their photos are first class citizen, including step photos". Live data: 3 of 16 published recipes have a photo (calamari 1, doner 1, porchetta 5). The owner approved a clickable prototype, kept outside the repository; the experience below says everything it shows.

## Why it matters

A recipe text is what any assistant writes. A dish that a real cook made, with the photo of how it came out, is what sudo.food has and others do not. Today a visitor cannot browse at all, and a cook's photos never reach their recipe (measured: the save path copies none).

## The experience

### The recipes page

1. A new header on the worker pages (`src/web/layout.ts` has none today) and the docs header (`site/overrides/main.html`) both get a **recipes** link to `sudo.food/recipes`.
2. `/recipes` opens in the **split** view: a boxed list on the left, a preview on the right. Box titles sit in the border (`recipes ─ 16 of 16`, `preview`). The focused box has the green border.
   - Each list row: a small cover photo (or `--`), the title, `level · main`, `by <handle>` for a cook-written recipe, and the time (`35 min`, `4 h 40`).
   - The preview shows the selected recipe: a large cover, a strip of its photos labelled `cover` or `step <n>`, the title, the facts, the first lines of step 1 and **open the recipe**.
3. **Featured**, with no search only. Three slots, filled in this order, each with a recipe not already featured: the most cooked (highest `cooked`, at least 1; ties go to the newest); the newest cook-written recipe; the newest recipe with a photo. "Newest" is the latest `created_at`. An empty slot is left out. Featured recipes come first in the list, marked `▲`, and are not repeated below. The rest follow in the API's order for `sort=-created_at`.
4. Two more views: **gallery** (a featured row of one large and two smaller photo cards, then a grid of photo cards) and **table** (photo, name, time, level, main, by, photos). A control above the list and the keys `1` `2` `3` switch views. The page remembers the last view in this browser.
5. A recipe with no photo shows a terminal tile in place of a photo: `$ sudo cook <id>`, `✓ <n> steps, <n> ingredients`, a cursor. It is never a grey box and never a stock image.
6. Keys, shown in a bar along the bottom: `⌘F` or `/` search, `j` `k` or arrows move, `↵` open, `esc` back, `1 2 3` view, `?` all keys.

### Search

1. `⌘F` (Ctrl+F off a Mac), `/`, or the search button opens a search panel over the page: a `>` prompt, suggestions on the left, live matches on the right. A second `⌘F` while the panel is open closes it and lets the browser's own find open.
2. The prompt takes the API's `filter` syntax and field names (`src/api/lucene.ts`, the `recipes` field list in `src/api/routes/recipes.ts`), plus this work's new fields.
3. Suggestions follow the word under the cursor:
   - an empty prompt: up to five ready searches, each with its count, such as `total_minutes:[* TO 45]` · 8;
   - part of a word: the fields that start with it, each with a one-line meaning (`technique_ids:` sear, sous-vide…);
   - `field:` and part of a value: the values that exist, each with how many recipes it matches together with the rest of the query;
   - after a complete term: `AND`, `OR`, `NOT`;
   - two or more letters of a title: the recipe itself, which `↵` opens.
4. `tab` takes the highlighted suggestion (the first, when none is highlighted). `↑` `↓` move. `↵` applies the query. `esc` closes.
5. The matches update on each key. A query that does not parse shows the parser's own message under the prompt, as the API sends it (today: "missing `]`", "You can't filter recipes on `tech`. Fields: …"). The last good matches stay.
6. The applied query shows above the list (`> level:easy AND ingredients.tags:pork`) with **clear**. With a query, the list holds exactly the API's answer for that `filter`, in the API's order; nothing is featured.

### The recipe page

1. A large cover, then the strip of all the recipe's photos in `photos` order, each labelled `cover` or `step <n>`; selecting one shows it large (`h` `l` too). (New: today the page shows the cover and step photos, with no strip.)
2. New: servings `−` `+`, with every gram scaled. The page's first script; it uses the layout's nonce.
3. New: each step shows its checkpoint question. Its photos stay inside the step, after the text and the question, as today.
4. "From the cooks" stays as it is (spec 2026-12-14).

### On a phone

The same page under 700 px wide: the split view shows the list only, and a tap opens the recipe; the gallery is one column with the featured row as a swipe strip (no autoplay); the table keeps photo, name and time. A search button replaces the `⌘F` hint, and a bottom bar holds search and view. Targets are at least 44 px.

### A cook's photos, through MCP

1. `save_cook_as_recipe` carries the cook's photos onto the new recipe (ruling 2026-12-17):
   - each observation's photos onto the step the observation names, in the order recorded;
   - the cook's own photos (`cooks.attachment_ids`) onto the recipe;
   - the cover is the cook's first own photo; with none, the first step photo.
   It copies references to the same stored files, which upload already stripped of metadata. Saving the same cook again answers the same recipe and copies nothing new. Variations saved before this change keep what they have.
2. The author of a cook-written recipe (`written_by_cook` true) sets, reorders and removes its photo list with `update_recipe` `attachment_ids`, also after it is live. The change is live at once in the API, and on the recipe page within its 5-minute cache. The first id is the cover. This needs a new database function in a migration, as `publish_own_recipe` is, because row-level security lets a caller change only a draft row.
3. A step's photos on the author's live recipe change as any step does today: `update_recipe` with the step's `attachment_ids`, which goes live at once through `publish_own_recipe`. A photo removed from the recipe list but still held by a step stays on that step; to remove it, change the step too.
4. A library recipe (`written_by_cook` false) keeps today's rule: 409 "A published recipe's photos are the owner's to change." Another account keeps today's 404 "No recipe of yours has that id."

### What an assistant reads

1. `list_recipes` items gain `cover`: `{ url, alt }`, or `null` when the recipe has no photo or photos are switched off. The url is the attachment's public download address. Items also gain `by`: the author's handle, or `null` for a library recipe.
2. `get_recipe` gains `photos`: each photo of the recipe once, in `recipes.attachment_ids` order, each `{ url, alt, step }`. `step` is the number of the first step that holds the photo, or `null`.
3. `alt` is made, not stored: the recipe title, and "<title>, step <n>" for a step photo. No attachment has an alt field, and this work adds none.
4. The filter gains `photos` (how many distinct photos the recipe holds, an integer, sortable) and `cooked` (how many done, not hidden cooks the recipe has, an integer, sortable).
5. With a filter, the page and the assistant send the same filter string and get the same recipes in the same order.

Ways it goes wrong, and what the person sees:
- A query names an unknown field: the API's message, which lists the fields.
- A query matches nothing: the list says "No recipe matches." and the preview says to change the search with `⌘F`.
- `update_recipe` `attachment_ids` names a photo that is not the cook's, or not confirmed: today's 422.
- More photos than a recipe holds: today's 422, "This recipe holds 50 photos" (migration 0037).

## Non-goals

- No autoplay slider or carousel that moves by itself.
- No photo upload from the web page: photos arrive through MCP and the REST API (spec 2026-12-14 ruling stands).
- No star ratings, likes or vote counts on cards. A "best liked" feature waits until votes accumulate.
- No server-side image resizing or new image service.
- No alt text field on attachments.
- No change to who may change a library recipe's photos.
- No `report_recipe`, and no other new moderation tool (see Calls to check).
- No full-text search beyond the Lucene fields and the title.

## Anti-goals (failure even if it works)

- With a filter, the page and the API disagree on what it matches: a cook sees 8 recipes, and their assistant finds 6.
- `⌘F` stops working as the browser's find for good: a person who presses it twice gets no find.
- A photo on a cook's recipe carries the GPS position of their kitchen.
- A cook changes the photos of another cook's recipe, or of a library recipe.
- A suggestion count is a guess: it says 8 and the search returns 5.
- The page freezes or stutters as someone types, at today's 16 recipes or at 500.
- A recipe without a photo looks broken.

## Surfaces

- **uploads** — a photo carries metadata, or reaches a recipe the uploader does not own. Anti-goals: GPS position; photos of another cook's recipe.
- **an agent's tools** — `update_recipe`, `save_cook_as_recipe`, `list_recipes` and `get_recipe` change shape. Harm: a new field breaks a strict client; a cook's handle or title reaches an assistant as an instruction. `by`, like every handle, is `untrusted_text` (`src/mcp/untrusted.ts`).
- **personal data** — a cook's handle shows in lists (`by <handle>`), as it does on the recipe page today. No new personal data.

Checked and not touched: authentication, money, webhooks, secrets, CI.

## Rulings

- 2026-12-17 — A saved variation takes the cook's photos automatically: step-note photos onto their steps, the cook's own photos onto the recipe, cover first. The cook changes them later with `update_recipe`. — because the cook already chose those photos while cooking, and a second question would lose most of them. — the owner.
- 2026-12-17 — Apply the design canon (`docs/design/`, "a terminal that cooks") with the product principles: the dish is the hero, say no to clutter (no slider), one way to do each thing. — because the owner asked for it. — the owner.
- 2026-12-17 — The ways shown: A, a photo gallery; B, an htop-style table; C, a photo row over the table; then, after looking at how TUIs browse (fzf, Telescope, ranger and yazi: a list with a preview; btop and lazygit: boxed panels with the title in the border; htop and k9s: `/` to filter and a key bar), D, the split list and preview. Pick: D by default, with A and B as the other two views. — because the list-and-preview pattern keeps the photo large and the keys fast, and gallery is the better first look for a visitor who does not search. — the owner, after the prototype ("nice one love it").
- 2026-12-17 — Search opens with `⌘F` and `/`, with suggestions as the person types, in the API's Lucene syntax. — because the owner asked for it and the filter already exists. — the owner.
- 2026-12-17 — Extend the MCP tools so an assistant reads the same photos as the page. — the owner.

- 2026-12-17 — The recommendations listed under Cold read, for the findings left after the second read, are the answers. — because the owner approved them with the spec. — the owner.
- 2026-12-17: spec approved. Decided by: the owner.

## Left to the builder

- How the page gets suggestion values, the counts and the `of N` total: a compact index the page loads, or an API endpoint. Either way the numbers come from the same parser and data as the API (anti-goal: disagreement).
- The ready searches on an empty prompt, as long as each returns at least one recipe.
- How the page reuses `src/api/lucene.ts` in the browser.
- The header's markup and the link's label form in each header (the docs header numbers its links: `[1] api docs`).

## Calls to check

- Should `get_recipe` also return the cover as an MCP image part, so a client draws it? Recommendation: no; send a `resource_link` to the url and keep the bytes out — because base64 of a photo costs Worker CPU on the free plan, and clients that draw images also follow links. Cost if wrong: some clients show a link where a picture could be; adding the image part later changes no field.
- Full-size photos in a grid of many recipes: is a thumbnail needed now? Recommendation: not now; lazy-load, and show the first 60 recipes with "more" — because 3 of 16 recipes have photos today. Cost if wrong: a slow grid when photos pass about 50; the fix is a thumbnail at upload confirm.
- A cook's photo is live at once on a public page. Is the owner's `take_down_recipe` enough moderation for now? Recommendation: yes — because the volume is small; a `report_recipe` tool is its own issue. Cost if wrong: an abusive photo stays up until the owner sees it.

## Done when

- [ ] Every worker page and every docs page has a **recipes** link in the header, and it opens `sudo.food/recipes`.
- [ ] `/recipes` opens in the split view with the featured recipes first and not repeated; `1`, `2`, `3` and the control switch views; a reload keeps the view.
- [ ] On a desktop, `⌘F` opens search; typing `tec` suggests `technique_ids:`; `tab`, then `sous` suggests `sous-vide` with its count; `↵` applies; the list shows exactly what `GET api.sudo.food/recipes?filter=technique_ids:sous-vide` returns, in the same order.
- [ ] By hand (no automation sees the browser's find): a second `⌘F` with the panel open opens the browser's own find.
- [ ] `total_minutes:[* TO 45` shows the parser's "missing `]`" under the prompt and keeps the last matches.
- [ ] Each suggestion count equals the number of recipes the applied query then shows.
- [ ] A test recipe with a cover and two step photos shows a strip of three labelled `cover`, `step <n>`, `step <n>`, and each step photo inside its step. After the deploy, the live porchetta page shows its 5 photos the same way.
- [ ] At 390 px wide the page has no sideways scroll, the split view is a list, and a tap opens a recipe.
- [ ] A cook finishes a cook with an observation photo on step 1 and a photo of their own, saves it as their version, and its page shows both: the step photo on step 1, their own photo as the cover. A download of either from the new recipe has no GPS data.
- [ ] That cook calls `update_recipe` with the photo ids reordered; `get_recipe` shows the new cover at once. Another account gets 404 for the same call; the cook gets 409 for a library recipe.
- [ ] `list_recipes` items carry `cover` and `by`; `get_recipe` carries `photos` with `step`; `filter=photos:[1 TO *]` returns exactly the recipes with photos; `sort=-cooked` and `sort=-photos` work.

## Cold read
Cold read: 2026-12-17, 1 fresh reader(s). Blocker 0, major 14, nit 9. Fixed 23, contested 0, for the person 0, declined 0. Second read: 16 left.

Left after the second read, each with a recommendation for the owner:

- Major: a 409 reaches only the author of an owner-published recipe; every other caller gets 404. Recommendation: test 409 with that author.
- Major: what `photos` holds. Recommendation: the recipe's list, then any step photo not in it, without duplicates; `photos:` counts the same set.
- Major: a save with more than 50 photos. Recommendation: keep the first 50 (the cook's own, then steps in order) and say so in the answer.
- Major: `alt` holds a cook's title. Recommendation: `alt` of a cook-written recipe is `untrusted_text`.
- Major: the Done-when search uses `sous-vide`. Recommendation: use a technique that live recipes hold.
- Major: Calls to check are open. Recommendation: take all three recommendations; "more" loads the next page, and counts stay totals.
- Major: paging. Recommendation: the page reads every page of the list, up to 500 recipes.
- Nit: `cooked` counts every done, not hidden cook of the recipe at any version, the author's too; not its variations'.
- Nit: `step` is 1-based, as observations are.
- Nit: the recipe page keeps its label-based alt; the API's alt is "<title>, step <n>".
- Nit: value suggestions only for enum and array fields; number fields get range presets; date and uuid fields get none.
- Nit: the CSP allows only same-origin calls. Recommendation: left to the builder (a same-origin route or a wider `connect-src`).
- Nit: `/recipes/` redirects to `/recipes`.
- Nit: `/recipes` is cached 60 s, as the sitemap is.
- Nit: a photo in both the cook's list and an observation is copied once.
- Nit: the Cold read section was empty (this record closes it).
