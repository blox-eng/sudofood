# A cook connects sudo.food to their assistant with an email link, and the owner runs the cookbook from the same chat

## Who, and the moment

Two people, one door: mcp.sudo.food.

- **A cook** stands in the kitchen with Claude or ChatGPT open. They add the sudo.food connector. They expect one email, one click, and then every tool works: kitchen, cook, checkpoints.
- **The owner** is the same kind of account, with one difference: their email is `OWNER_EMAIL`. From the same chat they publish or reject drafts, handle reports and ask who cooked what.

Evidence: the owner's words, 2026-12-10: "it will be my own cookbook. I want as admin to be able through MCP to manage everything", "every user through mcp must provide email, one time link gets registered", "so we can find out who how when". The live probe of 2026-12-10: an unauthenticated connect gets 200, so Claude never offers sign-in, and every kitchen and cook tool then fails.

## Why it matters

- Today a cook who connects from claude.ai cannot cook at all (measured: the live probe above). The connector works for reads only.
- Today the owner reviews drafts and reports only on the /admin web page, behind Cloudflare Access. A recipe fixed in the chat waits until the owner opens a laptop.
- Today no record says who cooked what, or when. Workers Logs on the free plan keeps 3 days (Cloudflare's documented limit).

## The experience

**A cook connects.**
1. The cook adds `https://mcp.sudo.food` in Claude or ChatGPT. The assistant opens sudo.food's sign-in page.
2. The page asks for an email, behind Turnstile as today. The cook types it. The page remembers the approval page in a short cookie ("pending", path `/auth`, httpOnly, 1 hour, same-site only) and says: "Check your email. Open the link, or type the 6-digit code here. Both work once, for 1 hour." The page keeps a code field.
3. The email holds one link and, under it, the 6-digit code. They are one Supabase token: whichever is used first signs in, and the other stops working. `otp_expiry` becomes 3600 for both.
4. The link opens `/auth/link`. Opening it signs nobody in, so a mail scanner that fetches it changes nothing. The page has one button, "Sign in to sudo.food", only in the browser where the sign-in started. Pressing it verifies the token (Supabase `verifyOtp` with the token hash), writes the session cookie and sends the cook to the pending page, else to their account page. A new email makes a new account; the account then needs a handle, as today.
5. The approval page shows today's text and Approve and Deny. The cook approves. The assistant says it is connected.

Passkeys stay as an optional faster way back in. No password exists anywhere.

Ways it goes wrong:
- The link opens in another browser or on another device than the one where the sign-in started. The button appears only in the browser where the sign-in started: the sign-in page binds the link to it with a cookie (a random nonce and an HMAC of the email). Elsewhere `/auth/link` shows no button and says: "Signing in for Claude or ChatGPT, or on another device? Type the code from the same email in the window where you started." Another device uses the code.
- Someone sends a cook a link to their own account. Pressing it in the cook's browser signs nobody in: "This link belongs to a sign-in started elsewhere. Type the code from your own email where you started."
- The link was used or expired: "This link was used or is older than 1 hour. Send a new one." with the email field.
- Too many emails to one address: "Too many links sent to this email. Try again in a few minutes."
- Sign-in is down: "Sign-in is unavailable right now. Reading recipes still works on sudo.food."
- Sign-in is down during a cook: reads pass with a token checked against the cached keys. Cook and owner calls need the liveness check, as today, and answer 503 with `Retry-After: 60` and today's "Sign-in is unavailable; reading still works." Without usable keys every MCP request answers that 503.
- A request with an `Origin` header other than `https://claude.ai`, `https://claude.com`, `https://chatgpt.com`, the site's origin, or `http://localhost` / `http://127.0.0.1` on any port answers 403. A request with no `Origin` passes (assistants call from their servers).
- Any request to mcp.sudo.food without a valid sign-in answers 401 with the metadata link, so the assistant starts sign-in again. The tool error uses today's words: "That sign-in is not valid… Sign in again." (`signInInvalid`).

**Someone without an account** searches and reads recipes on sudo.food and api.sudo.food. mcp.sudo.food asks them to sign in. Floods stop at the edge (see Rulings).

**The owner** signs in the same way. The owner tools are REST routes under `/v1/admin/…` marked `x-access: "owner"`, built on the functions in `src/api/routes/admin.ts`. The MCP server is built for each request (plan Task 3), so it lists them only when the verified token's email equals `OWNER_EMAIL`; the route checks it again on every call. The /admin web page behind Cloudflare Access stays as it is.
- `list_drafts` returns each draft with what publishing needs: kind, id, version, slug, sha256. `publish_draft` and `reject_draft` take those.
- `list_reports`, `hide_cook`, `remove_cook` (by cook id). `remove_cook` is marked destructive, and the assistant asks before it runs.
- `list_activity`: handle, account id, tool, time, outcome, duration; filtered by handle, tool or time; newest first.
A cook who calls an owner tool by name, or the REST route, gets 403: "Only sudo.food's owner can do this."

## Non-goals

- Telemetry, analytics or PostHog. That is a later round.
- The waiting room. That is a later round, when `list_activity` shows crowding.
- Anonymous MCP. People without an account read on the website and the REST API.
- Passwords of any kind.
- A second admin, or roles beyond owner and cook.
- Editing a published recipe directly. The owner sends a draft and publishes it, as today.

## Anti-goals (failure even if it works)

- A cook who is not the owner runs an owner tool, or sees owner tools in their list.
- One address uses up the day's 100,000 Worker requests and takes sudo.food down for everyone.
- A mail scanner that opens the link uses up the sign-in, so the cook's own click fails.
- The activity record holds an email, a tool's arguments, a note or a token.
- A website the cook visits drives their sudo.food account through the MCP (no Origin check).

## Surfaces

- **Authentication and sessions** — sign-in by link and code, OAuth approval, a token on every MCP request. Anti-goals: the scanner line, the Origin line.
- **Authorization** — owner tools. Anti-goal: the owner-tool line.
- **Personal data** — email (sign-in only), the activity record. Anti-goal: the activity-record line.
- **Abuse and quota** — anonymous reads and search. Anti-goal: the 100,000-request line.

## Rulings

- 2026-12-10 — Every MCP request needs a checked sign-in (plan ruling R1, option a). — because Claude starts sign-in only on a 401, and the owner wants MCP for accounts only. — the owner.
- 2026-12-10 — People without an account read and search on the website and REST only. — because it is the owner's cookbook, open to read. — the owner.
- 2026-12-10 — Sign-in is an email link that opens a confirm button, with a pending cookie that returns the cook to the approval page (The experience, steps 2 to 4). — because the owner's other site works this way with Claude. — the owner. The 6-digit code stays in the same email for another browser. — proposed, not confirmed.
- 2026-12-10 — The owner is the account whose email equals `OWNER_EMAIL`. Tokens carry no email (the token hook blanks it, by design), so the server looks up that account's id once and compares ids on each call. — because the owner's own account is the admin. — the owner.
- 2026-12-10 — Activity record: one row per tool call (account id, tool, time, outcome, duration) in the database, kept 90 days, read by `list_activity`. — because the owner wants who, how and when, and Workers Logs keeps 3 days. — the 90 days: proposed, not confirmed.
- 2026-12-10 — Anonymous reads: (1) the free plan's one Cloudflare rate-limit rule at the edge on api.sudo.food and the site's search, per address over 10 seconds, so floods never start the Worker; (2) a new binding `ANON_READ_LIMIT`, 30 a minute per address, for reads without a sign-in (signed in stays `READ_LIMIT`, 120); (3) a daily total for anonymous reads, kept in the database as the daily write pools are (migration 0018); each isolate counts locally and adds its count in one call every 50 anonymous reads, so it costs one extra request in 50 (a PostgREST GET runs read-only and cannot count itself); past it, anonymous reads answer 503 "sudo.food is taking a breather" and signed-in reads go on. — because a refusal inside the Worker still costs one of the day's 100,000 requests. — the owner asked for proper limits; the numbers: proposed, not confirmed.
- 2026-12-10 — Waiting room and telemetry wait for a later round. — the owner ("telemetry can be a future improvement"); the waiting room: proposed, not confirmed.
- 2026-12-10 — The kitchen-and-cooks spec's ruling "Use is free and open to anyone … Usage numbers are anonymous counts only" changes: an email is needed to use the MCP, and the owner sees per-account activity. Usage counts stay anonymous for everyone else. — the owner.
- 2026-12-11: spec approved. Decided by: the owner.

## Left to the builder

- The exact edge rule expression and the daily anonymous total, within the free plan.
- Table and column names of the activity record.
- The wording of the link email, inside the words above.

## Calls to check

- Keep the 6-digit code in the email beside the link? Recommendation: yes — because a link opened in another browser cannot reach the assistant's pop-up. Cost if wrong: cooks on phones get stuck and give up.
- Keep activity 90 days? Recommendation: yes — enough to see a season of cooking, small on the free database. Cost if wrong: a few MB more or less. Abuse is bounded: an account writes at most 2,000 rows a day (`limit_mcp_activity_per_day`, migration 0027), and its cook and owner tool calls at most 120 a minute (`COOK_LIMIT`).

## Done when

- [ ] In claude.ai, adding `https://mcp.sudo.food` opens sudo.food's sign-in. One email link and Approve later, the salmon cook runs to its first checkpoint.
- [ ] In Claude Code, `claude mcp add --transport http sudofood https://mcp.sudo.food`, then `/mcp`: the browser opens sign-in, and after Approve the tools list. In ChatGPT (developer mode connector), the same.
- [ ] With the link opened in a private window, `/auth/link` shows no button (the browser has no binding cookie) and says "Signing in for Claude or ChatGPT, or on another device? Type the code from the same email in the window where you started.", and the code from the same email finishes the sign-in in the pop-up.
- [ ] Fetching the link with `curl` and then pressing the button in the browser still signs in.
- [ ] A `curl` to mcp.sudo.food with no token answers 401 with `WWW-Authenticate: Bearer resource_metadata=…`. With `Origin: https://evil.example` it answers 403.
- [ ] The owner's tool list holds the seven owner tools. A second account, made for the test with another email, sees none, and calling `publish_draft` by name answers "Only sudo.food's owner can do this."
- [ ] After that account runs the salmon cook to its first checkpoint, the owner's `list_activity` shows its handle, each call's time and outcome, and no email or arguments.
- [ ] 200 anonymous searches in 30 seconds from one address: at most 40 answers come from the Worker (JSON bodies); the rest are Cloudflare's edge refusals.

## Cold read

2026-12-10: cold-read by a fresh agent. Paraphrase matched. Findings: 1 Blocker (link and code are one Supabase token), 8 Major (expiry, allowed Origins, where owner tools live, per-account tool list, anonymous-limit mechanism, sign-in outage, Turnstile and passkeys, a flow described only by another site), 7 Nit. All fixed in The experience, Rulings and Done when.
Changed after the read: The experience, Rulings, Done when.
Changed after approval (2026-12-11, planning, from the plan's cold read): the daily anonymous total counts in batches of 50, because a PostgREST GET cannot write; the owner is matched by account id, because tokens carry no email; cook calls keep today's liveness rule in an outage; the expired-sign-in words are today's.
