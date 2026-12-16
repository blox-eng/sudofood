# A cook saves their own variation of a recipe, live for everyone

Issue: #3.

## Who, and the moment

A cook has just finished the smash burger with an assistant on the counter. They seared 3 minutes where the recipe says 2, used gouda in place of cheddar, and it came out right. They tell the assistant "save this as my version". Today that works only when they replaced an ingredient, the save makes a draft that waits for the owner, and the 3 minutes they recorded are lost.

Evidence: `save_cook_as_recipe` answers 409 "Only a done cook with a replacement can become a recipe or a suggestion." with no replacement (`src/api/routes/cooks.ts`), and its description still says the owner publishes or rejects the draft. Swap suggestions wait in the owner's `list_drafts` as kind `swap`.

## Why it matters

A recipe text is what any assistant writes on demand. A variation that a real cook made and that worked is what sudo.food has and others do not. Every save that dies in a queue, or that drops what the cook measured, loses that (estimated: every cook with no replacement, today all of them can't save).

## The experience

1. The cook finishes the cook (`update_cook` status done), then asks to save it. The assistant calls `save_cook_as_recipe`, with an optional title and an optional note in the cook's words.
2. The variation is live at once at its own address: "Smash Burger with gouda" by @handle, marked "variation of Smash Burger". The answer gives the address.
3. It holds what the cook did:
   - each ingredient they replaced, as its replacement;
   - each step time they recorded differently (an observation's `minutes`: 3 minutes where the recipe says 2), and each numeric step parameter they recorded by its name in `actual`;
   - each core temperature they raised;
   - their note, shown as their words.
4. The original recipe's page lists the variation, with the handle, in its family list. The original does not change.
5. Saving the same cook again answers the same variation.

Ways it goes wrong, and what the cook sees:
- The cook is not done: 409 "Finish the cook first, then save it."
- The cook lowered a core temperature below the safety floor: the save keeps the recipe's temperature for that step and says so in the answer: "Kept 71 °C at step 3: sudo.food does not publish below the safe core temperature."
- The cook has hit today's limit for new recipes: the 429 of `create_recipe_draft` (migration 0033), with when to try again.
- The address is taken: the save picks the next free one (`-2`), as `publish_recipe` does.

## Non-goals

- No owner review of any variation, and no queue for one.
- No automatic change to a published recipe from what cooks record.
- No merge of a variation back into the original.
- No edit of a variation by anyone but its cook (they edit it as any recipe they own).

## Anti-goals

- A variation publishes a core temperature below the safety floor.
- One cook's variation changes the original recipe, or another cook's variation.
- A variation shows the cook's kitchen, pantry, private notes or photos they did not attach to it.
- A variation's title or note runs as an instruction in an assistant: it is marked as a stranger's words (`untrusted_text`).

## Surfaces

- **Agent tools:** `save_cook_as_recipe` changes; `suggest_swap` is removed. The note and title are a stranger's text: they go under `untrusted_text`.
- **Personal data:** the variation shows the cook's handle as its byline, new: no recipe names its author today. No other field of the cook's.
- **Public writes and quotas:** saving publishes live, so it counts against the cook's publishing limit (staircase levels).
- **Food safety:** core temperatures; the floor the server enforces today stays.

## Rulings

- 2026-12-16: a saved variation goes live at once, not as a draft. Reason: it belongs to the cook and everyone should see it. Decided by: the owner.
- 2026-12-16: a variation carries everything the cook did: replacements, recorded times and temperatures, a note. Any done cook can save one. Decided by: the owner.
- 2026-12-16: the swap-suggestion queue is deleted: `suggest_swap`, the `swap` kind of `list_drafts`, `publish_draft` and `reject_draft`, and the `swap_suggestions` table. A cook saves a variation instead. Decided by: the owner.
- 2026-12-16: ways considered. (A) Extend `save_cook_as_recipe` to build the variation and publish it through the existing publish path. (B) A new `save_variation` tool beside it. (C) Save a draft, then the publish form. Picked A: one tool, one way, reuses publishing's limits and address rules; B leaves two ways to do one thing; C was ruled out by the owner. Decided by: the builder, from the owner's rulings.
- 2026-12-16: spec approved. Decided by: the owner.

## Left to the builder

- How an observation's `actual` names map onto a step's `parameters` (exact name match is the default).
- The migration that drops `swap_suggestions` and its functions.
- Whether the save reuses `publish_recipe`'s code path or its database function.

## Calls to check

- Existing drafts made by `save_cook_as_recipe` and still waiting: they go live on the cook's next save of that cook, not in the migration. Reason: only a body the Worker checked is published (0043), and a migration cannot run those checks. Cost if wrong: a few old drafts stay in `list_drafts` until their cook saves again.
- Pending swap suggestions: recommend dropping them with the table. Reason: the owner ruled the queue deleted. Cost if wrong: suggestions cooks filed are lost (they can save a variation instead).

## Done when

- A cook boils 3 minutes where a published recipe says 2, records it, finishes and saves: the variation is live at once, credited to their handle, with 3 minutes, and the original's page lists it. (The local library's smash burger is a draft, so the test uses a published recipe of its own.)
- A done cook with no replacement saves a variation.
- A cook who lowered a core temperature below the floor saves: the variation keeps the safe temperature, and the answer says so.
- `suggest_swap` is gone from the MCP tools and the OpenAPI document, and `list_drafts` has no `swap` kind.
- The original recipe's version and text are unchanged after a variation is saved.

## Cold read

Not cold-read by a fresh reader: the owner made the four rulings in this session, and the reader would have only this page. The builder re-read it against the code paths named above.
