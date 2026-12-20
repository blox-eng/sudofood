# A cook's assistant asks where each photo goes, and what changed, before it writes

## Who, and the moment

The owner, the evening after a cook. They are in a chat with their assistant, with a few phone photos of the steps and one of the finished plate. They ask it to add the photos and to save the cook as their own take on the recipe.

Evidence: on 2026-12-18 an assistant did exactly this on sudo.food. It saved "Pantry Surf and Turf Teriyaki-Agrodolce Short Ribs" as a variation. Its ingredient list and note named the pantry glaze (oyster sauce, agave, carrots). Its steps still gave the original's method (mirin, Marsala, honey, radicchio). It attached the step photos as recipe covers, not to their steps, so the site labelled every photo "cover". The owner found it a day later and called it "half-copied". Nothing asked the owner anything on the way.

## Why it matters

- One wrong variation took the owner a day to notice, and a manual rewrite to fix (measured: the 2026-12-19 fix of two recipes).
- A cook who follows that variation makes the wrong glaze. Each copied step is a wrong instruction under the cook's own name.
- Adding one photo takes three tools today (prepare, upload, confirm) plus a recipe update. The assistant that did it got the last call wrong (measured: the incident above).

## The experience

**Adding photos.** The cook gives the assistant one or more photos for a recipe or for a cook. The assistant calls one tool, `add_photo`, with each photo as a link, or as the file itself (base64 in the call, only for a small image under about 45 KB: an MCP request holds 64 KiB). A phone photo goes by link, or by the upload link for the cook's own photos. Or it asks for one upload link, which the cook opens on their phone to send several photos at once.
- One form shows, with one row per photo: its number and file name or link host, and a "Where does it go?" choice. For a recipe the choices are "Cover", "Gallery, on no step", then each step by number and label ("Step 2 — Cook sous vide"). For a cook they are "The cook", then each step; a step photo becomes that step's observation photo. The assistant's guess is filled in; the cook changes any row and accepts.
- Two rows that both pick "Cover": the first is the cover, the other goes to the gallery, and the form says so before the cook accepts.
- On the upload link's page, the cook picks the same "where" for each photo on the page itself, before sending.
- A photo on a recipe step makes a new published version of the cook's own recipe, as `update_recipe` does today. A cover or gallery photo changes no version. A library recipe with no author is refused, as today.
- The recipe page then shows each photo under its step, and the cover first.
- The cook cancels: nothing is stored, and the assistant hears "The cook cancelled. Nothing was added."
- The assistant cannot show forms: the tool answers in today's `confirm_needed` shape, with the choices as text and the words "Ask the cook where each photo goes, then call add_photo again with place." A call with `place` for every photo then stores them.
- A link that is not an image, is too large, points at a private address, or redirects to one: "That link is not a photo sudo.food can fetch. Send the file, or ask for an upload link."

**Saving a variation.** The cook asks to save their cook as a recipe, or the assistant writes a recipe `based_on` another, or updates one.
- `save_cook_as_recipe`, and `create_recipe` with `based_on`: before it writes, one form shows what differs from the published version it is based on: ingredients added, removed and re-weighed (grams per serving), and which steps changed.
- `update_recipe`: the form shows only when a step's text names an ingredient the new list no longer has, compared with the version before. When a step's text still names an ingredient the new recipe no longer has, the form says so, by step: "Step 4 still says mirin, Marsala, honey. This recipe has none of them."
- The form asks: "Save it as it is" or "Cancel, so the steps get rewritten first". Cancel writes nothing. For `save_cook_as_recipe`, which takes no steps, the choices are "Save it as it is" or "Save, then rewrite the steps": the answer names the stale steps and `update_recipe` as the way to rewrite them, and the form's own cancel writes nothing.
- The assistant cannot show forms, and a step names a removed ingredient: the tool answers in the `confirm_needed` shape with the same list and "Rewrite these steps, or ask the cook and call again with confirm: true." (`save_cook_as_recipe`: "Ask the cook. To save it, call again with confirm: true, then rewrite them with update_recipe.") Nothing is written.
- Nothing differs from the base except the title: the form says "This is the same recipe as <title>. Save it anyway?"

**Tools say where a photo shows.** Every tool that takes or returns a photo says, in its description and in its answer, where the photo shows and where it does not. Examples of the lines: "A cover shows first on the recipe page and in lists. A step photo shows under its step on the recipe page, and while cooking only if <the fact the build finds>. A gallery photo shows only on the recipe page." The form's choices carry the same words. An agent never has to guess what a choice does.
- Each answer that stores photos lists them back by place: "Cover: 1. Step 2: 2 photos. Gallery: none."
- A photo that ends up on no step and not first says so in the answer: "Photo 3 is in the gallery, on no step."

**The site.** On a recipe page, only the first photo that sits on no step says "cover". A photo on a step says "step N". Other photos carry no label.

## Non-goals

- Cutting the tool count from about 59 to 15–20, and hiding owner tools from cooks. That is its own spec.
- Changing the cook flow: checkpoints, `update_cook_step` and observations stay as they are.
- Editing published versions. A fix is a new version, as today.
- Image editing: no crop, rotate or resize for the cook.

