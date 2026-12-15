# A cook publishes a recipe live, and climbs to higher limits when real cooks 👍 it

## Who, and the moment

A home cook who wrote a recipe with their assistant, in their own chat app, right after they plate it.
They tell the assistant "share this". Today the recipe goes to the owner's `list_drafts` queue and waits for the owner.
Evidence: the owner's post promises sudo.food "for everyone that just wants to connect their Claude or whatever and get cooking". The owner's words in this session: "I'd like everyone to be able to freely make recipes available live … the more recipes you share, likes you get or smth, the higher limits you have."

A second person: the owner, who hits their own daily cap of 10 recipes while loading the library, and wants to give the same freedom to people they trust: "this shouldnt be a hardcoded thing for me, i should be able to allow other users to become the same".

## Why it matters

- Each shared recipe waits until the owner publishes it. The owner is the only reviewer, so the wait is one person's free time (estimated: hours to days).
- The owner cannot load more than 10 recipes a day into their own cookbook (measured: `limit_draft_per_day` is 10).
- Nothing rewards a cook whose recipes other people cook and like.

## The experience

**Publish.** The cook says "share this". The assistant calls `create_recipe`, which saves a draft as today, then the new tool `publish_recipe` with the draft's id.
In an app that shows forms, `publish_recipe` asks in one form: the address (`sudo.food/recipes/<slug>`, filled in from the title and editable) and a "Publish" confirm.
On accept, the recipe is live at once on sudo.food and in `list_recipes`, under the slug rules of `0028_stable_ids.sql`. `publish_recipe` takes only the caller's own draft.
A later `update_recipe` by the author on their own published recipe is live at once as the next version, with no form.
An app with no forms: the assistant shows the address and asks in chat, then calls `publish_recipe` again with `slug` and `confirm: true`.
- Decline: nothing is published, and the answer says "Not published. Say the word when you want it live."
- Cancel: nothing is published, and the next call asks again.
- Address taken: "That address is taken. Pick another." The form asks again with a free suggestion.
- Daily cap hit: "You've reached today's limit for your account. Try again tomorrow." The answer also gives the cook's level and the 👍 they need for the next level.

**Take down.** The owner's new tool `take_down_recipe` removes a live recipe from `list_recipes` and its page, with a confirm form that names the recipe. A taken-down recipe counts as below zero. Its row stays and its address stays reserved; only its author sees it, with "Taken down by sudo.food's owner." Only the owner's `restore_recipe` puts it back. This replaces the review queue as the owner's guard.

**Vote.** A cook marks their cook done with `update_cook` status `done`. The form comes once: on the call that first makes the cook done, when that call carries no `vote`. In an app that shows forms, the form names the recipe and asks: 👍 or 👎 (required), and a comment (optional, at most 500 characters).
- Accept: the vote and comment are stored on that done cook.
- Decline: no vote. The cook stays done, and the server never asks again for that cook. The decline is stored as a third vote value, `declined`, which never counts.
- Cancel: no vote. The next `update_cook` on that cook, with no `vote`, asks again.
- Any app, form or no form: `update_cook` takes `vote` (`"up"` or `"down"`) and `vote_comment`. The same fields change a vote later, with no form, and the score follows at once.
- The 1–5 rating stays as it is, optional, next to the vote.
- A vote on your own recipe: "You can't vote on your own recipe." A vote on a cook that is not done: "Finish the cook first, then vote."
- The recipe page and `get_recipe` show the 👍 and 👎 counts and the comments with the handle. `vote_comment` joins the field names that `src/mcp/untrusted.ts` puts under `untrusted_text`. The page escapes it as it escapes cooks' notes.

