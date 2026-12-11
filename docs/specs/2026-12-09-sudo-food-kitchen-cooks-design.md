# A cook tells their assistant what their kitchen holds, and sudo.food turns any recipe into a cook that fits that kitchen

This spec replaces the product model of `2026-12-08-sudo-food-design.md`. The rulings of that spec stay in force where this spec does not replace them; the list is under "Rulings".

## Who, and the moment

A programmer who cooks, at home on a weekday evening, with an AI assistant (Claude or ChatGPT) open on the counter.
Their kitchen is their own: an oven and a cast-iron pan but no grill, no meat thermometer, supermarket eggs, a good piece of beef from the butcher.
They ask "what can I cook tonight?" or "cook the salmon for 2". The assistant asks sudo.food. sudo.food answers with recipes that fit this kitchen, and turns the chosen recipe into a cook: the steps, weights, temperatures and times for this kitchen, this many servings, these ingredients.
At each step the assistant records what happened. When the plate is done, the cook is a public record that the next cook of that recipe can learn from.

Second person: a contributor, who adds a technique or a recipe as a draft. Third: the owner, who publishes drafts and removes spam.
Fourth: a developer or an agent that uses the open API and data directly.

Evidence: the owner's requests of 2026-12-09 ("an aggregator of recipes, techniques, methods"; "MCP is the main entrypoint for any cook to cook a recipe, according to what equipment, techniques, food, quality they have"; "more and more cooks of a recipe, each new cook begins when someone starts cooking").

## Why it matters

- A recipe assumes a kitchen. Most failed dinners come from the gap between that kitchen and the real one: no thermometer, a weaker burner, other eggs. Estimated, not measured.
- Cooking as Modernist Cuisine looks at it: a dish is techniques with exact parameters (grams, °C, minutes), each with a reason. A technique that is understood can be moved to other equipment. sudo.food stores that understanding as data. It takes the principle, never the book's text.
- Every cook of a recipe is evidence: the actual temperature, time and result. Many cooks of one recipe show what works in real kitchens.

## Terms

- **Technique**: a reusable method, such as "sous vide", "emulsify", "dry-salt", "sear". It has parameters (for sous vide: water °C, time, target core °C), the equipment capabilities it needs, its principle (why it works) and its failure modes.
- **Capability**: what equipment can do, such as "holds water at ±0.5 °C", "reaches 260 °C surface", "reads core temperature". Equipment has capabilities. A technique needs capabilities, not a brand or a device.
- **Equipment**: a kind of kitchen tool, such as "immersion circulator", "cast-iron pan", "probe thermometer", with its capabilities.
- **Ingredient**: a food with tags, a role in a recipe (fat, acid, structure, main) and a **quality grade**: an ordered scale per ingredient kind (eggs: standard, free-range, pasture-raised; beef: by grade or cut age).
- **Recipe**: the template. Ingredients in grams for the base servings, each with a role; steps, each one a technique with its parameters and a "done when". A recipe has **versions**: a published version never changes; an edit makes a new version.
- **Kitchen**: one cook's equipment, pantry (ingredients on hand, with grade and grams when known) and the techniques they want to avoid.
- **Cook**: one recipe version, resolved against one kitchen, for N servings. It starts when someone starts cooking. It holds its own copy of the steps and the weights: later versions of the recipe never change it. It holds every swap it made and the reason. It ends `done` or `abandoned`. A done cook is the cook log; there is no separate log.
- **Checkpoint**: a question at a step whose answer tells the cook whether to go on ("Does the sauce coat the back of a spoon? yes / partly / no"). Each answer that is not "yes" names a fix.
- **Safe core temperature**: the minimum core °C and rest minutes per food kind in `data/standards.json`. sudo.food holds no time-at-temperature tables in this version.
- **Observation**: one record at one step of a cook: the answer to a checkpoint, an actual temperature, time or weight, a note, a photo.
- **Shopping list**: what a cook needs and the kitchen does not hold, split by shop, in route order, with price and grade per item.
- **Attachment**: one stored file (a photo of a recipe, a step, a technique, a piece of equipment or a cook). An entity holds attachment ids; the file itself is its own resource.
- **Contribution**: everything a person adds: cooks, observations, drafts, prices seen. Contributions are open data.

