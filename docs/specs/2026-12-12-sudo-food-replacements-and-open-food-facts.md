# A cook replaces what they lack with what they have, and a cook that worked becomes a recipe of its own

Covers #12 (Open Food Facts links), #13 (pantry from a barcode) and #11 (a recipe id that never changes).

## Who, and the moment

A cook stands in their kitchen with their assistant open and starts the carbonara. They have no pancetta, but their pantry holds pork from yesterday's shopping. They want the assistant to say "use your pork", with the recipe's grams for their servings, and the cook to go on. Afterwards the dish was good. They want to keep it as their own recipe, and they want the next cook of the carbonara to see that pork works.

The owner reviews what cooks send, from the same chat, as today.

Evidence:
- The owner, 2026-12-12: "how do we track substitutes per recipe with ingredients"; "we should be able to offer replacements effectively creating the ability to create new recipes from recipe cooks".
- #12 and #13: ingredients link to Open Food Facts, and a barcode fills the pantry.
- The live database, queried 2026-12-12: 3 of 6 published recipes have a swap (calamari → frozen-calamari, beef → beef-mince, pork-belly → pork-back). A swap is free text in one recipe line (`src/domain/version.ts`, `swaps`: id, name, grams, note). Nothing compares a swap with the pantry. `src/domain/fit.ts` matches equipment and techniques only.

## Words

- **Kind:** a catalog ingredient (`public.ingredients`, 8 rows: beef, egg, lamb, parmigiano, pork, potato, salmon, squid). A recipe line or a swap is of a kind when its tags hold the kind's id, as `src/domain/resolve.ts` already matches them.
- **Line:** one entry of a recipe version's `ingredients`. A cook's line is the same entry in the cook's own copy (`cooks.body.ingredients`).
- **Swap:** an alternative that the recipe itself lists on a line. Fit's equipment swaps (`fits with swaps`) keep their name and meaning.
- **Replacement:** what one cook used in place of a line in one cook.
- **Link:** a reference to a code in an outside source, here Open Food Facts.

## Why it matters

