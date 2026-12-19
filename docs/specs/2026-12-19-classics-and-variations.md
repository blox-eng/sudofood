# A cook opens "carbonara" and gets the real Roman carbonara; the owner's beef-and-asparagus take is one click away, marked as the owner's variation

## Who, and the moment

A cook looks for carbonara on sudo.food, or asks an assistant for it. They expect the dish Romans cook: guanciale, Pecorino Romano, egg yolk, black pepper and pasta. Today `/recipes/carbonara` is the owner's own take, "Tagliatelle Carbonara with Beef Sirloin and Asparagus", with Parmigiano. Nothing says it is a take, and nothing says whose it is. Porchetta, calamari and doner have the same problem.

Evidence (the owner, 2026-12-19; the live API):
- The owner: "the main carbonara must be the original authentic Italian carbonara recipe; same principle with porchetta and the other recipes, and the current variations of these must be marked as variation by me."
- `carbonara`, `porchetta`, `calamari`, `doner` and `salmon` are library recipes from `library/recipes/`. They have no author. `update_recipe` refuses them ("No recipe of yours"), and an assistant could only save a private copy. The library sync inserts a recipe once and never changes it again.
- A recipe gets `based_on` (shown as "Based on <title>") only through a cook's replacements (`save_cook_as_recipe`). Nobody can write a variation from scratch.
- Porchetta's 5 photos, calamari's and doner's cover photos are pictures of the owner's takes. `scripts/seed-library-photos.ts` uploads them from `library/photos/<recipe>/` on each deploy, as files that belong to no user.
- The owner is known only at run time, by `OWNER_EMAIL`. A migration cannot know who the owner is.

## Why it matters

A cook who trusts "carbonara" and makes the beef version learns the wrong dish. A cook who knows the dish sees a page that calls a take the original, and trusts sudo.food less on every other recipe (estimated). The owner's takes also lose their credit: the page says nobody wrote them.

## The experience

1. `/recipes/carbonara` shows "Spaghetti alla Carbonara": guanciale, Pecorino Romano, egg yolks, black pepper, spaghetti (or rigatoni), salt for the water only, no cream, no garlic, no Parmigiano. The same address, the same id.
2. Under it, "Variations" lists "Tagliatelle Carbonara with Beef Sirloin and Asparagus · by the owner". Its page says "Based on Spaghetti alla Carbonara" and shows the owner's content as it is today.
3. The same for `porchetta` (Porchetta di Ariccia, the IGP way: a boned pork belly rolled with its loin, garlic, rosemary, wild fennel, salt and black pepper, roasted slow), `calamari` (calamari fritti: squid rings in flour, fried, with lemon) and `doner` (döner kebab, the Turkish way, for a home oven). The owner's takes keep their photos: porchetta's 5 photos, the calamari cover and the doner cover move to the take. The authentic page has no photo until the owner adds one.
4. `salmon`, `pork-polpettine-gorgonzola-cream` and `pork-polpettine-gorgonzola-broth-roux` are the owner's own dishes. They keep their address and content and show "by" and the owner's handle.
5. Any cook can write a variation of a published recipe from scratch, with an assistant: the new recipe is theirs and shows "Based on <title>".
6. Each authentic recipe names its sources in `library/SOURCES.md`, as the techniques do. A figure no source gives is in `verify_fields`.

Ways it goes wrong, and what the cook sees:
- A cook who started the beef carbonara (version 1) before the change keeps cooking version 1. Their cook page still shows the beef steps.
- `based_on` names a recipe that is not published, or a draft. The recipe is refused with "based_on must name a published recipe", and nothing is saved.

## Non-goals

- Baba ghanoush, bread, pizza dough, noodles, mac and cheese, smash burger and the other recipes. They stay as they are (the owner, 2026-12-19).
- New photos of the authentic dishes.
- A page or tool to manage variations beyond what exists.
- Changing how a cook's replacements make a variation.

## Anti-goals (failure even if it works)

- A recipe's address changes, or an old link to `/recipes/carbonara` breaks.
- A cook loses a cook in progress, or a cook's history shows steps that changed under them.
- A cook can credit a recipe to someone else, or claim a library recipe as theirs. Only the owner credits a library recipe, and only to the owner.
- An "authentic" recipe that is not: cream, garlic or Parmigiano in the carbonara; a figure with no source and no `verify` mark.
- The owner's account id, email or handle lands in the public repository.

## Surfaces

- An agent's tools: `create_recipe` gains `based_on`, and the owner gains a way to credit a library recipe. Harm: a cook credits a recipe to another account, or takes over a library recipe. Anti-goal above.
- Ownership of records: recipes and photos change owner. Harm: photos or a recipe move to the wrong account. Anti-goal above.
- No other sensitive surface touched. Checked: authentication, money, secrets, webhooks, personal data (a handle shows as today).

## Rulings

- 2026-12-19 — The four classics are carbonara, porchetta, calamari and doner; salmon and both polpettine are the owner's own dishes; the other recipes stay. — the owner.
- 2026-12-19 — Each classic keeps its address and becomes the authentic recipe; the current content becomes the owner's variation, based on it. — the owner.
- 2026-12-19 — The ways were: A, a code change (variations written directly, library file changes publish new versions, an owner-only credit) and then the content; B, edit the production database with the service key. Pick: A. — because B skips the version history and the review, and leaves nothing a fresh database can repeat. — the owner (via the agreed plan).
- 2026-12-19 — The other session's private carbonara draft (guanciale and Pecorino, with beef and asparagus) is deleted. It is neither the original nor the owner's take. — the owner, with the spec.
- 2026-12-19: spec approved. Decided by: the owner.

## Left to the builder

- How a library file change publishes a new version (the photo seeder already publishes versions for step photos; reuse its way).
- How the owner credits a library recipe at run time, and how the four photo sets move to the variations, without the owner's identity in the repository.
- The variations' ids (for example `carbonara-beef-asparagus`).
- The exact authentic quantities, from the sources.

## Calls to check

- The variations are made through the live tools after deploy, so they belong to the owner's account and need no account id in the repository. Recommendation: yes. Reason: the owner is known only at run time. Cost if wrong: a fresh database has the authentic recipes but not the owner's takes; that is right, because the takes are the owner's data, not the library's.

## Done when

- `/recipes/carbonara` shows Spaghetti alla Carbonara with guanciale, Pecorino Romano, egg yolks and black pepper, and no cream, garlic or Parmigiano.
- `/recipes/carbonara` lists the beef-and-asparagus variation "by" and the owner's handle, and that page says "Based on Spaghetti alla Carbonara" and holds today's content.
- The same holds for porchetta, calamari and doner; porchetta's 5 photos, the calamari cover and the doner cover show on the variations, not the authentic pages.
- `salmon` and both polpettine show "by" and the owner's handle at their current addresses.
- With a cook's account, `create_recipe` with `based_on: "carbonara"` makes a recipe that shows "Based on Spaghetti alla Carbonara"; the same call as a cook with `based_on` a draft is refused and saves nothing.
- A cook's attempt to credit a library recipe to themselves is refused.
- `library/SOURCES.md` has a line for each authentic recipe.

## Cold read

Not cold-read: the owner agreed the split and the way in conversation the same day; the plan's review covers the code.