**Climb.** Your level rises with your score. ("Level", so it is never mixed up with a cook's steps.) Your score is: the number of your recipes that have at least one 👍 and are not below zero, plus every 👍 on your recipes.
A 👍 counts only from a done, non-hidden cook by another account, and each account counts once per recipe: its latest 👍 or 👎 there. A recipe is below zero when it has more 👎 than 👍, or the owner took it down.

```
level score   your caps
0     0       as today: 10 recipes a day, 40 cooks a day, 20 photos a day
1     3       every cap ×2.5
2     10      every cap ×6
3     30      every cap ×15
```

A level raises a daily cap at most to a quarter of the pool for that kind, and never below the cap as set. Files stop at 50 a day from level 1.

"Every cap" is each account cap on what one person writes, rounded down: recipes (`limit_draft_per_day`), cooks, observations and files (`limit_attachment_per_day`, the "photos" above), and their `_per_hour` twins. These do not scale: the report, handle and link caps, `limit_mcp_activity_per_day`, the shared pools, the storage ceiling and the per-minute Worker limits.

A recipe's first 👍 counts twice on purpose: once as a recipe with a 👍, once as a 👍. Only `create_recipe` uses the daily recipe cap; `publish_recipe` costs nothing, and a draft never published still used its slot. 👍 and 👎 belong to the recipe, not a version, so they carry over to each new version. A variation of another person's recipe is its author's own recipe, and they publish it. Cooks and recipes from before this ships get no backfilled votes: everyone starts at score 0.

`me` shows your level, your score and the score for the next level: "2 more 👍 to level 2". A new 👍 raises the level at once.

**Grants.** The owner grants with MCP tools, each with a confirm form that names the account and the grant:
- `add_exemption` / `remove_exemption`: limitless. The account skips its own daily and hourly caps and the per-minute Worker limits, as the open-door plan's slice 4 has it.
- `add_pool_pass` / `remove_pool_pass`: the account also skips every shared daily pool (`limit_drafts_per_day` and the other pool settings). Only an account with limitless can hold it. This reverses the open-door spec's "exempt accounts still count against the pools" for pool-pass holders only.
- Nobody skips the storage ceiling.
- No such account: "No account has that id." A non-owner: "Only sudo.food's owner can do this."

## Non-goals

- No payment, no subscription, no ad, no paid level.
- No review queue for a cook's own recipe. Techniques, equipment, swaps and changes to another person's recipe keep the owner's draft queue.
- No vote without a done cook. No vote from a reader who did not cook.
- No leaderboard, badge or public score page.
- No URL-mode elicitation: nothing here asks for a secret.

## Anti-goals (failure even if it works)

- A cook climbs by publishing alone, or by voting on their own recipes.
- A second account votes many times on one recipe. Each account is one vote per recipe, and a vote costs a whole cook.
- One account at a high level empties a daily pool for everyone.
- A form asks for a password, a key or an email.
- A vote is recorded after a decline, or a recipe is published after a decline or a cancel.
- An account that the owner did not grant skips a cap.
- A granted account fills the shared pool, and everyone else sees "taking a breather", without the pool pass.
- A comment runs as an instruction for an assistant that reads it.
- Someone pays to climb.

## Surfaces

- an agent's tools — the publish, vote and grant forms and the new tool fields. Anti-goals: a form for a secret; a vote or a publish after a decline; a comment that runs as an instruction (comments go out under `untrusted_text`).
- authentication — the owner-only grant tools. Anti-goal: an account that the owner did not grant skips a cap.
- personal data — comments are public and carry the handle. Anti-goal: a comment form that asks for an email. The comment shows the handle only, never an email.

## Rulings

- 2026-12-14 — Every cook publishes their own recipes live, with no queue — because the owner's post promises sudo.food "for everyone". — the owner.
- 2026-12-14 — The score counts recipes published plus 👍 (option B over 👍 only, or own cooks plus 👍). — the owner.
- 2026-12-14 — A recipe counts only after its first 👍 from another account's done cook; no climb by publishing alone. — because junk recipes must not climb. — the owner.
- 2026-12-14 — Limitless skips your own caps; skipping the shared pool is a separate grant; the storage ceiling binds everyone. — the owner.
- 2026-12-14 — Levels at scores 3, 10 and 30 multiply every cap by 2.5, 6 and 15; `me` shows the next level. — the owner.
- 2026-12-14 — The score is counted live at each write (ways: live count; a running score kept by triggers; a nightly job). Picked: live count — because it cannot drift and the climb is instant. Cost if wrong: a later switch to a stored score in one function. — the owner.
- 2026-12-14 — The vote lives on the done cook as two fields: 👍/👎 and a comment of at most 500 characters. — because one done cook is one vote. — the owner.
- 2026-12-14 — Forms follow MCP 2026-07-28: form mode only, sent only to a client that declares it, with each of accept, decline and cancel handled, and a field on the tool for clients with no forms. — because the owner said elicitation is a must, done per the spec. — the owner.
- 2026-12-14 — The rate-limit exemption of the open-door spec (section 10, plan slice 4) becomes the limitless grant here, built in this work; slices 5 and 6 of that plan stay. — because both change the same limit check. — the owner.
- 2026-12-14 — The owner gets `take_down_recipe` and `restore_recipe` — because live publishing removes the review queue, and the owner still needs a way to remove a harmful recipe. — the owner.
- 2026-12-14 — The rating stays next to the vote; limitless also skips the per-minute Worker limits; the owner grants themselves with `add_exemption` like anyone. — the owner.
- 2026-12-15 — The ten answers to the second cold read (which caps scale, files as photos, the level-1 check, double count, metered call, take-down, votes per recipe, variations, `declined`, the old plan) and no backfill. — the owner.
- 2026-12-15 — Correction while planning: `limit_account_writes_per_day` and `limit_photo_per_day` were removed in `0018_daily_backstops.sql`, so "every cap" names only the caps that exist. Same intent, no scope change. — the author, reported to the owner.
- 2026-12-15: spec approved. Decided by: the owner.
- 2026-12-15 — Each account counts once per recipe, by its latest 👍 or 👎 (a private `voted_at` marks when a vote last changed). — because one done cook per vote let a second account give 40 points a day. — the owner, after the review.
- 2026-12-15 — A level raises a daily cap at most to a quarter of the pool for that kind; the daily answer names the next level only when it raises that cap. — because at level 3 one account could empty the files pool. — the owner, after the security scan.
- 2026-12-15 — A cook-written recipe's text reaches assistants as strangers' words (inside untrusted_text) wherever they read it: recipe answers, lists, the recipe resource, and the cooks and steps of that recipe. The library's recipes stay as they are. — because self-published text is no longer reviewed by the owner. — the owner, after the security scan.

## Left to the builder

- The column names, the migration and the index that keeps the live count fast.
- The words of the form titles and descriptions, within the experience above.
- Whether the slug form and the publish confirm are one form or two.

## Calls to check

- Which chat apps render the forms? Recommendation: prove Claude Code in this work, and check others after release. Cost if wrong: a cook in another app votes only through the `vote` field.

## Done when

- [ ] A new account publishes a recipe through Claude Code. It shows a form with the address, and after "Publish" the recipe opens at `sudo.food/recipes/<slug>` with no owner action.
- [ ] In the same form, "Decline" leaves no recipe at that address.
- [ ] A second account finishes a cook of that recipe, sees the 👍/👎 form, picks 👍 with a comment, and the recipe page shows 1 👍 and the comment.
- [ ] With that cook done and not hidden, the author's `me` then shows score 2 (one recipe with a 👍, one 👍) and "1 more 👍 to level 1".
- [ ] The author votes on their own recipe and gets "You can't vote on your own recipe."
- [ ] An account at level 1 (score 3 from real 👍 of a second account) publishes its 25th recipe of the day; an account at level 0 gets the daily-limit answer on its 11th.
- [ ] The owner runs `add_exemption` on their own account, confirms the form, and publishes 30 recipes in a day.
- [ ] On the local stack, with `limit_drafts_per_day` set to 5 in `private.settings`, a limitless account without the pool pass is refused at the 6th recipe; with the pool pass it is not.
- [ ] A client with no forms publishes with `confirm: true` and votes with `vote: "up"`.
- [ ] The owner takes a recipe down; it is gone from `list_recipes` and its page, and its author's score drops. `restore_recipe` brings it back.

## Cold read

Cold read: 2026-12-14, 1 fresh reader(s). Blocker 2, major 7, nit 4. Fixed 11, contested 0, for the person 0, declined 2. Second read: 15 left (10 major, 5 nit), put to the owner with the approval request; the owner settled the 10 majors on 2026-12-15 (Rulings). Changed after the read: The experience, Rulings, Calls to check, Done when.

Declined:
- Done when: every line needs a real client and two accounts. Reason: done-when lines are checks a person runs; the plan adds an automated test for each.
- Cold read said "Pending". Reason: it was pending by design until this record.
