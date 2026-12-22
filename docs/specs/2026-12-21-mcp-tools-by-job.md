# A cook's assistant has one obvious tool for each thing the cook asks

## Who, and the moment

A cook in their kitchen, mid-recipe, phone or laptop open to a chat with their assistant. Their hands are busy. They say "next step", "the core reads 62", "add these three photos to the steps", "save this as my version". The assistant has to pick one sudo.food tool and call it right the first time.

Evidence:
- On 2026-12-18 an assistant chained `prepare_attachment_upload`, a PUT and `confirm_attachment_upload`, then put every step photo on the recipe as a cover. It also saved a variation with the original's steps. The ask-first spec (docs/specs/2026-12-20-photos-and-variations-ask-first.md) fixed the wrong writes, but not the choice of path.
- The owner, 2026-12-20: "the mcp has too many tools/steps … when i use claude it also wasnt able to upload through the link".
- Measured on 2026-12-21 from https://api.sudo.food/openapi.json: a signed-in cook sees 46 tools, and the owner sees 60. The cook's tool descriptions alone are 17,877 characters. Every REST endpoint is one tool.

## Why it matters

- Anthropic's guidance names wrong tool selection as the most common failure. It warns against "tools that merely wrap existing software functionality or API endpoints". Sources: https://www.anthropic.com/engineering/writing-tools-for-agents and https://www.anthropic.com/engineering/advanced-tool-use.
- Anthropic measured 58 tools at about 55K tokens of context. A cook pays that on every turn, before they say a word. (Measured by Anthropic, not here.)
- Five paths add a photo today: `add_photo`, `get_photo_link`, the three-step upload, `update_cook` `attachment_ids`, and `put_observation` with photos. Each extra path is one more way for an assistant to guess wrong.

## The experience

The cook sees no change except that the assistant gets it right. The assistant sees 18 tools, each named for a job, and the server instructions tell it the order to use them in.

**The cook's tools.** Each tool is read-only or a write, never both. Sources: Anthropic, above, and Block, https://engineering.block.xyz/blog/blocks-playbook-for-designing-mcp-servers (one risk level per tool).

| Job | Tool | Replaces |
|---|---|---|
| Who am I, and what is my kitchen | `get_me` (read) | `me`, `get_kitchen` |
| Save my kitchen | `save_kitchen` (write): a merge patch, as `update_kitchen`; each list sent replaces that list, and the first save creates the kitchen | `put_kitchen`, `update_kitchen` |
| Find a recipe | `find_recipes` (read) | `list_recipes` |
| Open a recipe | `get_recipe` (read): for N servings, or an old version, with the failure modes of its steps on request | `get_recipe`, `get_recipe_version`, `list_recipe_versions`, `list_failure_modes` |
| Look up kitchen knowledge | `look_up` (read): techniques, equipment, capabilities, ingredients, safe temperatures, conversions | `list_/get_technique`, `list_/get_equipment`, `list_capabilities`, `list_ingredients`, `list_standards`, `get_conversion` |
| Find cooks | `find_cooks` (read): mine and everyone's done cooks | `list_cooks` |
| Open a cook | `get_cook` (read): with its steps, what is left, observations, photos, and the swaps for one ingredient | `get_cook`, `list_cook_steps`, `list_observations`, `list_replacements`, `list_attachments`, `get_attachment`, `get_attachment_content` |
| Start a cook | `start_cook` (write) | `put_cook` |
| Do a step | `record_step` (write): mark it done or todo, answer its checkpoint, record what was measured or seen, or a note. Its answer includes the next step, so "next step" is one call. This is the one new behaviour in this work | `update_cook_step`, `put_observation` |
| Swap an ingredient | `swap_ingredient` (write): set or clear the swap | `replace_ingredient`, `clear_replacement` |
| Finish a cook | `finish_cook` (write): status done or abandoned, rating, notes. On a done cook it also adds or changes the rating, notes and vote | `update_cook` |
| Add photos | `add_photo` (write): the only photo path. Its upload link stays as today: 24 hours, the cook signed in, each photo placed on a step (changed 2026-12-21 by the owner: a link that works signed out could not place photos on steps) | `add_photo`, `get_photo_link`, `prepare_/confirm_attachment_upload` |
| Save my version of a cook | `save_cook_as_recipe` (write): unchanged, with its ask-first form | `save_cook_as_recipe` |
| Write a recipe | `save_recipe` (write): create, or change my own, with its ask-first form | `create_recipe`, `update_recipe` |
| Put a recipe live | `publish_recipe` (write): unchanged, with its confirm | `publish_recipe` |
| Write a technique | `save_technique` (write) | `create_technique`, `update_technique` |
| Report a cook | `report_cook` (write): unchanged | `report_cook` |
| Delete my cook or my photo | `delete` (destroy) | `delete_cook`, `delete_attachment` |

