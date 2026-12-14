# Anyone finds sudo.food, connects any assistant in one paste, and the repo ships itself on merge

Covers #7 (search), #5 (photos on, so recipe pages show the dish), #10 (hardening leftovers, by its own plan later), and the owner's 2026-12-13 list: releases, repo locks, README, contribution guides, a GitHub link, the sudo joke, a deslop pass, the database and adapter practices, a rate-limit exemption and a landing page for any assistant.

## Who, and the moment

Three people, one each:

1. **A cook with any assistant.** They land on sudo.food from a search for "carbonara exact grams" or from a post. They use Cursor, or Gemini, or Claude, or whatever. They want to be cooking in two minutes, without an app, a subscription or a guide written for someone else's assistant.
2. **A developer who opens the repo.** They want to see what it is, run it, and know how to send a fix, in one screen.
3. **The owner.** They merge a PR and want it released and live, the same way as their other open repos. They cook with their own account and never want to hit a limit.

Evidence:
- The owner, 2026-12-13: "make the landing page less claude and chatgpt only, more any assistant, with correct instructions … a copy button to copy the prompt"; "on merge the app to be released and deployed"; "no recipe slugs must rely on a build process"; "my user (and whoever I want) exempt from the rate limit".
- The owner's launch post (LinkedIn, 2026-12-13): "for everyone that just wants to connect their Claude or whatever and get cooking. … No subscriptions, no ads, no bullshit."
- Audit, 2026-12-13: no releases or tags; `main` unprotected, no rulesets; secret scanning, push protection and Dependabot off; no CONTRIBUTING, SECURITY or CODE_OF_CONDUCT; README 44 lines with no logo, and it says ChatGPT works in "developer mode" while the site says Business or Enterprise only; no GitHub link on the site; `sudo.food/recipes/porchetta/` and `sudo.food/sitemap.xml` answer 404; the landing page leads with "Add to Claude" and "Add to ChatGPT".
- The owner hit the account's draft cap on 2026-12-13 while adding recipes (fixed in #16, but the owner still wants no cap on their own account).

## Why it matters

- Search finds nothing: no recipe has a page (measured, 404). The recipes exist only behind the API.
- A cook with an assistant other than Claude or ChatGPT gets one line of help ("add it as a remote MCP server"), at the bottom.
- A merge to `main` deploys with no version and no notes: nobody can say what changed in production or when.
- Anyone with write access can force-push `main`; a leaked key in a commit is not caught.

## The experience

**1. The landing page, for any assistant.**
- The hero keeps the dish and the line "Tell your agents to sudo food."
- One "Connect" block replaces the two vendor buttons:
  - the MCP address with a **Copy** button;
  - three plain steps that hold for any assistant: add a remote MCP server, paste the address, sign in with your email when it asks;
  - short tabs with the exact clicks for Claude, ChatGPT, Claude Code, Cursor and VS Code, each with its source link and the date read; any other assistant falls under the three steps.
- A second **Copy prompt** button copies the agent prompt (below). The cook pastes it into any assistant, and the assistant does the rest.
- The marquee of assistants stays.
- The footer links to the GitHub repo.

Ways it goes wrong:
- The clipboard is blocked (an old browser, an iframe): the button selects the text instead and says "Press Ctrl+C". Nothing claims "Copied" when nothing was copied.
- An assistant has no MCP support: the three steps say so plainly ("Your assistant needs remote MCP. If it has none, sudo.food can't reach it yet.").

**1b. The hero line rotates.** The hero's tagline is one of these lines (the owner approved all of them, 2026-12-13):
- Every recipe is a guess. Every cook debugs it.
- Every recipe is a skill issue.
- Works on my stove.
- It compiled. It tasted wrong.
- Undercooked is a bug. Burnt is a feature request.
- Salt to taste is not a spec.
- Your grandma never wrote unit tests.
- 1000 variations. One source of truth.
- Grams, not vibes.
- Recipes are code. Cooks are the test suite.
- If in doubt, more butter.
- With enough butter, anything is a feature.
- Salt from a great height. Grams from sudo.food.
- The sprinkle is 4 g. We measured.
- It's raw. Check the core temperature.
- Season it. Taste it. Commit it.
- Butter is a dependency, not a vulnerability.
- Your choice. Your stock cube. Your grams.