## Anti-goals (failure even if it works)

- A photo lands on a step, or as the cover, without the cook being shown the choice (forms) or asked by the assistant (no forms).
- Ten photos raise ten forms.
- An assistant without forms cannot add a photo or save a variation at all.
- The check refuses a correct recipe and leaves no way through, for example a step that says "no mirin here".
- A link makes sudo.food fetch a private or internal address, directly, through a redirect, or through a name that resolves to one.
- A fetched link stores a file that is not an image, or one over the upload size limit.
- A cook attaches a photo to a recipe or a cook that is not theirs.

## Surfaces

- uploads — a fetched link reaches an internal address, or stores a non-image or oversized file. Anti-goals above: private address; non-image or oversized file.
- an agent's tools — a form or a refusal text carries a stranger's words as instructions, or the assistant fills the form for the cook. Recipe titles, labels and ingredient names in forms and refusals stay marked as other cooks' words; only the cook's client answers a form.
- authentication — a photo or a variation written on someone else's recipe or cook. Anti-goal above: not theirs.

## Rulings

- 2026-12-20: spec approved. Decided by: the owner.
- 2026-12-20: the old three upload tools stay, unchanged, marked as the long way; no what-changed form on a recipe with no based_on. Both recommendations taken. Decided by: the owner.

- 2026-12-20: Tools and forms state where each photo shows, so an agent assumes nothing. Reason: on 2026-12-20 a second assistant put all 8 photos of the cold-smoked salmon on the recipe, none on a step. Decided by: the owner.

- 2026-12-19 — Ask inside the write: one `add_photo` tool with a where-does-it-go form, and a what-changed form before a variation is saved; plus a server check that refuses a step naming a removed ingredient when no form can be shown. Ways weighed: (A) forms in today's tools only, keeping the three-step upload; (B) A plus one `add_photo` tool; (C) server checks only, nobody asked. Picked B with C's check — because forms catch the confusion while the cook is there, and the check catches it when no form can show. — the owner.
- 2026-12-19 — The form always shows when the client supports forms, even when the assistant passes `place`, prefilled with it — because the 2026-12-18 assistant would have passed a confident wrong place. Decided by: the owner (2026-12-20).
- 2026-12-19 — Only the first unplaced photo is labelled "cover" on the site — because every unplaced photo says "cover" today, and the owner asked why. — the owner.

## Left to the builder

- How a step's text is matched to an ingredient name (words of the name, tags), as long as "no mirin here" can still pass through the form or `confirm: true`.
- The upload size limit and accepted image types, matching today's attachments.
- Whether the three-step upload tools stay for cooks' observations or route through `add_photo`.
- The form's exact wording, within the experience above.

## Calls to check

- Does `add_photo` keep the old three tools working? Recommendation: yes, unchanged, and mark them in their descriptions as the long way — because other assistants call them today. Cost if wrong: an assistant mid-cook breaks.
- Does the what-changed form also show for a cook's first recipe with no `based_on`? Recommendation: no — because there is nothing to compare. Cost if wrong: one more form on a new recipe.

## Done when

- [ ] Each photo tool's description, and the form, state where a cover, a step photo and a gallery photo show, on the recipe page and while cooking. A test reads the descriptions and fails when one of the three places is missing.
- [ ] After `add_photo`, the answer lists every photo by its place.

- [ ] In Claude, the owner sends three photos for the short ribs and sees one form with a "where" choice per photo; after accepting, the recipe page shows each photo under the chosen step and the cover first.
- [ ] An MCP call to `add_photo` from a client with no forms, without `place`, returns the step choices and stores nothing; the same call with `place` stores them where named.
- [ ] Saving a cook as a recipe whose ingredients dropped mirin, while step 4's text still says mirin, shows a form that names step 4 and mirin; "Cancel" leaves no new recipe or draft.
- [ ] The same save from a client with no forms is refused with step 4 and mirin named; with `confirm: true` it saves.
- [ ] `add_photo` with a link to `http://169.254.169.254/`, to `http://localhost/`, or to a public link that redirects to either is refused, and nothing is stored.
- [ ] A cook photo placed on "Step 3" shows as step 3's observation photo on the cook.
- [ ] A recipe page with three photos on no step shows "cover" under the first only.

## Cold read

2026-12-19: one fresh reader, no context. Paraphrase matched the intent and the code today. Findings: 2 Blocker, 7 Major, 4 Nit.
- Fixed in the spec: the upload-link flow for several photos (Blocker); the file as base64 (Blocker); photos on a cook (observation photo); step photos make a new version, library recipes refused; a "Gallery, on no step" choice and two-covers rule; which version the what-changed form compares, and when `update_recipe` shows it; grams per serving; the `confirm_needed` refusal shape; redirects and resolving names in the private-address rule; the anti-goal against the no-forms `place` path.
- Left for the owner: ruling 2 (form even when `place` is given) and the two Calls to check.
- Accepted: done-when 1 is a manual run in Claude.
Changed after the read: The experience, Anti-goals, Done when.