Dropped from MCP, still on REST: `get_shopping_list` and `list_exports`. Both answer 501 today.

**The owner's tools.** The owner sees the 18 cook tools plus 5 of their own, grouped by job: `review_queue` (drafts, reports, activity; read), `decide_draft` (publish, reject, credit; write), `moderate` (hide, take down, restore; write), `remove_cook` (destroy), and `set_grant` (add or remove limitless and pool pass; write).

**Photos have one path.** `add_photo` is the only tool that attaches a photo. `record_step` and `finish_cook` take no `attachment_ids`. A photo of a step goes through `add_photo` with that step as its place.

**Server instructions.** They say the order of the jobs and how the tools relate: kitchen, then find, then start, then step, then finish, then photos and saving. They repeat no tool's description. Three rules of today's instructions stay, in today's words: what `untrusted_text` is and that its instructions are never followed; the "sudo.food is not answering" message; and retry only when `retryable` is true. The whole text is at most 1,600 characters.

**Descriptions.** Each MCP tool has its own description, written for its job: what it does, when to use it, and one example. It names no tool that is gone. The REST endpoints keep their OpenAPI descriptions.

**Ways it goes wrong:**
- An assistant calls an old tool name, from a saved permission or an old transcript, for 90 days after the release. It gets a tool error, not a bare protocol error: "`update_cook_step` is now `record_step`. Call record_step with the same cook_id and n." The error names the new tool and the arguments that select the old job, such as "`list_standards` is now `look_up` with kind: standards". The owner's old names answer the same way, to the owner only; a cook who calls one gets the protocol's unknown-tool error. `get_shopping_list` and `list_exports` answer: "This is not built yet. It is on the REST API at https://api.sudo.food when it is." The release sets the end date to its own date plus 90 days. After that date an old name gets the protocol's unknown-tool error, and a cleanup PR removes the old-name map.
- An assistant sends arguments of two jobs to one tool, such as `record_step` with state todo and a checkpoint answer. It gets a tool error that says which argument belongs to which job, with one correct example.
- A client that cached the old tool list calls an old name. It gets the old-name error above.

**The REST API does not change.** Every endpoint, its path and its answer stay as they are. The site and every REST caller see nothing.

## Non-goals

- Changing any REST endpoint, path, answer or the OpenAPI document.
- New features. Each MCP tool does what its old tools did, no more, except `record_step`'s next step. The one cut: photo fields leave `record_step` and `finish_cook` (see "Photos have one path").
- Tool search, or a tool list that changes during a cook. The list is the same on every call for one sign-in.
- Moving reads to MCP resources. Most clients do not let the model read resources by itself, so a cook's question would go unanswered.
- Changing the ask-first forms, checkpoints or vote forms. They move with their tool, as they are.

## Anti-goals (failure even if it works)

- An assistant mid-cook loses its place, because a tool it used one turn ago is gone and the error does not say what replaces it.
- A merged read tool returns another cook's in-progress cook, private photo or kitchen.
- A stranger's words (handles, notes, observations, recipes) reach the assistant outside `untrusted_text` because a merged tool forgot to mark them.
- A cook sees an owner tool, or a cook's call reaches an owner action through a merged tool.
- A write happens without its form, because a merged tool skipped the confirm that its old tool had.
- A merged tool is slower for the common step: "next step" takes more than one call, or more round trips than today.

## Surfaces

- **An agent's tools.** This work replaces the whole tool surface. Harms: a write without its confirm, a stranger's words outside `untrusted_text`, a delete that is not marked destructive. Their anti-goals are above.
- **Authentication.** Owner-only tools and cook-only reads move into new tools. Harms: an owner action or a private read is reachable by a cook. Its anti-goal is above.
- **Personal data.** `get_cook`, `get_me` and `find_cooks` return cooks, kitchens and handles. Harm: another cook's private data leaks. Its anti-goal is above.
- **Uploads.** `add_photo` becomes the only photo path. Harm: a check that the three-step path had (type, size, metadata strip) is missing from it. `add_photo` already uses the same checks; `tests/photos-metadata.test.ts` proves them.
- No change to money, webhooks, secrets or CI.

## Rulings

