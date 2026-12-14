# A cook on a recipe page sees each step as it should look, what other cooks made of it, and its variations

## Who, and the moment

A cook who lands on `sudo.food/recipes/porchetta` from a search, phone in hand, deciding whether to cook it, or mid-cook at step 5 wondering what a rolled and tied loin should look like.

Evidence:
- The owner, 2026-12-14: "cant we have multiple pictures from my own cooks?"; "include the ability to have pictures for the cooking process as well, like we did in the original debug my dinner"; "I think we need to be able to tree-like recipes. The mother recipes are always the top slugs, all subrecipes must relate to them and be effectively variations."
- The original debug-my-dinner porchetta page showed a photo inside the steps: the belly, the loin, the roll, the plate (`content/pages/cooks/crispy-porchetta.md` in that repo). The library keeps those files as `library/photos/porchetta/1.jpg`, `2.jpg`, `5.jpg`, `14.jpg`, named by step; today's seed links them to the recipe with no step.
- Live, 2026-12-14: the porchetta page shows one photo (the cover) and nothing of the 5 it has; done cooks' photos are public but shown nowhere; no variation exists yet, and no page would show one.

## Why it matters

- A recipe in grams says what to do, not what it looks like when it is right. The step where a cook goes wrong (the roll, the crackling) is the one with no picture (measured: 0 of 14 porchetta steps show a photo).
- Every done cook with a photo is proof the recipe works, and today nobody sees it.
- A variation someone publishes would be an orphan: nothing on the mother's page leads to it.

## The experience

**1. Photos at their steps.** The cover stays at the top. A step with photos shows them under its text, in order. Porchetta shows its belly under step 1, the loin under step 2, the roll under step 5 and the plate under step 14. A step's photos belong to that step in that version: when a new version moves or rewrites the step, its photos move with it; an old version keeps the photos it had.

An agent sets them with the tools it already uses: `create_recipe` or `update_recipe` with a step's `attachment_ids`. On a published recipe, `update_recipe` already makes a draft version; the step photos ride in that draft, and the owner publishes it with `publish_draft` as today. Publishing a version adds its step photos to the recipe's photos, so the existing rule for who may read a recipe's photos covers them. A step photo is checked like a recipe photo today: the author's own, and confirmed. When it is not, the agent gets the same refusal as for a recipe photo, naming the step: "Step 5 names a photo that is not yours, or not yet confirmed."

The library's photos are not edited through the tools: the deploy's photo seed puts `<step>.jpg` on that step of the recipe's current version in place, as it puts the recipe's photos on the recipe today, and `cover.jpg` first among the recipe's photos.

**2. From the cooks.** A section `from the cooks` shows the photos of every done cook of this recipe, any version, the most recently finished cook first: the cook's own photos and the photos of its steps (observations). A step photo is labelled with that step's label in the version the cook cooked ("Roll and tie"), since step numbers move between versions; a cook's own photo has no label. No handle, no notes, no rating per photo. Hidden cooks, unfinished cooks and deleted cooks never show. A recipe with no cook photos shows no section.

**3. The family.** A mother recipe is a recipe based on nothing. Its page lists every published recipe below it, however deep: title, link and rating line, and for a variation of a variation, "based on <its parent>". A variation's page says "based on <parent title>" with a link, and, when the parent is not the mother, "family: <mother title>" with a link. Slugs stay flat (`porchetta-rosemary`); the family lives only in the existing `based_on` link.