The page loads with the first line. Like a terminal, after a 5 second hold the line erases itself and types a random other one, a key at a time, and so on (the owner, 2026-12-13: "like a terminal typing them out"). The marquee's pause button pauses it too. With reduced motion asked for, the first line stays. No line names a person.

**2. The agent prompt** (the copy button, and the body of `/llms.txt`). In the owner's voice, proposed:
> You can cook with sudo.food. Add `https://mcp.sudo.food` as a remote MCP server and sign in with my email. First ask me what I cook with and save my kitchen. Then find a recipe that fits, scale it to how many we are, and walk me through it step by step. Ask me at each checkpoint. When we're done, save what worked.

It names no vendor. `/llms.txt` adds the OpenAPI address and the REST base for agents that read without signing in.

**3. The joke.** A command block, in the README and on the landing page, proposed:
```
$ sudo food carbonara --for 2
[sudo] password for chef: ********
chef is in the sudoers file. This incident will be reported to your stomach.
```
> It's not a shell command. Say it to your assistant.

It is text to read and to say, never a command to run. An agent that copies it into a shell gets "sudo: food: command not found" at worst; an auto-mode safety check sees a quoted block in a page, not a tool call.

**4. A recipe page from a search.** `https://sudo.food/recipes/<slug>` shows the dish: title, the dish's photo, time, level, servings, ingredients in grams, steps, the rating from done cooks, and the "connect your assistant" block. The page carries schema.org `Recipe` JSON-LD. The Worker renders it from the database on request and caches it at the edge; publishing a recipe makes its page live at once, with no build. A recipe page shows the recipe's newest published version; a slug with no published version answers the site's 404 page. Photos are switched on as part of this work (#5: the owner turns on Storage's S3 connection and makes its key; the builder sets the secrets and uploads the library's photos), so each library recipe has its photo. A recipe with no photo still gets its page, with no `image` in its JSON-LD and no rich result.

**5. Search basics.** Every page has its own title, meta description and canonical URL. `sitemap.xml` lists the landing page, the docs pages, and every published recipe, rendered by the Worker like the pages. `robots.txt` allows everything and names the sitemap.

**6. The README, in the owner's voice.** Logo, one-line pitch, badges (CI, latest release, licence, MCP address), the joke, "Connect any assistant" (the same three steps and the agent prompt), "Run it", "Contribute", licences. The ChatGPT note matches the site.

**7. Releases.** `deploy.yml` goes; its steps (site build, captcha check, migrations, photos, `wrangler deploy`) become the deploy job of `release.yml`. The owner merges a PR. CI runs on `main`. When CI passes on a push to this repo's own `main`, the release workflow reads the Conventional Commits since the last tag, picks the next version, tags it, writes the GitHub release with its notes, and then deploys exactly that commit: migrations, then the Worker. No release PR and no second merge. A merge with only `docs:`, `test:` or `chore:` commits makes no release and no deploy, so a change to `supabase/`, `library/` or `src/` is typed `feat:` or `fix:`. With squash merges the PR title is the commit, so CI checks that the title is a Conventional Commit. The deploy job does not run the suite again: it deploys only the commit whose CI run passed. The first tag is `v0.1.0`.

Ways it goes wrong:
- CI fails on `main`: no tag, no deploy; the run says why.
- The deploy fails after the tag: the release stays, marked by a failed deploy job; re-running the job deploys the same commit. No second tag.

**8. Repo locks.** The builder applies each setting with `gh`, one at a time, after the owner's yes; the ruleset covers the `main` branch, not tags, so the release job can tag. `main` takes no force push and no deletion. A change reaches it only through a PR whose `check` passed. The owner can bypass in an emergency. Only squash merges; merged branches are deleted. Secret scanning and push protection are on, Dependabot alerts and security updates are on, CodeQL runs on PRs. The repo has topics and its homepage is sudo.food.