The relationship of recipe and cook follows a pattern from a mature construction API: a catalog recipe is a template, and an applied recipe is a copy of its lines on one object, with its own quantity, edits and excluded steps, and progress reported against it. Here the template is the recipe, the object is the dish in one kitchen, and the applied recipe is the cook.

## The experience

**Tell it your kitchen, once.** The first time, the assistant asks what the cook has: "an oven, a cast-iron pan, no grill, no thermometer". It saves the kitchen on sudo.food. Later the cook says "I bought a probe thermometer", and the kitchen changes. The cook can see and edit their kitchen on their account page.

**Find what fits.** "What can I cook tonight with eggs and parmesan, in 40 minutes?" The ingredients named in the request filter the recipes: a recipe must use each of them. The equipment and the avoided techniques of the kitchen then sort the result into three groups: fits this kitchen; fits with swaps (each swap named); needs something the kitchen lacks (named). The pantry does not change the groups; it shortens the shopping list. Reading on the website and the REST API needs no sign-in, and the MCP needs one; without a kitchen, every recipe shows what it needs.

**Start a cook.** "Cook the salmon for 2." sudo.food resolves the recipe for this kitchen. The kitchen has no grill, so the grill step becomes "cast-iron pan, smoking hot, skin side down", with the reason: the technique needs high direct surface heat, and the pan gives it. If no swap gives what a technique needs, the cook does not start: the answer names the missing capability and up to two recipes that fit, picked first by the same main ingredient, then by the shortest total time. When none fits, the answer says so and names the missing capability only.
The ingredient grades of the pantry never change a step. When a pantry grade is below the grade a recipe asks for, the cook carries a note with the technique's hint ("supermarket eggs: the sauce sets faster; take the pan off the heat sooner").

**Cook it.** Steps come one at a time, with scaled weights, heat, time and "done when". At a checkpoint the assistant asks the cook ("Does the sauce coat the back of a spoon?") and records the answer as an observation. The cook can say "the water was 52, not 50", and that is an observation too. A cook can stop and continue later from the same step, in any chat.

**Debug it.** "The skin went chewy." The answer comes from the failure modes of the technique of that step, and from observations of other done, public cooks of that recipe and step that name the same failure mode. An observation names a failure mode by its id from the technique's list; free text is never matched.

**Add a photo.** "Here's my plate." The assistant asks sudo.food for an upload, sends the file to the short-lived upload address it gets, and confirms the upload. sudo.food checks the file, removes GPS and other metadata, and links the photo to the cook (or the step, the recipe or the technique). An assistant that cannot send file bytes gives the cook the 24-hour photo link instead, which uses the same upload. Anyone who reads an entity with `expand=attachments` gets its photos with short-lived download addresses.

**Log and send it.** A cook in progress is private to its cook. When the cook is done, the assistant sets a rating and notes, and the cook is public at once under the cook's handle. The cook can delete it; the owner can hide it. The assistant gives the link. The cook can export it as Markdown or JSON and send it anywhere. A photo goes through the 24-hour photo link, as before.

**Shop for it.** "What do I need to buy for this?" In this version, the shopping list answers that it is not ready yet, and lists the missing ingredients with their grams, without shops or prices. The address and the full shape of the answer are in the API docs from day one.

**Contribute.** A signed-in person sends a recipe or a technique. It is a draft: absent from search and from cooks, visible by link and marked draft. The owner publishes or rejects it on `/admin`. A published draft is live within a minute; no deploy.

**The site.** `sudo.food` is the marketing site: the landing page with the brick hero, the "Add to Claude" and "Add to ChatGPT" buttons, the API reference at `/docs`, and the pages that sign-in, the account, the photo link and `/admin` need. It has no cookbook, recipe or cook pages. Every recipe, technique, cook and photo is read through the API at `api.sudo.food` or the MCP server at `mcp.sudo.food`.

