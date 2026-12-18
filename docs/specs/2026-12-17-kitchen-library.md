# A cook braises, cures, proofs or cooks sous vide with sudo.food, and each step tells them what done looks like, what went wrong and how to fix it

## Who, and the moment

A home cook stands at the stove with an assistant on the counter. They are partway through a recipe, or a variation another cook forked. The step says "braise 2 h" or "bring the bath to 63 °C". The cook asks "how do I know it's done?" or "it's tough, what now?". The assistant answers from the step's technique: its principle, its parameters and its failure modes. When the recipe needs a tool the kitchen lacks, the assistant warns before the cook starts.

Evidence, from the live API (2026-12-17):
- 21 techniques exist. Braise, poach, blanch, steam, confit, cure, smoke, ferment, reduce, deglaze, temper, caramelize, proof, knead and bake are missing.
- 27 pieces of equipment exist. A scale, an immersion circulator, a vacuum sealer, a blender, a stand mixer, a Dutch oven, a wok and a pressure cooker are missing.
- `sous-vide` was made live through MCP. It is not in `library/`. Its `needs` is empty, so a kitchen with no way to hold a water bath gets no warning.
- `pnpm gen` rewrites migration `0014_starter_library.sql` from `library/`. Production applied 0014 once and never runs it again. A new file in `library/` reaches a local database and never reaches sudo.food.

## Why it matters

A recipe step that names a technique sudo.food does not know gets no guidance. The cook gets no checkpoint, no failure fix and no kitchen-fit warning. The assistant then makes up the guidance, or says nothing (estimated: each step with a technique outside the 21).

Every recipe and every fork reads the same entry. One good entry improves each recipe that uses the technique, now and later.

## The experience

1. The cook asks the assistant for a recipe. `list_recipes` says whether it fits their kitchen. A recipe with a sous-vide step tells a kitchen with no circulator: missing "a way to hold water at an exact temperature". When the kitchen has a meat thermometer, the step fits. The thermometer and the pot, which every kitchen holds, hold the bath by hand. When the step lists a circulator, the fit shows it as a swap: "Sous vide needs a way to hold water at an exact temperature, and the meat thermometer gives it."
2. At each step, the assistant reads the technique: what it does and why, each parameter with its unit and its usual range (braise 2–3 h, brine 5–8 %, agar 0.5–1 %), and how done looks.
3. When the cook says "it's tough" or "it split", the assistant matches the symptom to a failure mode. It gives the cause and the fix in one or two sentences.
4. A technique with any figure that has no published source carries `verify: true` on the whole entry. The assistant gives its figures as estimates.

Ways it goes wrong, and what the cook sees:
- A symptom matches no failure mode. The assistant says sudo.food has no fix for that symptom, and gives its own advice as its own.
- A recipe names a technique id that does not exist. The library check refuses it before deploy, so no cook meets it.

## Non-goals

- New entries in `/standards` (safe core temperatures per food), doneness tables per cut, and baker's percentages per bread. That is the next piece of work. A technique's own parameter range, such as a brine's salt percentage, is in scope.
- New ingredients, and new conversions or household units ("stick"). These are later work.
- Photos or videos on techniques.
- New recipes that use the new techniques.
- Changes to the fit logic or to the MCP tools. A change to the API's shape that breaks a client. The one schema change is the additive parameter one in Rulings.
- Technique pages on the site. The site has none today.

## Anti-goals (failure even if it works)

- A fix or a parameter tells a cook to do something unsafe, for example a confit, cure, ferment or low-temperature hold with a figure that lets pathogens survive, or curing salt by eye.
- A cook who cooked a recipe yesterday is told today that it does not fit, when nothing in their kitchen changed. The one intended change: a sous-vide step now needs a way to hold a water bath.
- A change in `library/` passes every test and never reaches sudo.food.
- An edit made live through MCP is lost in silence when the library overwrites the row.
- Library text reads as an instruction to the assistant.

## Surfaces