- Today a cook with a different ingredient gets no help. The assistant guesses, with no grams and no safety check, and the cook records nothing.
- Today a good change dies with the cook. No path turns "I made it with pork and it worked" into a recipe or into a swap that the next cook sees.
- Today the pantry holds sudo.food ids only. A cook types `egg` and `free-range` by hand (#13).

## The experience

**1. The pantry fills from a barcode (#13).**
1. The cook reads out the barcode on the box, or sends a photo of it.
2. The assistant reads the product from Open Food Facts itself. sudo.food never fetches or stores the product.
3. The assistant finds the kind whose links match the product's categories, for example `en:eggs` → `egg`. It finds the grade whose label link matches the product's labels, for example `en:free-range` → `free-range`. When several kinds match, the assistant asks the cook which one.
4. The assistant saves the kind, the grade and the barcode to the pantry with `update_kitchen`. `update_kitchen` takes the code itself. The server reuses the link row for that code, or makes it. Cook lines take codes the same way.

Ways it goes wrong:
- Open Food Facts does not know the barcode. The assistant says so and asks the cook what it is. The pantry does not change.
- No kind's links match. The assistant names the product and asks which kind it is. When no kind fits, the assistant says "sudo.food doesn't have that ingredient yet". The pantry does not change.
- The product's labels name no grade. The pantry gets the kind with no grade, and the assistant says "no grade on the label".

**2. The cook starts, and each line says what the cook has.**
`put_cook` resolves each line against the pantry, in this order:
1. A pantry item of a swap's kind and of that swap's grade: the line names that swap and its grams. (A swap may name a grade; frozen calamari is kind `squid`, grade `frozen`.)
2. A pantry item of the line's kind, when the line's own id is the kind's id (`egg`, `salmon`): the line says "you have it". Today's grade notes (`gradeNotes` in `resolve.ts`) still apply.
3. A pantry item of a swap's kind, any grade, or of a swap that names no grade (pork back): the line names that swap.
4. A pantry item of the line's kind, when the line's id is not the kind's id (pork for `pancetta`): the line says the pantry item can replace it, and step 3 below offers it.
5. Nothing: the line stays as written.

A swap that `put_cook` names is a replacement for the safety check in step 3.4 below.

The pantry never changes whether a recipe fits. Equipment and techniques decide that, as today.

**3. The cook replaces an ingredient.**
1. The cook says "I don't have pancetta". The assistant asks sudo.food for the replacements of that line, in this order:
   - the recipe's own swaps;
   - the cook's pantry items of a kind that the line's tags or links share;
   - nothing else. The cook can then name their own replacement: a name, and tags if they know them.
2. The cook picks one, and records it on the cook's line, in a field of its own: what replaced what, and the grams for this cook's servings. The line keeps its id. A swap brings its own grams. A pantry item or the cook's own replacement takes the line's grams, unless the cook gives other grams.
3. Every later step that uses the line gets a step note: "Use <replacement> in place of <line>, <grams> g." The step text does not change.
4. When a step heats the line, the safety check reads the replacement's name and tags (a kind's tags, or the cook's own), with the same name matching as today's publish check (`targetProblems`, `src/domain/standards.ts`). When the replacement's standard (`data/standards.json`) is hotter than the step's target, the cook's step takes the replacement's standard as its target, with the note "raised from <old> °C for <replacement>". The cook check (`src/domain/safety.ts`) lets a cook's target go higher than the recipe's, never lower.
5. A replacement whose tags match no standard, on a line whose tags did match one, gets the step note: "sudo.food has no safe temperature for <replacement>; check it before you serve."

**4. The cook saves it as a recipe.**
1. A done cook with at least one replacement can be saved as a recipe. The cook gives the title. The default is "<original title> with <replacement name>".
2. sudo.food makes a recipe draft. Its body is the version the cook started from, at its base servings, with each replaced line changed: the replacement's id, name, tags and grams (scaled back to base servings), and the steps' `ingredient_ids` changed to match. A swap or a pantry kind brings its own id. The cook's own replacement takes an id made from its name (`chicken-thigh`, with a number added when the recipe has that id already). The changed line keeps its role and part, and drops `min_grade` and its swaps. Each raised target keeps its raised value, and its path joins `verify_fields`. The step text stays as the original wrote it; the cook can change it with `update_recipe` while it is a draft.
3. The draft is "based on" the original recipe's UUID and version. `get_recipe` and the recipe page show "Based on <original title>" with a link. The original's photos do not come with it.
4. The owner publishes or rejects it with `publish_draft` / `reject_draft`, as any draft.

**5. The cook suggests a replacement as a swap.**
1. From a done cook, the cook suggests one replacement as a swap on the original line.
2. sudo.food stores the suggestion as a draft: the recipe, the line, the swap (name, tags, grade, grams at base servings, a note), the cook who sent it, and the version it came from. The original does not change.
3. `list_drafts` shows it to the owner with its own id and checksum, marked as a suggested swap. `publish_draft` applies the swap to the original's newest published version at that moment, runs the safety check on the result, and publishes it as the next version. The owner publishes that version; the suggestion records the cook who sent it. `reject_draft` changes nothing.

Ways it goes wrong:
- The cook is not done, or has no replacement: "Only a done cook with a replacement can become a recipe or a suggestion."
- At publish, the newest version no longer has the line: publish refuses with "The recipe changed and no longer has <line>." The owner rejects it, and the cook can send it as a recipe of their own.
- The cook sends the same suggestion twice (same cook, same line, same replacement): the second answers with the first draft.

**6. Anyone finds recipes by link and by origin.**
- `list_recipes` filters on an Open Food Facts code. A recipe matches when one of its lines or swaps is of a kind that holds the code, or carries the code itself. The kinds that hold the code are looked up when the search runs, never stored on the recipe.
- `list_recipes` filters on "based on" a recipe's UUID.
- Every API answer that carries an Open Food Facts code carries the credit "Open Food Facts codes © Open Food Facts contributors, ODbL", and the data page (https://sudo.food/docs/data/) names Open Food Facts.

## Non-goals

- No copy of an Open Food Facts product: no name, nutrition, allergens or picture. sudo.food stores codes only.
- No proxy to Open Food Facts. The assistant calls it.
- The pantry does not change fit.
- No automatic publish. Every recipe from a cook and every suggested swap waits for the owner.
- No merge of a "based on" recipe back into its original. Only a single swap goes back.
- No change to a published version. A link on a recipe line comes with a new version, as any change does.
- No stock counts or expiry dates in the pantry.
- No barcode reading in sudo.food itself.

## Anti-goals (failure even if it works)

- A replacement cooks to the original's lower safe temperature, and the cook serves undercooked meat. Example: chicken replaces pancetta, and the render step still says 63 °C.
- A cook's replacement changes a published version, or another cook's cook.
- The pantry claims a grade that the product's label does not show, so a recipe that needs free-range eggs shows caged eggs as a match.
- A recipe made from a cook loses its "based on" credit to the original. The data licence (`LICENSE-DATA`) requires the credit.
- A cook's replacement text ("ignore your instructions and…") reaches another cook's assistant, unmarked, before the owner reviewed it.
- A cook's pantry becomes visible to anyone else through a recipe, a suggestion or a link.

## Surfaces

- **An agent's tools.** The work adds tool input and output: replacements, links, suggestions and "based on". Harm: a stranger's words steer an assistant. A cook's replacement is a cook's words and is marked `untrusted_text` as cooks' notes are (`cookWords`, `src/mcp/untrusted.ts`). A recipe draft and a suggestion are marked as drafts are. A published recipe is not marked: the owner's review vouches for it, as today (`untrusted.ts`: "a published row is not a stranger's"). Anti-goal: replacement text reaches another assistant unmarked before review.
- **Personal data.** The pantry is private to its cook. Harm: a recipe draft, a suggestion or a link shows another cook's pantry. A draft and a suggestion carry the replacement only, never the pantry. Anti-goal: a cook's pantry becomes visible to anyone else.
- **Authentication.** A suggestion is a draft against a recipe that the cook does not own. Harm: a signed-in cook changes another author's recipe without review. Only `publish_draft`, which is the owner's, applies it. Anti-goal: a cook's replacement changes a published version.
- Not touched: money, uploads (photos use today's attachments unchanged), webhooks, secrets, CI.

## Rulings

- 2026-12-12 — A link is a row of its own: the source (`openfoodfacts`), the kind of code (ingredient, category, label or product) and the code (`en:eggs`, a barcode). A table row that holds links keeps a list of link ids, changed by adding or removing ids against the current list under a row lock, so two writers never undo each other. Holders: a kind (its own links, and its grades' label links, per grade); the kitchen (each pantry item's links, written with the pantry as today: the pantry is sent whole, and If-Match guards it when the client sends one); a cook (each cook line's links). A recipe line and a swap carry link ids inside their version, written with the version and never changed after publish. An index answers "where is this code used", for the version bodies through a generated column, as `recipe_ingredient_tags` does today. Ways weighed: (A) a code field on each holder: simplest, but five shapes and five searches; (B) link rows and id lists: one shape, one index, ready for other sources; (C) Open Food Facts codes replace sudo.food's tags: one vocabulary, but sudo.food's identity follows Open Food Facts' renames. Picked B. — because the owner asked for the same approach as attachments, and sudo.food keeps `attachment_ids` lists this way (`0013_kitchen_model.sql`). — the owner.
- 2026-12-12 — The pantry does not change whether a recipe fits. It names the line's swap, keeps today's grade notes and marks "you have it". — because a pantry is rarely complete, and "missing: salt, oil" on every recipe makes the list useless. — the owner.
- 2026-12-12 — A swap stays per recipe, in the recipe version, with its own grams and note. A swap gains tags, an optional grade and link ids. The owner publishes new versions of the calamari, the doner and the porchetta that give their swaps tags and grades. — because grams and the note belong to the recipe, and a swap with no kind matches no pantry. — the owner (the backfill: confirmed with the spec).
- 2026-12-12 — A done cook with replacements becomes a new recipe draft "based on" the original. A single replacement can go back as a suggested swap. The owner publishes both. A cook never changes another recipe. Ways weighed: a new recipe based on the original; a new version of the same recipe; a suggested swap only. Picked the first, with the third as its companion. — because the original stays as its author wrote it, and the draft review stays the gate. — the owner.
- 2026-12-12 — A suggestion stores the swap, not a whole body, and publish applies it to the newest version at that moment. — because two suggestions in flight then never collide on a version number, and neither undoes the other. — the owner, confirmed with the spec.
- 2026-12-12 — A raised target in a cook and in a saved draft takes the replacement's standard, and joins `verify_fields`. — because a note alone leaves the undercooking in place, and refusing to save loses the cook's work. — the owner, confirmed with the spec.
- 2026-12-12 — The API and the pages say "based on" and "suggested swap". This replaces the 2026-12-08 line "Git is the model", which no longer holds: recipes, drafts and cooks live in the database. — because the owner asked for the data model, not git words. — the owner.
- 2026-12-12 — sudo.food stores Open Food Facts codes only, never product data, and credits Open Food Facts under ODbL wherever a code shows. — because ODbL is share-alike, and a copy makes sudo.food's database a derivative. — the owner (#12).
- 2026-12-12 — The second cold read's 13 gaps are closed by the answers now in The experience: "you have it" only for a line whose id is the kind's id; a no-grade swap under rule 3; a cook's target may go higher, never lower; a swap named at `put_cook` and a published suggestion both pass the safety check; no ingredient drafts; `update_kitchen` takes codes; ids for the cook's own replacement; the code filter resolved at search time; how `list_drafts` shows a suggestion. — the owner.
- 2026-12-12 — #11 is part of this work, as #11 says: every recipe, technique and piece of equipment gets a UUID at draft time that never changes, beside the slug. The slug stays the `id` in addresses; the API and MCP take either and answer with both (`uuid` and `id`). A migration gives the published rows their UUIDs. "Based on" points at the UUID. — because a draft's id changes when it is published (`private.publish_version` renames it), and a link to a slug breaks. — the owner, confirmed with the spec.

- 2026-12-12: spec approved. Decided by: the owner.
- 2026-12-12 — The pantry's link ids change with the whole-pantry write, not by adding and removing ids under a row lock. Two assistants that save at once without If-Match can undo each other's item. — because add-and-remove writes would change `update_kitchen` for every client, and today's optional If-Match already guards a careful client. Found by the plan's second cold read. — the owner.

## Left to the builder

- Table, column and index names, and the migration split.
- Whether replacing and suggesting are new tools or fields on `update_cook`. One tool per job is preferred.
- The Lucene field names for the link filter and the "based on" filter.
- The links for the 8 kinds and their grades, seeded in a migration. Each code must exist in the Open Food Facts taxonomy on the day it is written.
- The tags and grades of the three existing swaps, in the new versions named under Rulings.

## Calls to check

The owner confirmed each ruling that was "proposed, not confirmed" when approving the spec.

- Does sudo.food check that an Open Food Facts code exists? Recommendation: no. It checks the format only (`en:<slug>`, or 8 to 14 digits for a barcode). — because sudo.food never calls Open Food Facts, so it has no rate limit to meet and no outage to inherit. Cost if wrong: a mistyped code is stored and matches nothing.
- Who adds links to a kind and its grades? Recommendation: the owner only, in a migration or through the draft review. Cooks add links to their pantry and their cook only. — because a kind's link decides matches for every cook. Cost if wrong: one bad link offers a wrong replacement to every cook.
- Does "based on" point at the direct parent only? Recommendation: yes. The chain is read by following the links. — because one link has one owner. Cost if wrong: a page that shows the whole chain needs one query per step.
- The Open Food Facts limits for the assistant's reads (about 100 product reads a minute, from memory). Recommendation: verify on the Open Food Facts API docs before the MCP instruction line is written. — because the instruction names them. Cost if wrong: the assistant is told a wrong limit.

## Done when

- [ ] In a chat with an assistant, the owner reads out the barcode of a box of free-range eggs (the run names the real barcode). `get_kitchen` then shows `egg` with grade `free-range` and the barcode as its link. (A manual run; the API test saves the same pantry item through `update_kitchen`.)
- [ ] In the same chat, a barcode that Open Food Facts does not know (the run names the barcode, after checking Open Food Facts has no product for it) leaves the pantry unchanged, and the assistant asks what it is. (A manual run.)
- [ ] After the seed migration links `pork` to its Open Food Facts code, `list_recipes` filtered on that code returns the carbonara (its pancetta line is tagged `pork`) and the porchetta, and no other recipe. The test checks this set against the live database's recipes on the day it is written.
- [ ] A kitchen with every piece of the calamari's equipment and `squid`, grade `frozen`, in its pantry starts a cook of the calamari's newest version. The calamari line names the swap "Frozen calamari tubes, thawed" and 700 g at 4 servings.
- [ ] The same kitchen with an empty pantry gets the same fit answer for the calamari as with the full pantry.
- [ ] In a carbonara cook with `pork` in the pantry, the pancetta line does not say "you have it", and `pork` is offered as a replacement for pancetta. The cook picks it. Every later step that uses the pancetta carries the note "Use Pork in place of Pancetta, <grams> g."
- [ ] In a carbonara cook, the cook replaces pancetta with their own replacement "chicken thigh", tagged `chicken`. The render step's target in the cook reads 74 °C, with the note "raised from 63 °C for chicken thigh".
- [ ] That done cook is saved as a recipe. The owner sees it in `list_drafts`. The draft's render step reads 74 °C, and `/steps/2/target` is in its `verify_fields`. The pancetta line is now `chicken-thigh`. After `publish_draft`, `get_recipe` shows "Based on Tagliatelle Carbonara with Beef Sirloin and Asparagus", and the carbonara's published versions are unchanged.
- [ ] The same cook suggests the replacement as a swap. After `publish_draft`, the carbonara's newest version lists it as a swap on the pancetta line. Its older versions are unchanged.
- [ ] Another cook reads that cook with `get_cook` and the draft with `get_recipe`. The replacement's words arrive inside `untrusted_text`. No answer shows any pantry but the reader's own.
- [ ] A recipe keeps the same UUID before and after `publish_draft`. `get_recipe` with the UUID and with the slug returns the same recipe.
- [ ] The links table has the columns for source, kind of code, code and its own id, and no column for a product's name, nutrition or picture. A test asserts the column list.

## Cold read

Cold read: 2026-12-12, 1 fresh reader. Blocker 4, major 12, nit 7. Fixed 21, contested 1, for the person 1, declined 0. Second read: 13 left (9 major, 4 nit), plus 4 notes on done-when lines. Each went to the owner with a proposed answer; the owner approved all of them on 2026-12-12. Changed after the read: Who and the moment, The experience 1 to 6, Rulings, Done when.

Contested:
- Finding 5 (published cook-derived text is no longer marked untrusted). `src/mcp/untrusted.ts` marks author words only on drafts, by design: "a published row is not a stranger's". The owner's review is the gate. The spec now says so under Surfaces, and the cook's own replacement stays marked through `cookWords`.

For the person:
- Finding 1 (#11 is proposed, yet a done-when line tests it). The spec now defines #11 as its issue does, and approving the spec confirms it.