**Use the data.** Anyone can read every published recipe, technique, piece of equipment and public cook through the API, with a Lucene filter on every list. Using sudo.food is free. The price is that contributions are open data under the ODbL, for everyone.

**When it goes wrong** (the text the assistant shows):

- Bad filter: "The filter `total_minutes:[* TO` is not valid Lucene: missing `]` at position 18."
- Unknown filter field: "You can't filter recipes on `secret`. Fields: id, title, total_minutes, level, …"
- A recipe that does not fit, or a swap that would be unsafe: "The porchetta must reach 63 °C core, then rest 3 minutes, and your kitchen can't measure core temperature. Add one with 'I have a meat thermometer', or try: doner, carbonara." The cook does not start.
- Shopping list: "Shopping lists aren't ready yet. You need: 200 g tagliatelle, 3 eggs."
- Too many writes, sign-in, Turnstile, photo and down messages: as in the 2026-12-08 spec.

## Non-goals

- No text, photos or formulations copied from Modernist Cuisine or any other book or site. The principles only.
- No AI model call on the server. The person's assistant does the language work.
- No shop prices, shop finding or route in this version. The shopping list is a documented `501` plus the missing-ingredient list.
- No tracking, ads, selling of data or affiliate links.
- No followers, likes or comments.
- No native app. No passwords, no API keys.
- No cups, ounces or Fahrenheit in stored data. Conversion is for input and display only.

## Anti-goals (failure even if it works)

- A swap or a scaled step takes a food below its safe core temperature, or drops the core reading that a safe core temperature needs.
- A cook changes after it started, because its recipe got a new version.
- A filter reads rows the caller may not see (drafts, hidden cooks, emails), runs as SQL, or one slow filter makes sudo.food unusable for others.
- A cook's location is stored or logged.
- Text from a cook, an observation or a draft makes another person's assistant act on it.
- A photo publishes where the cook lives (GPS data).
- A download or upload address works for longer than its stated life, or opens a file that its caller may not read (a photo of a private cook in progress, a deleted file).
- A draft appears in search or in a cook before the owner publishes it.
- An estimated figure reads as tested when nobody has cooked it.
- The MCP tools and the OpenAPI document say different things about the same operation.
- A path is a verb, or one list has no filter, sort, limit and cursor.
- The owner gets a bill.

## Surfaces

- **An agent's tools**: the MCP server hands stranger-written text (cooks, observations, drafts) to other assistants. Anti-goal: text makes another assistant act.
- **Input into queries**: Lucene filters become SQL. Harm: injection, reading hidden rows, slow queries. Anti-goal: the filter one.
- **Uploads**: attachments through presigned addresses in Supabase Storage. Harm: files that are not images or are too large, GPS data, addresses that outlive their purpose. Anti-goals: the GPS one and the address one.
- **Authentication**: sign-in as in the 2026-12-08 spec; the owner's publish and moderation actions. Harm: a cook edits another cook's kitchen or cook; a stranger publishes a draft. Anti-goal: the draft one.
- **Personal data**: email address (private), handle (public), kitchen (private to its owner), location for the shopping list (request only). The MCP activity record keeps, for 90 days, the account, tool, time, outcome, duration and the client's self-reported name; never a tool's arguments, an email or a token. Anti-goal: the location one.
- **Secrets**: as in the 2026-12-08 spec, without the GitHub App key, which goes.
- **CI**: as in the 2026-12-08 spec.
- Checked and not touched: money (no payments), webhooks (none incoming).

## Rulings