- An agent's tools: library text reaches assistants through `list_techniques`, `get_technique` and `list_equipment`. The harm is text that an assistant follows as an instruction. Its anti-goal is above.
- CI: a change to how the library reaches the hosted database can touch `release.yml` and its database secret. The harm is a deploy step that prints or widens the secret. That anti-goal is "a change in `library/` … never reaches sudo.food", plus no new secret use.
- No other sensitive surface is touched. Checked: authentication, money, uploads, webhooks, secrets beyond CI, and personal data.

## Rulings

- 2026-12-17 — No new GitHub issue; this is library data — because the schema already holds techniques, equipment and capabilities. — the owner.
- 2026-12-17 — The ways were: A, files in `library/` plus a migration; B, seed live through MCP; C, both, with a sync script. Pick: A. — because the open repo becomes the one source of the catalog, and the generator's schema check stops a broken entry before a cook meets it. — the owner.
- 2026-12-17 — Standards and ingredients are separate, later work. — the owner.
- 2026-12-17 — Scope: the 25 techniques and the 19 pieces of equipment named in "Done when", and the capabilities they need. `sous-vide` moves into `library/` with the same id. Existing entries change only where "Done when" says so. — proposed, not confirmed.
- 2026-12-17 — A technique parameter can carry more units (°C, min, h, %, g, ml, bar) and an optional usual range (min and max). The change is additive: each existing parameter stays valid, and each client that reads today's fields reads them unchanged. — because a time, a percentage or a ratio cannot be written today (`techniqueSchema`: `unit` is only °C). Without it, the modern-cuisine figures go into prose, where nothing checks them. — proposed, not confirmed.
- 2026-12-17 — The hand-held water bath is a capability that the circulator and the meat thermometer both give, with the pot that every kitchen holds. — because the fit logic matches capabilities one by one and is out of scope. A kitchen with only basic equipment still lacks it. — proposed, not confirmed.
- 2026-12-17 — Each failure mode and each parameter range cites a published source in the pull request. An entry with any unsourced figure carries `verify: true`. A technique whose safety figure has no source (cure, confit, ferment, smoke, a low-temperature hold) does not ship in this work. — because a cook acts on it at the stove. — proposed, not confirmed.
- 2026-12-17: spec approved, with the proposed rulings, the recommendations under Calls to check, and the second read's recommendations. Decided by: the owner.

## Left to the builder

- How the library reaches the hosted database, through migrations that `supabase db push` applies. The rules:
  - An applied migration never changes again. `pnpm gen` stops rewriting 0014.
  - Each later change in `library/` reaches sudo.food on the next release, with no hand step.
  - Library changes use a commit type that makes a release, so they deploy.
  - A test fails when `library/` and the local database, built by `supabase db reset` from the committed migrations, disagree.
  - The deploy gets no new secret.
- How a library row and a live edit to the same row meet. The library wins: rows are inserted or updated, and the live `uuid` stays. Before the merge, the builder reads the live rows through the public API and lists in the pull request each one the deploy changes.
- Which capabilities exist, and which equipment gives each. Each new technique whose result depends on a tool needs a capability for it. The pull request lists the new ids.
- `heats` on each new technique. It is true when its steps heat food: confit is true; proof, cure and vacuum-seal are false.
- The exact wording of each principle, symptom, cause and fix, in the style of the existing entries: plain, short and present tense, written to the cook. A name or a symptom has no `<` or `>`: write "below 60 °C".
- Which equipment gives which capability, and which equipment counts as `basic`.

## Calls to check

- Is a by-hand water bath good enough for every sous-vide recipe, including long holds? Recommendation: yes for now, and the sous-vide technique's failure modes cover drift ("the bath cooled": the fix is to check every 10 minutes). — because cooks do this, and the two live sous-vide recipes are short holds. Cost if wrong: a long hold is advised without steady heat. The standards work can then add a time limit.
- Modernist techniques (gel, spherify, foam) need hydrocolloid ratios to be useful. Ship them now, or wait for the standards work? Recommendation: ship now, with sourced ratio ranges as parameters. — because the techniques are what cooks name, and a range from a published source helps today. Cost if wrong: a cook gets a ratio that the standards work changes later.