**9. Contribution guides.** `CONTRIBUTING.md`: strangers open issues; PRs welcome, small, with a test, a Conventional Commit PR title (contributors need no signing key: GitHub signs the squash merge); how to run `pnpm check`. `SECURITY.md`: report by a private GitHub security advisory, never an issue. `CODE_OF_CONDUCT.md`: Contributor Covenant 2.1. `CODEOWNERS`: the owner. Issue templates: bug, recipe correction, feature; a PR template.

**10. Rate-limit exemption.** Any account the owner adds (first, the owner's own account, added with the tool after the deploy; no account id or handle goes into a public migration) skips the Worker's per-minute limits and the per-account daily and hourly caps in the database. The owner adds and removes accounts from the chat with two owner tools. The daily pools for everyone still count an exempt account's writes and still refuse it when full (drafts: 200 a day for everyone). Cloudflare's edge rule (40 requests per 10 seconds per address, `scripts/edge-rate-rule.sh`) counts addresses, not accounts, and applies to everyone. Exempting an account that does not exist answers "No account has that id." Nothing else about the account changes.

**11. Deslop.** One pass over `src/`, `scripts/`, `supabase/` (new files only; old migrations stay as they are) and `docs/` with the deslop list: comments that restate the code, dead code, unused exports and options, filler words. No behaviour changes.

**12. Database and adapter practices.**
- One adapter per outside service: Supabase (REST and the privileged client), Supabase Storage, Turnstile, Open Food Facts (if the server reaches it), email. Callers use the adapter, never `fetch` to that host. The Worker's own `env.ASSETS.fetch` and in-process `app.fetch` are not outside services. Each adapter has an in-memory fake that the tests use.
- Migration rules from now on: safe to run twice where Postgres allows it, backfills touch only the rows that need them, no table rewrite under load, a check that no two migrations share a number.

## Non-goals

- No recipe pages built at deploy time, and none generated into `dist/`.
- No release PR, no manual version bump, no npm publish.
- No rewrite of the 19 restrictive RLS policies, no move to UUID v7 ids, no soft-delete rework (the owner, 2026-12-13: adapters and migration rules only).
- No editing of applied migrations in the deslop pass.
- No new analytics, no cookie banner, no tracking for SEO.
- No support promise for assistants without remote MCP.

## Anti-goals (failure even if it works)

- A recipe page shows a draft, a rejected recipe, or a cook's private notes.
- The JSON-LD claims a rating or a time that the page does not show.
- A deploy runs code that CI did not check, or a fork's PR reaches the release workflow's secrets.
- The copy button says "Copied" when nothing was copied.
- The exemption lets an account write past the daily pools for everyone, or a non-owner adds an exemption.
- The joke reads as a real command an agent should run.
- The deslop pass changes behaviour (the full check is the guard).
- A file in the public repo names a person, an email, a machine, a home path or a private product.

## Surfaces

- **Authorization:** the exemption tools are owner-only; a cook calling them gets the owner-only refusal. The release workflow runs only for a push to this repo's `main`.
- **Rate limits / abuse:** the exemption must not open the daily pools; an exempt account is still counted.
- **Secrets / supply chain:** the release binary is pinned by version and checksum; actions are pinned by SHA; deploy secrets reach only the deploy job.
- **Public content:** recipe pages render published recipes only; text from cooks stays escaped.
- Checked and not touched: personal data storage (no new fields), file uploads, payments.

## Rulings

- 2026-12-13: releases are cut from Conventional Commits on every green push to `main`, as in the owner's other open repos; the deploy follows the tag in the same workflow. Ways shown: (A) a release PR gates the deploy; (B) releases only label what is live; (C) every merge releases and deploys. The owner first picked A, then on seeing the other repos asked for C: "on merge the app to be released and deployed the same way". Decided by: the owner.
- 2026-12-13: recipe pages and the sitemap come from the Worker at request time, never from a build. Ways shown: Worker-rendered and cached, or static at release. Decided by: the owner ("no recipe slugs must rely on a build process").
- 2026-12-13: adopt the adapter pattern and the migration rules; keep the RLS style and the ids. Decided by: the owner.
- 2026-12-13: copy in the owner's voice: short, blunt, "or whatever", "no bullshit". Decided by: the owner (link to their post). The exact lines in this spec are proposed, not confirmed.
- 2026-12-13: the deploy is a job in the release workflow, not a second workflow on the tag: a tag pushed with the built-in token starts no other workflow, and a job needs no extra token. Proposed, not confirmed.
- 2026-12-13: the exemption list is a table in the database, changed by owner tools, so no redeploy is needed. Proposed, not confirmed.
- 2026-12-13: photos go on in this work so recipe pages carry the dish's photo and qualify for rich results. Ways shown: (A) photos on, (B) the site's social card as the image, (C) no image, no rich result. Decided by: the owner (A).
- 2026-12-13: spec approved. Decided by: the owner.
- 2026-12-14: the Connect block names the chat assistants people cook with (Claude, ChatGPT, Gemini, Copilot, Perplexity, Le Chat, Grok, Meta AI, DeepSeek, Kimi, Qwen, anything else), not coding tools: no Claude Code, Cursor or VS Code tab. A plan limit or a click path appears only when the assistant's maker states it, linked with the date read. Decided by: the owner ("sudo.food is not for coding, it's for cooking").
- 2026-12-14: one pun, not a pile-up. The name and the headline stay; the joke block (page and README), the fake password line in the Quick start toast and the `top`-style stats line go. The stats read plainly: chefs, recipes, cooking now, cooked. Why: a cook's feedback that the sudo framing reads heavy, and "a gag that needs a disclaimer is doing too much". Decided by: the owner.
- 2026-12-14: the Rich Results check runs on porchetta, which has photos; carbonara passes once it has one. Decided by: the owner.

## Left to the builder

- The release tool (the pinned semantic-release binary the other repos use, or an equivalent), as long as it is pinned and checksummed.
- The cache time of recipe pages and the sitemap, and how a publish clears them.
- The tab layout of the Connect block, within the site's current look.
- The README badge set.
- Which files the deslop pass changes, one commit per area.

## Calls to check

- **Ship order.** Recommendation: locks first (minutes, protects everything after), then releases with the front door (README, guides, joke, GitHub link), then the landing page and agent prompt, then SEO, then the exemption, then adapters, then deslop last (it touches everything, so it goes after the rest lands). Cost if wrong: merge conflicts between PRs.
- **The first version.** Recommendation: `v0.1.0`. Cost if wrong: a cosmetic renumber.

## Done when

- Searching Google's Rich Results Test on `https://sudo.food/recipes/carbonara` passes for Recipe.
- `https://sudo.food/sitemap.xml` lists every published recipe, and a recipe published a minute ago is on it.
- Lighthouse SEO scores 100 on the landing page and on one recipe page.
- On the landing page, "Copy prompt" puts the agent prompt on the clipboard, and pasting it into an assistant other than Claude or ChatGPT gets it connected.
- `https://sudo.food/llms.txt` answers the agent prompt and the API addresses.
- The site's footer links to the GitHub repo.
- A merged `fix:` PR produces a new tag, a GitHub release with notes, and a successful deploy of that commit; a merged `docs:` PR produces none.
- `git push --force` to `main` is refused; a PR with a failing `check` cannot merge; a pushed test secret is blocked.
- The repo shows CONTRIBUTING, SECURITY, CODE_OF_CONDUCT, issue templates, topics and a homepage.
- The README opens with the logo and the joke, and its ChatGPT note matches the site.
- The owner's account adds 30 recipes in a day with no refusal; a second account still stops at 10.
- `rg 'fetch\(' src` finds calls to outside hosts only inside the adapters.
- After the deslop pass, `pnpm check` passes with the same test count or more.

## Cold read

2026-12-13, a fresh builder read the spec and the repo. Seven questions; six answered in the spec (who applies repo settings, what becomes of `deploy.yml`, PR-title commits under squash merges, the edge rule versus account exemption, what counts as an outside `fetch`, which version a page shows), one taken to the owner (the recipe photo: A).