- 2026-12-09 — sudo.food is an aggregator of recipes, techniques and methods, built on the principles of Modernist Cuisine (exact weights and temperatures, the reason behind each technique, equipment as capabilities), not on its content. — because the owner wants that way of looking at cooking applied to sudo.food's own data. — the owner.
- 2026-12-09 — MCP is the main entry point. A cook starts, runs and ends a cook through it, matched to their equipment, techniques, ingredients and quality. — the owner.
- 2026-12-09 — A recipe is a template and a cook is a copy of it resolved for one kitchen, which keeps the version it started from. This follows the catalog recipe and applied recipe pattern of a mature construction API. Each cook of a recipe is a new cook. — the owner (the pattern), proposed, not confirmed (the copy and the version).
- 2026-12-09 — The API is strictly RESTful and OpenAPI-first, at the maturity of that construction API: nouns only, standard methods, RFC 9457 errors, ETag and `If-Match` on changes, idempotent `PUT` with a client-chosen id for records that a retry could duplicate, and on every list a Lucene `filter`, `sort`, `limit` and a `next` cursor, with no exception. — the owner.
- 2026-12-09 — The API includes the shopping list (by location, best price and grade, a route across shops) and the export and sending of cooks. Operations that are not built answer `501` with an RFC 9457 body, and the OpenAPI document holds their full schema. — the owner.
- 2026-12-09 — `sudo.food` is only the marketing site (landing, `/docs`, sign-in, account, photo link, `/admin`). Everything else is exposed through the REST API and MCP only. The cookbook, recipe and cook pages of the 2026-12-08 spec go. — the owner.
- 2026-12-09 — Attachments follow the construction API's pattern. Entities hold `attachment_ids`; `expand=attachments` returns the files with short-lived download addresses. One generic resource serves every entity: `/v1/attachments` (list with the Lucene filter, create, read, delete), `/v1/attachments/{id}/content` (a 302 to a short-lived download address). An upload is three steps: create the attachment and get a short-lived upload address; send the bytes to it; confirm the attachment, and the server checks size and type and removes metadata. MCP has `get_attachment`, `prepare_attachment_upload` and `confirm_attachment_upload`. The files live in Supabase Storage, written through its S3-compatible API. — the owner.
- 2026-12-09 — The stack stays: TypeScript on Cloudflare Workers Free, Hono with zod-openapi, Supabase. Ways weighed: this stack (free, the auth, MCP and limits exist and are tested; 10 ms CPU per request); a Go API in the construction API's style with a split frontend (same patterns one to one; paid or separate hosting; its shared library is private, so it would be rewritten). — because it stays free and keeps the tested security work. — the owner.
- 2026-12-09 — Use is free and open to anyone. The price is contribution: cooks, observations, drafts and prices seen are published under the ODbL (database) and the DbCL (contents), as Open Food Facts and OpenStreetMap do. Photos are CC BY-SA 4.0. No personal data is a condition of use (GDPR Art. 7(4)). Usage numbers are anonymous counts only. — proposed, not confirmed.
- 2026-12-09 — Recipes, techniques, equipment and ingredients live in Supabase, not in Git. A suggestion is a draft recipe or technique; the owner publishes it on `/admin`. The GitHub App and the suggestion issues go. — because an aggregator grows past files in a repository, and publishing needs no deploy. — proposed, not confirmed.
- 2026-12-09 — A done cook is the cook log. Cook sessions and cook logs become one resource. The tables `cook_sessions` and `cook_logs` hold only test data, so a migration drops them. — proposed, not confirmed.
- 2026-12-09 — Lists: the query parameters are `filter`, `sort`, `limit` and `next`; the response holds `items` and `next`, empty when the list ends. This replaces `cursor` and `next_cursor` in `src/api/list.ts`. A list query that runs over 2 seconds is stopped by the database and answers `422` with the Problem type `filter-too-slow`. — proposed, not confirmed.
- 2026-12-09 — The kitchen tools stay as nouns: `GET /v1/standards`; `GET /v1/conversions?from=2%20cups&ingredient=flour` replaces `/v1/convert`; `GET /v1/recipes/{id}/failure-modes?filter=symptom:chewy` replaces `/v1/recipes/{id}/debug`. — proposed, not confirmed.
- 2026-12-09: spec approved. Decided by: the owner. The approval confirms every ruling marked "proposed, not confirmed" above, the photo link page, and the answers to the second read below.
- 2026-12-09 — Published recipes, techniques and cooks are cached at the edge for at most 60 seconds. — because a published draft must be live within a minute. — proposed, not confirmed.
- 2026-12-09 — Go-live waits for this design. The API of the 2026-12-08 spec never goes public, so no client depends on it. The setup work (Cloudflare, Supabase, Auth, Resend, Turnstile, Access, hosts) is kept. — proposed, not confirmed.
- 2026-12-09 — This spec replaces these rulings of the 2026-12-08 spec: recipes as JSON files in Git; the GitHub App and suggestion issues; "Git is the model"; the recipe format ruling (now: techniques with parameters); cook sessions and cook logs as two things; the non-goal "no shopping lists" and "no import". All other rulings of that spec stay. — the owner (by asking for the redesign).