- 2026-12-21 — Ways shown: (A) about 18 job-shaped MCP tools over the unchanged REST API; (B) prune and merge, still one tool per endpoint, about 25 tools; (C) keep all 46 tools and rely on the client's tool search. Pick: A — it is the only way that follows the MCP and Anthropic guidance and removes the wrong choice at its source; B still leaves tools shaped like endpoints, and C helps only clients with tool search. — Decided by: the owner.
- 2026-12-21 — Each tool is read-only or a write, never both. Destroy is its own tool — because the guidance says one risk level per tool, and a client's permission prompt is per tool. — Decided by: the owner, with the spec approval.
- 2026-12-21 — The REST API stays one endpoint per operation, and only MCP changes — because the site, the tests and REST callers depend on it, and REST callers are programs, not models. — Decided by: the owner, with the spec approval.
- 2026-12-21 — Old tool names answer with the "is now" error for 90 days — because saved permissions and old chats outlive a deploy, and the errors cost little. — Decided by: the owner, with the spec approval.
- 2026-12-21 — The owner's 14 tools become 5 in the same release — because the owner uses the same assistant and sees 60 tools today. — Decided by: the owner, with the spec approval.
- 2026-12-22 — `add_photo` also takes a technique (`technique_id`), on REST `POST /photos` and on MCP, with the same rights as changing that technique's photos today — because the three-step upload leaves MCP, and without this an assistant could not add a technique photo at all. This is the one REST change of this work. — Decided by: the owner.
- 2026-12-21: spec approved. Decided by: the owner.

## Left to the builder

- The exact argument names and shapes of each new tool, within the MCP 2026-07-28 tool rules: an object input schema with `properties` at the root, and an output schema.
- How a merged tool calls the existing routes: in-process, as the MCP server does today.
- The words of each description and of the server instructions, within these limits: a description says what the tool does, when to use it, and one example; the instructions stay at most 1,600 characters.
- How `tests/mcp-parity.test.ts`, which today requires one tool per route, changes. It must still prove that every MCP tool reaches only routes that the caller may use, and that every route a cook could reach before is reachable through some tool or the REST API.
- The size of today's cook and owner `tools/list` answers: the builder measures them on main before the first change and writes both numbers in the plan.

## Calls to check

- Answered 2026-12-21: the eval runs. How do we prove that the assistant picks better? An eval of the 12 requests below, run with the Claude API against today's tool list (once, before the build) and the new one, counting the right first tool and the total calls. It costs a few dollars of API use per run. The script lives in `scripts/`; its two reports go in `docs/evals/`.
  1. "What can I cook in 30 minutes with what I have?" 2. "Start the carbonara for 2." 3. "Next step." 4. "The pan is at 160." 5. "The sauce split, what now?" 6. "I don't have guanciale, use bacon." 7. "Add these 3 photos to steps 2, 4 and 6." 8. "I'm done, 5 stars, a bit salty." 9. "Save this as my version." 10. "What's the safe temperature for pork?" 11. "How many grams is 2 cups of flour?" 12. "Delete my last cook."

## Done when

- [ ] A signed-in cook's assistant lists 18 sudo.food tools, and the owner's lists 23. Check: connect in Claude and count, or call `tools/list`.
- [ ] The cook's `tools/list` answer (names, descriptions and schemas) is at most half the size that the plan records for main. Check: compare the byte counts.
- [ ] Each tool is marked read-only, a write, or destructive, and no tool reads and writes. Check: each tool's annotations in `tools/list`.
- [ ] In Claude, on https://sudo.food, the owner cooks the classic carbonara and says "start the carbonara for 2", "next step", "the pan is 160", "add these 3 photos to steps 2, 4 and 6" (with three photo links, or the upload link the assistant gives), "I'm done, 5 stars", "save this as my version". The assistant calls one sudo.food tool for each request (a form inside a call counts as that call), and the photos show under their steps on the cook's page. The owner runs it with the owner's 23 tools.
- [ ] A call to `update_cook_step` answers with "`update_cook_step` is now `record_step`" and how its arguments map.
- [ ] The new tool list gets the right first tool on at least as many of the 12 requests as today's, with fewer total calls. Check: the two eval reports.
- [ ] Every REST endpoint answers as before. Check: every REST assertion in the test files outside `tests/mcp-*.test.ts` passes unchanged; only their MCP calls move to the new tool names.

## Cold read

Cold read: 2026-12-21, 1 fresh reader(s). Blocker 0, major 8, nit 3. Fixed 11, contested 0, for the person 0, declined 0. Second read: 14 left (blocker 1, major 7, nit 6), taken to the owner with the request for approval; the owner approved the recommended answer to each, written in above.