## Done when

- [ ] `GET api.sudo.food/techniques?limit=100` lists braise, poach, blanch, steam, confit, cure, smoke, ferment, reduce, deglaze, temper, caramelize, proof, knead, laminate, bake, stir-fry, griddle, pressure-cook, dehydrate, brine, vacuum-seal, gel, spherify and foam. Each has a principle, its parameters with units and usual ranges, and at least two failure modes. A technique left out by the safety ruling is listed in the pull request, with the reason.
- [ ] `GET api.sudo.food/equipment?limit=100` also lists `kitchen-scale`, `precision-scale`, `immersion-circulator`, `vacuum-sealer`, `blender`, `stand-mixer`, `food-processor`, `pressure-cooker`, `dutch-oven`, `wok`, `steamer`, `sheet-pan`, `smoker`, `dehydrator`, `blowtorch`, `cream-siphon`, `proofing-basket`, `bench-scraper` and `baking-steel`. The existing `meat-thermometer` is the probe.
- [ ] `GET api.sudo.food/techniques/sous-vide` names a capability in `needs`. With an assistant, `list_recipes` for a kitchen with only a pot and a frying pan says `sous-vide-hollandaise` is missing that capability. For a kitchen that adds `meat-thermometer`, it fits.
- [ ] For each published recipe, read through the public API, and four kitchens (basic only; plus a frying pan; plus an oven and a meat thermometer; everything), the fit before and after is the same, except for the sous-vide steps. The pull request shows the table.
- [ ] Adding one technique file to `library/` and merging it puts that technique on the live API after the deploy, with no hand step.
- [ ] The pull request has a source for each figure, or the entry carries `verify: true`. Each shipped cure, confit, ferment, smoke and low-temperature figure has a source.
- [ ] A reviewer reads every new entry, and no text in it speaks to the assistant instead of the cook.

## Cold read

First read (2026-12-17, fresh agent): paraphrase matched. 1 blocker, 9 major and 9 nits. Fixed: the parameter units and ranges (now an additive schema ruling for the owner), `verify` per entry, standards and parameter ranges told apart, the release commit type, the live-row check through the public API with no secret, the hand-held bath as a capability, the equipment ids, a runnable fit check, the capability list left to the builder, the mechanism rules, `heats`, the `<` rule and the instruction-text check. Declined: "at least two failure modes" stays for new entries only (nit). The "estimated" cost has no figure (nit).

Second read (2026-12-17, fresh agent): paraphrase matched. 1 blocker, 7 major, 5 nits. Not fixed, by the cold-read rule. Answers:
- Blocker, the hand-held bath and the pot: contest. The ruling gives the capability to `immersion-circulator` and `meat-thermometer` only. `pot` does not change. "With the pot" explains how the cook holds the bath by hand.
- Major, the thermometer gains a capability: for the owner. Recommendation: allowed. It is the one existing equipment change, together with the `sous-vide` `needs`.
- Major, uuid and the conflict key: for the owner. Recommendation: the plan settles it. The conflict key is `id`, every library column is overwritten, and `uuid` and timestamps are kept.
- Major, `basic` and new `needs` on existing techniques: for the owner. Recommendation: no new equipment is `basic`, and no existing technique gains a need, except `sous-vide`.
- Major, the "before" state of the fit check: for the owner. Recommendation: before is the live API on the day of the pull request, and after is the branch's library.
- Major, the parameter schema: for the owner. Recommendation: the plan names the migration and the check constraint. `min` must be at most `max`. MCP output gains the two optional fields only.
- Major, the "no hand step" check before the merge and the publish trigger: for the owner. Recommendation: the library-versus-database test becomes a done-when line, and migrations write rows the way 0014 does.
- Major, safety versus `verify`: for the owner. Recommendation: the safety figures are a cure's salt or nitrite amount, any hold below 60 °C, a ferment's salt or acidity, and a confit's or smoke's time and temperature. Without a source for one of these, the technique stays out.
- Nits: declined. Calls and proposed rulings are settled by the owner's approval. The judgment checks stay as review checks.