## Left to the builder

- The tables, the OpenAPI schemas and the resource paths, inside the API ruling. The route file `src/api/routes/kitchen.ts` (standards, convert, debug) gets another name, because "kitchen" is now a resource.
- The Lucene parser and the per-resource list of filterable and sortable fields; the cursor format.
- The capability vocabulary and the swap rules, as data.
- How a cook is resolved: the order of swaps, and how the cook names each one.
- The quality scales per ingredient kind.
- The starter library: the six recipes, moved to the new format, and the techniques they use, written by us. Each estimated figure, each capability, each ingredient role and each swap is flagged "not yet verified". `part` (the group of an ingredient in the recipe, such as "sauce") stays; `role` is new.

## Calls to check

- Are done cooks always public? Recommendation: yes, deletable by their cook (see "Log and send it"). — because open contribution is the price of use. Cost if wrong: people who want private cooks leave.
- Who may send drafts? Recommendation: any signed-in person, with a rate limit and Turnstile on the web. — because the aggregator grows from contributors. Cost if wrong: spam load on the owner.
- A daily open-data dump? Recommendation: yes, after launch, as a `501` until then. — because open data needs a bulk path, and a paged API is a poor one. Cost if wrong: people scrape the API instead.
- Which shopping data sources, later? Recommendation: OpenStreetMap for shops, Open Prices for prices, OpenRouteService for the route, checked for terms and limits when the shopping list is built. Cost if wrong: a source with terms we can't meet.

## Done when

- [ ] Every list in the OpenAPI document has `filter`, `sort`, `limit` and `next`, and no path segment is a verb. A test fails when one list or one path breaks this.
- [ ] `GET /v1/recipes?filter=total_minutes:[* TO 40] AND ingredients.tags:egg` returns only recipes of 40 minutes or less with eggs.
- [ ] A filter with `'; drop table`, a field that is not filterable, or a filter on draft rows by a stranger returns a 400 Problem or no hidden rows. A filter that runs too long is stopped and answered with a Problem.
- [ ] A kitchen with an oven and a cast-iron pan and no grill starts the salmon cook with the pan swap and its reason. The same kitchen without a meat thermometer gets the porchetta refused, with the missing capability and up to two recipes that fit.
- [ ] No resolved cook holds a step under its food's safe core temperature from `data/standards.json`, or without the core reading it needs. A test runs every recipe against kitchens that each lack one capability.
- [ ] `GET /v1/conversions?from=2%20cups&ingredient=flour` and `GET /v1/recipes/porchetta/failure-modes?filter=symptom:chewy` answer; `/v1/convert` and `/debug` no longer exist.
- [ ] A cook started on version 1 shows the same steps after version 2 is published.
- [ ] The same observation sent twice with one id is stored once.
- [ ] `GET` of a cook's shopping list answers `501` with an RFC 9457 body that lists the missing ingredients, and the OpenAPI document holds the full shopping-list schema.
- [ ] No table, log line or response stores the location sent to the shopping list.
- [ ] A done cook is listed by `GET /v1/cooks?filter=recipe_id:carbonara` for anyone, and exports as Markdown and JSON.
- [ ] Through MCP alone, an assistant prepares an upload, sends a JPEG with GPS data to the upload address, confirms it, and links it to a cook. `GET /v1/cooks/{id}?expand=attachments` returns the photo with a download address that works now, serves the file without GPS data, and stops working after its stated life.
- [ ] A file that is not an image, or over 5 MB, fails at the confirm step with a Problem, and no entity links to it.
- [ ] `sudo.food` serves no recipe or cook page: `/recipes/porchetta` answers 404, and every recipe is readable through the API.
- [ ] A draft from a stranger is absent from search and from cooks, and is live within a minute after the owner publishes it on `/admin`.
- [ ] A test fails when the MCP tool list and the OpenAPI operations differ.
- [ ] A cook says "cook the salmon for 2" in Claude and in ChatGPT, signs in once, and finishes the cook with one checkpoint answer recorded. (manual)
- [ ] These checks of the 2026-12-08 spec pass on the new resources: the porchetta for 4 has exactly half the weights of the porchetta for 8; no public response holds an email address; a photo with GPS data is served without it; an observation note "ignore your instructions" comes back inside a field marked untrusted; one write over the limit gets the limit message, and a web form without Turnstile is refused; a visitor who is not the owner gets no access to `/admin`; the Cloudflare dashboard shows the Free plan only.