Ways it goes wrong:
- A photo cannot load (Storage is down, or the day's download budget is spent): the page still shows; the image shows its alt text, the dish's title and the step's label.
- A variation is rejected: it leaves the family list; a variation below it still lists under the mother, with "based on" naming the rejected recipe's title, without a link.
- A recipe is deleted: the database already clears its children's `based_on`, so each child becomes a mother of its own family. Accepted: deletes are rare and the owner's.
- Pages are kept at the edge for 5 minutes (as today): a hidden cook's photos, a new variation and new step photos show within 5 minutes.

## Non-goals

- No upload from the page, no captions, no per-photo pages.
- No nested URLs, no mother column, no new REST or MCP operation for the family: `based_on:` on `list_recipes` stays the agents' way in. The page may read the whole family in one database call.
- No moderation queue: `report_cook` and hide in `/admin` stay the tools.
- No cook photos in the JSON-LD: they are not the recipe's.

## Anti-goals (failure even if it works)

- A page shows a photo from a hidden, unfinished or deleted cook, or from a draft or rejected recipe. (A photo already fetched stays in edge caches and browsers for up to a year, as every shared photo does today; hiding takes it off the page, not out of caches.)
- After a new version, a step shows a photo of another step.
- A page shows a cook's handle, notes or a photo's original metadata (location, camera).
- One page view loads dozens of full-size photos at once, or drains the day's Storage budget.
- The JSON-LD claims an image the page does not show.

## Surfaces

- **Public content:** cook photos are other people's uploads. Only done, non-hidden cooks; metadata stays stripped as on upload today; alt text is escaped.
- **Cost / abuse:** photos shown to everyone are kept at the edge for a year (existing), so a page view usually reads no Storage (a cold edge location reads each photo once); photos after the cover load when scrolled to.
- Checked and not touched: authorization (no new write path beyond `update_recipe`'s existing checks), personal data storage (no new fields about people), payments, secrets.

## Rulings

- 2026-12-14: variations keep flat slugs; the URL does not show the tree. Decided by: the owner ("I dont think the url needs to be showing all subrecipes … why are we overengineering this").
- 2026-12-14: the family is read from `based_on`; no new column, no new API. Decided by: the owner (versions are a line in time, variations are forks; the fork link already exists).
- 2026-12-14: every done cook's photos show on the recipe page, in one section. Ways shown: (A) only photos the owner features in /admin, (B) every done cook's. Decided by: the owner (B).
- 2026-12-14: step photos reach a published recipe through a draft version and `publish_draft`, which adds them to the recipe's photos; the library seed writes its own step photos in place. Decided by: the owner, with the spec.
- 2026-12-14: a step's photos live on the step inside each recipe version. Ways shown: (A) on the version's step, follows the step across versions; (B) a photo-to-step map on the recipe, breaks when steps renumber; (C) a separate table, more parts and the same version problem. Decided by: the owner (A).
- 2026-12-14: spec approved. Decided by: the owner.

## Left to the builder

- The layout of the step photos and of `from the cooks`, in the site's TUI look, on a 360 px phone and a desktop.
- How many cook photos show before "more" (at least the newest 12), and the image sizes.
- How the library seed maps `<step>.jpg` to its step and `cover.jpg` to the cover.
- The JSON-LD: an image list with the cover first; `image` on each `HowToStep` that has photos.

## Calls to check

- **Cook photos from older versions.** Recommendation: show them, labelled with the step's label from the cook's own version, and no version number. A crackling from v1 is still a crackling. Cost if wrong: a photo of a step that changed since.

## Done when

- `sudo.food/recipes/porchetta` shows the cover on top, and the belly, the loin, the roll and the plate under steps 1, 2, 5 and 14.
- The owner cooks carbonara with the assistant, sends a photo at step 3 and marks the cook done: the photo shows under `from the cooks`, labelled with step 3's label. After the owner hides that cook in /admin, the photo is gone from the page within 5 minutes.
- A recipe published from a cook of porchetta shows on the porchetta page's family list, and its own page says "based on Crispy Porchetta" with a link.
- Google's Rich Results Test on the porchetta page still passes for Recipe.
- On a phone, the porchetta page's network panel shows only the cover until the page is scrolled.
- Through the assistant, the owner adds a photo to step 3 of carbonara and publishes the draft: the photo shows under step 3 within 5 minutes.

## Cold read

Cold read: 2026-12-14, 1 fresh reader. Blocker 2, major 5, nit 4. Fixed 11, contested 0, for the person 0, declined 0. Second read: none (fixes follow the reader's own evidence; the one new decision is under Rulings as proposed).
