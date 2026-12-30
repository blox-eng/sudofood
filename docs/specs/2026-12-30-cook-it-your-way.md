# A cook who changes a recipe while cooking ends with their own variation, with each step's photo on its step

## Who, and the moment

The owner, in the kitchen, with a phone and an assistant. They want to bake the white sandwich bread with kefir, and they know before they start that they will change some ingredients. They ask the assistant to cook it with them. They take a photo of the dough at some steps.

Evidence: the owner's report of 2026-12-28 about this cook.
- "the agent when it started cooking the bread didn't actually start a cook on a variation, it tried to publish the same recipe". The owner's account has no cook of the bread: the assistant called `save_recipe` and `publish_recipe` and never called `start_cook`.
- "midway through the cook ... it discovered I can't publish a modified cook; I was under the impression ... a new such cook will automatically become a new variation".
- "the claude agent wasn't able to [add photos] himself through mcp; when I used the manual upload link, the choose photo and then select step UX is super shit, I must be able to add attachments from the recipe step itself if it's mine when I am logged in, same through mcp".
- "the recipe slugs, why does mcp need them, just autogen them from names and if names repeat just add some random symbols at the end".

## Why it matters

- The cook that the owner made is lost. No cook, no variation, no step photos (measured: no cook of the bread on the owner's account on 2026-12-28).
- Today a variation needs five tools in the right order: `start_cook`, `swap_ingredient`, `record_step`, `finish_cook`, `save_cook_as_recipe`. An assistant that misses the first one never reaches the last (measured: the incident above).
- A cook can only swap one ingredient for another. A cook that adds an ingredient, drops one, or changes only an amount has no way to say so (from reading `swap_ingredient` and `replace_ingredient` on main, 8922246).
- A phone photo reaches a step only through the upload link page: open the link, choose the photos, then pick a place for each one. The assistant cannot send a phone photo itself (measured: the incident above).
- The assistant has to show the cook an address and ask about it before a recipe goes live. The cook gets a question about something they never asked for.

## The experience

**Cooking with changes.** The cook says "cook the kefir bread with me, I'm using whole milk kefir and less sugar".
- The assistant starts a cook of the recipe, as for any cook. The server instructions and the tool texts say that a cook with changes is still a cook. An assistant never writes a new recipe by hand for a cook.
- While cooking, the cook can, on their cook:
  - swap an ingredient, as today;
  - change only the amount of an ingredient ("40 g sugar, not 60");
  - add an ingredient ("a spoon of honey"), and name the step it goes in. An added ingredient with no step shows in the ingredient list only, and the answer says "Honey is in no step yet. Which step does it go in?";
  - drop an ingredient ("no butter").
- Each step that uses a changed ingredient says what to use, as a swap does today. A step that heats an added ingredient takes the safe core temperature of the hottest food in it, as a swap does today. A dropped ingredient leaves its steps with the words "left out: butter".
- The cook cannot drop the recipe's main ingredient: "That is what this recipe is. Find another recipe with find_recipes."
- After the first change, the answer tells the assistant once: "This cook now differs from the recipe. When it is finished, it becomes the cook's own variation. Ask the cook now if they want that." The assistant asks the cook.

**What counts as a change.** A swap still in place, a swap the kitchen forced, a changed amount, an added ingredient and a dropped ingredient. A swap that the cook cleared again is not a change. A different number of servings, a recorded time, a temperature, a checkpoint answer and a note are not changes.

**Finishing.** The cook says they are done, with a rating.
- Only the call that turns a cook done can make a variation. A cook that is already done, and each cook finished before this change, never becomes one by itself. Every way to turn a cook done (MCP and REST) does the same.
- A done cook with at least one change becomes the cook's variation in the same call, live at once, credited to their handle. It is the variation that `save_cook_as_recipe` makes today: the changes, the recorded times and temperatures, and the photos. The cook's finishing notes stay on the cook. The variation has a note of its own, which the cook can leave out.
- A client that shows forms asks first, in one form with the rest of the finish (the vote too, on someone else's recipe): "This cook changed 3 things: kefir for milk, 40 g sugar, no butter. Save it as your own version of White sandwich bread?" with "Save it as my version" and "Keep it as a cook only", and the title to change. When a step still names an ingredient that the variation no longer has, the form says so by step, as today.
- "Keep it as a cook only", a cancelled form, or a dismissed form: the cook is finished and no variation is made. sudo.food keeps the cook's choice and never asks again for this cook. `save_cook_as_recipe` still saves it later.
- A client with no forms: `finish_cook` takes the cook's answer, for example `as_variation: false`. Without it, the variation goes live, and the answer gives its address and title. The assistant gives the cook the address.
- A client with no forms, and a step still names an ingredient that the variation no longer has: the cook is finished, no variation is made, and the answer names the steps: "Steps 4 and 6 still say butter. Ask the cook, then call save_cook_as_recipe with confirm: true and rewrite them with save_recipe." This keeps the ask-first rule of the 2026-12-20 spec.
- A done cook with no change stays a cook of the recipe, as today.
- An abandoned cook never becomes a variation.
- A second done cook of the same recipe, by the same cook, with the same changes, makes no new variation. The answer gives the address of the first one. The second cook keeps its own photos, times and notes, on the cook.
- Each other reason that no variation is made (no daily drafts left, the recipe taken down, the cook hidden, a failed publish) leaves the cook finished. The answer names the reason and the fix, for example: "Your cook is saved. You have used today's drafts, so it did not become a variation. Save it as your version tomorrow with save_cook_as_recipe."
- `save_cook_as_recipe` stays, for a cook finished before this change and for a cook kept as a cook only.

**Step photos from the recipe page.** The owner opens their own recipe, signed in, on the phone.
- Each step shows "+ photo" under it, on a live recipe whose author is the signed-in cook. Nobody else sees it. A library recipe with no author shows none, as `add_photo` refuses those today.
- A tap opens the phone's camera or photo picker. The photos chosen go on that step, with no second choice.
- The upload has the same protection as today's upload page, with no visible extra step for a signed-in cook.
- The step shows the photo when the upload ends. A failed upload says why and what to do: "That photo is over 5 MB. Choose a smaller one."
- A photo on a step of a live recipe makes a new version of it, as today.

**Step photos through the assistant.**
- During a cook, "add a photo to step 3" means the cook's step 3. When the cook becomes a variation, that photo goes under step 3 of the variation, as today.
- Outside a cook, on the cook's own recipe, it means the recipe's step 3.
- Either way, the assistant asks for an upload link for that step. The link opens a page for that step only: "Add photos to step 3 — Shape the loaf", with one button.
- An upload link with no step keeps today's page, with a place for each photo.
- Each tool that takes a photo says plainly that an assistant cannot read a photo on the cook's phone, so a phone photo goes by the upload link.

**Recipe addresses.** No MCP tool takes or names an address before a recipe goes live: not `publish_recipe`, and not the owner's `decide_draft`. sudo.food makes the address from the title. A title that is taken gets a short random ending of letters and digits, such as `carbonara-k7x2`. The question before a recipe goes live stays, without the address. After it goes live, the answer gives the address.

## Non-goals

- No change of the address of a live recipe.
- No change to the web or REST address field: only the MCP tools stop taking and asking about an address.
- No editing of a recipe's text from the recipe page. Only "+ photo".
- No photos from the recipe page on someone else's recipe, or on a cook.
- No merging of variations that differ only a little.
- No change to how votes, ratings or the recipes list count variations.

## Anti-goals (failure even if it works)

- A cook as written becomes a variation, so the recipes list fills with copies.
- A cook's change goes live as a variation after the cook chose "Keep it as a cook only".
- An assistant still calls `save_recipe` or `publish_recipe` for a cook with changes, because the tool texts let it.
- "+ photo" shows to someone who is not the recipe's author, or an upload from it lands on someone else's recipe.
- The recipe page, which every reader gets from the same edge copy, carries one owner's controls or session to another reader.
- A photo from the recipe page keeps its GPS or other metadata.
- A variation goes live with a core temperature below the safe one.

## Surfaces

- an agent's tools — `finish_cook` now writes a public recipe, and the tool texts steer the assistant. Its anti-goals: a variation from a cook as written, a variation after "Keep it as a cook only", an assistant that writes a recipe by hand for a cook.
- authentication — "+ photo" and its upload act as the signed-in author. Its anti-goals: "+ photo" for someone else, an upload onto someone else's recipe, one owner's controls in the shared edge copy.
- uploads — photos from the recipe page and from the step's upload link. Its anti-goal: a photo that keeps its metadata. Today's limits stay: JPEG, PNG or WebP, under 5 MB each, at most 10 at once.
- personal data — a variation goes live under the cook's handle. Its anti-goal: a variation the cook said no to.

## Rulings

- 2026-12-30 — A done cook with at least one change becomes the cook's variation. A cook with no change stays a cook. Recorded times, temperatures and notes are not changes. — because a variation of each plain cook fills the list with copies and splits the votes, and a plain cook already shows on its recipe. — the owner.
- 2026-12-30 — Step photos, recipe addresses and cooking with changes go in one spec. — because all four came from one cook on one evening. — the owner.
- 2026-12-30 — The variation is made inside `finish_cook`, by the same code as `save_cook_as_recipe`. The ways: (a) `finish_cook` makes it: one tool, no step to miss; (b) the database makes it when a cook turns done: hidden, and photos and forms live in the Worker; (c) two tools stay and `finish_cook`'s answer says "now call save_cook_as_recipe": an assistant can still miss it, which is how this cook was lost. Pick (a). — proposed by the agent, confirmed by the owner with the approval.
- 2026-12-30 — "+ photo" shows from a script after the page loads, for the signed-in author only, and the page HTML stays the same for every reader. — because the recipe page is one shared edge copy for every reader. — proposed by the agent, confirmed by the owner with the approval.
- 2026-12-30 — The question before a recipe goes live stays, without the address. — because going live is public and the owner asked to drop the address, not the question. — proposed by the agent, confirmed by the owner with the approval.
- 2026-12-28 — A taken title gets a short random ending, not "-2". — because the owner asked for "some random symbols at the end". — the owner.
- 2026-12-30 — With no forms, a step that still names a removed ingredient stops the variation, and the cook still finishes. — because the 2026-12-20 spec makes an assistant ask before such a variation goes live. — proposed by the agent, confirmed by the owner with the approval.
- 2026-12-30 — The cook cannot drop the recipe's main ingredient. — because a bread with no flour is another recipe, not a variation. — proposed by the agent, confirmed by the owner with the approval.
- 2026-12-30: spec approved. Decided by: the owner.
- 2026-12-30 — The finishing notes stay on the cook, and the variation gets a separate optional note. — because the 2026-12-16 spec says that a variation never shows the cook's private notes. This replaces the line of the approved text that made the notes public. — the owner, with the approval of the plan.

## Left to the builder

- How a cook stores an added ingredient, a dropped one and a changed amount, and how the variation carries them.
- How the tools take those changes: in `swap_ingredient` or in one new tool. Keep the tool count as low as the 2026-12-21 tool spec asks.
- How "+ photo" uploads: a call with the site's session, or a short-lived link for that step.
- How the step upload link names its step.
- How two cooks with the same changes are found to be the same.
- The exact words of the tool texts, in the house style.

## Calls to check

- Should the variation go live with no question in a client with no forms, when the assistant sends no `as_variation`? Recommendation: yes — because the owner asked for "automatically", and the assistant was told to ask after the first change. Cost if wrong: a cook gets a variation they did not want, and deletes it.

## Done when

- [ ] The owner says "cook the kefir bread with me, with whole milk kefir and 40 g sugar" to an assistant. A cook of the recipe starts, and no recipe draft is written.
- [ ] In that cook, the owner swaps an ingredient, changes the sugar to 40 g, adds honey to step 2 and drops the butter. Each step that uses them says what to use, or "left out: butter".
- [ ] The owner finishes the cook. The answer gives the address of their new variation. The page at that address shows kefir, 40 g sugar, honey and no butter, credited to their handle.
- [ ] The owner cooks the carbonara as written, with a kitchen that forces no swap, and finishes it. No variation appears, and the cook shows on the carbonara page.
- [ ] In a client with forms, the owner picks "Keep it as a cook only". No variation appears. Finishing again never asks again.
- [ ] Signed in, on a phone, on their own recipe, the owner taps "+ photo" under step 3 and picks a photo. It shows under step 3 with no other choice.
- [ ] Signed out, or signed in as another cook, the same page shows no "+ photo".
- [ ] Outside a cook, the owner asks the assistant to add a photo to step 3 of their recipe. The link opens a page for step 3 only, and the photo lands on step 3.
- [ ] During a changed cook, the owner adds a photo to step 3 the same way and finishes. The variation shows it under step 3.
- [ ] The owner asks the assistant to publish a recipe titled "Carbonara". It goes live at an address such as `carbonara-k7x2`. Nothing asks about the address.

## Cold read

2026-12-30: one fresh reader, no context. Paraphrase matched the intent. 2 Blockers, 12 Majors, 1 Nit. All 15 are fixed in this text: stale steps with no forms (Finishing), the step of an added ingredient, safe temperatures and the main ingredient, "same changes", what counts as a change, form outcomes and the vote form, `as_variation` with no forms, the note, which finish calls make a variation, other failures, the address ending, `decide_draft`, a step photo during a cook, upload protection, and which recipes show "+ photo".