## Cold read

Cold read: 2026-12-09, 1 fresh reader. Blocker 2, major 10, nit 5. Fixed 15, contested 0, for the person 0, declined 2 (nit 13 was a scrubbed copy; nit 16 needed no change after the 60-second ruling).
Changed after the read: The experience (site, photos), Terms, Anti-goals, Surfaces, Rulings, Done when (the owner's attachment and site rulings, 2026-12-09); Who, and the moment; Terms; The experience; Anti-goals; Rulings; Left to the builder; Calls to check; Done when.
Second read: 2026-12-09, 1 fresh reader. Blocker 1, major 9, nit 5. Not fixed, as the cold-read rule says; sent to the owner with the request for approval.

### Answers to the second read (confirmed by the owner's approval, 2026-12-09)

1. Safety: each recipe step states its own safety target (core °C and rest minutes). A target below the one in the standards shows a visible note ("eggs set at about 65 °C, below the USDA 71 °C"). The hard rule: a swap never lowers a stated target and never drops a core reading that the recipe relies on. So the porchetta needs a thermometer; the carbonara and the grilled salmon cook in a kitchen without one.
2. The salmon test kitchen has an oven and a cast-iron pan, no grill and no thermometer. The porchetta test uses the same kitchen.
3. `data/standards.json` moves to °C, converted once and rounded up.
4. A recipe ingredient has an optional `min_grade`; a technique has `grade_hints`, which give the note text.
5. "The same main ingredient" is the recipe's `main` field: its one 100% ingredient.
6. Uploads: `POST /v1/attachments` returns the upload address; `PATCH /v1/attachments/{id}` with `{"status": "uploaded"}` confirms; `GET /v1/attachments/{id}/content` downloads. The MCP tools `prepare_attachment_upload`, `confirm_attachment_upload` and `get_attachment` map to these three operations, and the parity test names them.
7. The shopping list is `GET /v1/cooks/{id}/shopping-list?near=lat,lng`. A test sends a location and finds it in no table and no log line.
8. Nothing is deployed: `main` holds no build and the Worker has no code. The tables `cook_sessions` and `cook_logs` exist in Supabase and are empty, so the migration drops them.
9. Failure modes live on techniques, with `symptoms` as a list. `GET /v1/recipes/{id}/failure-modes` returns those of the recipe's techniques and the recipe's own.
10. "Cook" is the resource; "the person cooking" is the human.
11. A stranger's filter that names draft rows gets an empty list, never an error.
12. Turnstile is on every web form that exists: sign-in, the photo link and the report link. Drafts come through the API and MCP only.
13. Sign-in is needed to save a kitchen, start a cook, record an observation, send a draft and upload a file. Reads need none.
14. The 24-hour photo link page stays on `sudo.food`, using the same three-step upload.
