Spec: docs/specs/2026-12-19-classics-and-variations.md
Spec approved: 2026-12-19
Test command: pnpm check
Plan approved: 2026-12-19 by the owner
Next: builder:build

# Plan: the classics are authentic, and the owner's takes are the owner's variations

## File map

- `src/api/routes/recipes.ts` (change) — `POST /recipes` (create_recipe) takes `based_on`: the id of a published recipe.
- `src/api/routes/owner.ts` (change) — the owner credits a library recipe to the owner's own account.
- `src/mcp/*` (change) — the MCP tools mirror both (parity test).
- `scripts/gen-library.ts` (change) — a library recipe whose file differs from its current version gets a new published version.
- `scripts/seed-library-photos.ts` (change) — a library photo whose file left `library/photos/<recipe>/` leaves its recipe.
- `library/recipes/{carbonara,porchetta,calamari,doner}.json` (change) — the authentic recipes.
- `library/photos/{porchetta,calamari,doner}/` (delete) — the photos of the owner's takes leave the library.
- `library/SOURCES.md` (change) — a line per authentic recipe.
- `supabase/migrations/NNNN_*.sql` (create) — what the three changes need in the database.
- Tests: `tests/api-recipes*.test.ts`, `tests/owner.test.ts`, `tests/library*.test.ts`, `tests/mcp-parity.test.ts`, `supabase/tests/*.sql`.

## Tasks

### Task 1: a cook writes a variation from scratch

Surface: an agent's tools.

- **Test first:** hostile first: `based_on` naming a draft, a taken-down recipe and an unknown id is refused with 422 "based_on must name a published recipe" and saves nothing. Then: a cook's `create_recipe` with `based_on: "carbonara"` publishes (or drafts, as today) a recipe whose `based_on` reads `{id: "carbonara", title, version, written_by_cook}`, and `/recipes/carbonara`'s variations list it. MCP parity holds.
- **Do:** resolve `based_on` to the recipe's uuid and current version, and store `based_on_uuid`/`based_on_version` as the cook-replacement path does.
- **Commit:** `feat(recipes): a cook writes a variation of a recipe from scratch`

### Task 2: the owner credits a library recipe to themselves

Surface: ownership of records.

- **Test first:** hostile first: a cook (not the owner) calling it gets 403 and nothing changes; the owner calling it on a recipe that already has an author gets 409. Then: the owner calling it on a library recipe makes its author the owner and `written_by_cook` true; the address, versions and photos stay.
- **Do:** an owner-only route and MCP tool, next to `take_down_recipe`, that sets `author_id` to the caller only when the caller is the owner and the recipe has no author.
- **Commit:** `feat(owner): the owner credits a library recipe to their own account`

### Task 3: a changed library recipe file publishes a new version

- **Test first:** `tests/library-db.test.ts`: change a library recipe's file; after `pnpm gen:library` and the migration, the recipe has version n+1 with the file's body, published; version n is unchanged; a cook started on version n still reads version n; an unchanged file adds no version.
- **Do:** in `genLibrarySync`, for each recipe, insert a new published version when the file's body differs from the current version's body, as the photo seeder publishes step photos.
- **Commit:** `feat(library): a changed library recipe publishes a new version`

### Task 4: a library photo that leaves its folder leaves its recipe

- **Test first:** with `LIBRARY_PHOTOS` pointing at a folder, remove one file; the seeder removes that photo's attachment id from its recipe and from no other recipe; a second run changes nothing.
- **Commit:** `feat(library): a photo removed from the library leaves its recipe`

### Task 5: the four authentic recipes

- **Do:** write `carbonara`, `porchetta`, `calamari`, `doner` in `library/recipes/` from published sources (Roman carbonara; the Porchetta di Ariccia IGP specification; Italian fried squid; Turkish döner adapted to a home oven), each figure a source gives, the rest in `verify_fields`. Lines in `library/SOURCES.md`. Delete `library/photos/{porchetta,calamari,doner}` (git keeps them, and the owner's live takes keep their copies). Run `pnpm gen:library`.
- **Test:** the library tests (schema, sources, text guard); a test that the carbonara holds guanciale, pecorino, egg and black pepper, and no cream, garlic or parmigiano.
- **Commit:** `feat(library): carbonara, porchetta, calamari and doner are the authentic dishes`

### Task 6: review

Load `builder:review` with this plan, the spec and `pnpm check`.

### Task 7: after deploy, live data (the owner's account, through the tools)

Before the deploy, read and keep each classic's current version (`get_recipe_version`) and download its photos.
After the deploy:
1. For each classic, `create_recipe` with the kept content and `based_on` the classic, then `publish_recipe`; upload its kept photos to the variation, the cover first.
2. Credit `salmon` with Task 2's tool. The two polpettine already carry the owner as author: confirm each shows the owner's handle, and credit any that does not.
3. Delete the other session's private carbonara draft.
- **Done when:** every "Done when" line of the spec, checked on sudo.food.

## Lens findings

- Engineering: the owner's identity is only known at run time (`OWNER_EMAIL`), so crediting and the variations happen through the live tools, and no account id enters the repo (Tasks 2, 7).
- Architecture: one new owner tool and one new `create_recipe` field; both additive. The MCP slimming spec will fold the owner tool in later.
- Design: the variation lists and "Based on" lines already exist; no page change.

## Spec check

| Spec line | Task |
|---|---|
| carbonara page is Spaghetti alla Carbonara, no cream/garlic/parmigiano | Task 5 |
| carbonara lists the owner's variation, which says "Based on…" | Tasks 1, 7 |
| porchetta, calamari, doner the same; photos on the variations | Tasks 3, 4, 5, 7 |
| salmon and polpettine show the owner's handle | Tasks 2, 7 |
| a cook's `create_recipe` with `based_on`; a draft refused | Task 1 |
| a cook cannot credit a library recipe | Task 2 |
| SOURCES.md lines | Task 5 |
| Anti-goal: address changes | Tasks 3, 7 (ids kept) |
| Anti-goal: a cook loses a cook in progress | Task 3 |
| Anti-goal: credit to someone else | Task 2 |
| Anti-goal: not authentic | Task 5 |
| Anti-goal: owner identity in the repo | Tasks 2, 7 |

## Changes during build
