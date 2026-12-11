# sudo.food MCP to the current standard: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Spec: docs/specs/2026-12-10-sudo-food-mcp-account-and-admin.md (this change), within docs/specs/2026-12-09-sudo-food-kitchen-cooks-design.md (the product)
Spec approved: 2026-12-11
Test command: pnpm check
Plan approved: 2026-12-11 by the owner (with the spec: "rework the plan from it, then build it subagent-driven")
Next: builder:build

**Goal:** A cook connects mcp.sudo.food from Claude (web, desktop, Code) or ChatGPT, signs in once with an email link, and every tool works; the owner runs the cookbook from the same chat. The server meets MCP 2026-07-28 and still serves 2025-era clients, and anonymous floods cannot spend the day's Worker requests.

**Architecture:**
- The Worker keeps one MCP endpoint at the root of mcp.sudo.food.
- An HTTP gate runs in front of it, in this order:
  1. Origin
  2. bearer token
  3. rate limit
  4. body cap
- The gate hands the request to `createMcpHandler` from `@modelcontextprotocol/server` 2.5.0.
  - Modern (2026-07-28) requests get per-request instances.
  - 2025-era requests get the stateless legacy fallback.
- The `McpSession` Durable Object goes away. Checkpoint questions use multi-round-trip requests (MRTR) for modern clients, and fall back to text for legacy clients.

**Tech Stack:**
- TypeScript on Cloudflare Workers Free
- Hono 5
- `@modelcontextprotocol/server` 2.5.0, replacing `@modelcontextprotocol/sdk` 1.32.2
- zod 4
- jose
- Supabase OAuth 2.1 as the authorization server
- Vitest, Playwright

## Why, and the rulings

**Evidence (2026-12-10):**

1. **The live server answers anyone, from any web page.** It accepts `initialize` with no token and with `Origin: https://evil.example`, and opens a session. The 2025-11-25 and 2026-07-28 transports MUST answer 403 to an invalid Origin. The DNS-rebinding advisories GHSA-w48q-cv73-mx4w / CVE-2025-66414 cover this.
2. **Claude never sees a challenge to sign in.** Claude starts OAuth only on a 401 carrying `resource_metadata`, and ignores `WWW-Authenticate` on a 200 (claude.com/docs/connectors/building/authentication). sudo.food answers 200 to an anonymous connection, so a connector added in claude.ai never reaches the sign-in page. Then every cook tool fails. Two reference MCP servers that work with Claude today both require a token on every MCP request.
3. **sudo.food is two revisions behind.** MCP 2026-07-28 removes sessions, `initialize`, the GET stream and server-to-client requests, and adds `server/discover`, `resultType`, MRTR and the `Mcp-Method`/`Mcp-Name` headers. SDK 1.32.2 speaks only 2025-era revisions. `@modelcontextprotocol/server` 2.5.0 (latest, stable) serves both eras from one factory.
4. **Tool metadata is short of the directory bar.**
   - No tool declares `idempotentHint`, and writes leave `destructiveHint` unset where they should state false.
   - No tool has `outputSchema` or `structuredContent`.
   - Errors are bare text with no code and no retryable flag.
   - ChatGPT also wants `_meta.securitySchemes` on each tool.
5. **There is no record of tool use.** No log line says which tool ran, for which client, with what outcome and how fast.

**What already meets the bar (kept as it is):**
- RFC 9728 metadata on mcp.sudo.food.
- The audience is pinned to the MCP resource by the access-token hook (`supabase/migrations/0003_signin_hardening.sql:80`). Because the hook fixes `aud`, a resource spelled differently by different clients (with or without a path, with or without a slash), which broke another server, cannot break sudo.food.
- jose verification checks the issuer, the exact audience, ES256/RS256, and `maxTokenAge` 10m (`src/auth/verify.ts:94-112`).
- `getUser` checks for revocation.
- `untrusted_text` wrapping.
- Closed inputs with their own messages.
- Per-cook rate limits.

**Rulings:**
- **2026-12-10, R1:** every MCP request needs a checked sign-in. Reading without a sign-in stays on the website and REST (`/v1`). Decided by: the owner (spec rulings). Options (b) anonymous MCP reads with a per-tool 401 and (c) two endpoints were declined.
- **2026-12-10, R2:** serve 2026-07-28 and 2025-era clients through `createMcpHandler` with `legacy: 'stateless'`. Remove the session Durable Object. Reason: evidence 3. Claude is rolling out 2026-07-28 (claude.com/blog/bringing-mcp-2026-07-28-to-claude), and older clients must keep working. Decided by: proposed, not confirmed.
- **2026-12-10, R3:** the MRTR `requestState` key is derived from `AUTH_SECRET` with HKDF (info `sudofood mcp requestState v1`). Reason: no new secret for the owner to set. Decided by: proposed, not confirmed.
- **2026-12-11, R4:** tracking is the activity record of the spec: one database row per tool call (account id, tool, time, outcome, code, duration, era, client), kept 90 days, read by the owner's `list_activity`. No third-party analytics. Arguments, tokens and emails are never stored. Decided by: the owner (spec rulings).

**Declined:**
- **Scopes per tool.** Supabase issues no custom scopes, so one audience is the whole grant.
- **Client ID Metadata Documents.** That choice belongs to the authorization server, and Supabase does not advertise them, so clients fall back to DCR.
- **Removing `plain` from Supabase's PKCE list.** Also the authorization server's choice. Claude and ChatGPT send S256.
- **`search`/`fetch` tools for ChatGPT's company-knowledge mode.** Nobody asked for them.

## Global Constraints

- **Hosts:** MCP answers only at `https://mcp.sudo.food/` (src/config.ts `readHosts`). The site sends `/mcp` there with a 308.
- **Allowed `Origin` values.** A request with no `Origin` header passes. A request with one passes only when it is one of:
  - `https://claude.ai`, `https://claude.com`, `https://chatgpt.com`
  - the site origin
  - `http://localhost:<port>` or `http://127.0.0.1:<port>`

  Anything else gets 403.
- **Body cap:** 64 KiB for each MCP POST (`maxRequestBodySize: 65536`). The batch cap stays `maxBatch` = 20 (`src/limits.ts:16`).
- **Words:** every refusal says what to do. Reuse `signInRequired`, `signInInvalid` and `signInUnavailable` from `src/auth/verify.ts:12-14`.
- **Never logged or stored in the activity record:** a tool's arguments, a token, an email. The account id is stored (the owner asked for who); it never reaches a log line.
- **Repository rules:**
  - No private names; grep the deny-list before each commit.
  - Signed Conventional Commits.
  - The hostile-input test comes first in each `Surface:` task.

## Review Focus

1. **A cook whose sign-in was revoked.** Only cook tools call `getUser`, so a revoked token still reads recipes for up to 10 minutes. Expected: cook tools refuse at once. Task 1 pins this.
2. **Sign-in is down.** Reads pass with a token checked against cached keys. Cook and owner calls need the liveness check, as today, and answer 503 `signInUnavailable` with `Retry-After: 60` when it cannot run. With no usable keys, every request answers that 503, never an empty tool list. Task 1 pins this.
3. **Tokens carry no email** (the access-token hook blanks it, `0003_signin_hardening.sql:80`). Expected: the owner is found by account id, looked up once from `OWNER_EMAIL`; an `OWNER_EMAIL` in other ASCII case still matches; with no such account, nobody is the owner. Task 4 pins this.
4. **The same connector URL with and without a trailing slash, or in capitals** (`https://MCP.sudo.food`). Expected: both connect, and the metadata's `resource` equals the canonical form. Task 2 pins the host match. Task 12 checks it live.
5. **A modern client echoes a checkpoint's `requestState` that is stale, tampered with, or belongs to another cook.** Expected: a JSON-RPC `-32602` refusal, and nothing is recorded. Task 8 pins this.
6. **A legacy client sends a batch** that mixes a cook call with a read, over the cap or under it. Expected: the same rate counting and the 20-call cap as today. Task 3 pins this.

---

## File map

- `src/mcp/http.ts` (create): the MCP HTTP gate (Origin, CORS, security headers, bearer, rate limit) and the call into `createMcpHandler`.
- `src/mcp/server.ts` (change): the server factory for `createMcpHandler`; tool metadata; output schemas; error shape; checkpoints over MRTR.
- `src/mcp/untrusted.ts` (change): exports each operation's "written by a stranger" predicate, so the output schema and the wrapper share one owner.
- `src/mcp/errors.ts` (create): maps an API Problem to `{code, message, retryable}`.
- `src/mcp/activity.ts` (create): writes one activity row per tool call, after the answer (`waitUntil`).
- `src/mcp/keys.ts` (create): the HKDF key derived from `AUTH_SECRET`.
- `src/api/routes/owner.ts` (create): the owner's REST routes under `/v1/admin/…`, `x-access: "owner"`, over the functions in `src/api/routes/admin.ts`, plus `GET /v1/admin/activity`.
- `src/auth/link.ts` (create): `/auth/link` (the confirm page and its POST) and the pending cookie.
- `supabase/migrations/0024_mcp_activity.sql` (create): the activity table, its 90-day prune in `upkeep`, and the daily anonymous-read pool.
- `supabase/templates/code.html` (change), `supabase/config.toml` (change): the link beside the code; `otp_expiry = 3600`.
- `src/limits.ts` (change): `ANON_READ_LIMIT` and the batched daily anonymous count.
- `src/mcp/access.ts` (delete): its job moves to `src/mcp/http.ts`.
- `src/mcp/session-do.ts` (delete): sessions no longer exist.
- `src/index.ts` (change): routes the MCP host to `src/mcp/http.ts`; drops the `McpSession` export; adds HSTS on every host.
- `src/auth/metadata.ts` (change): the metadata response gets CORS and a cache header.
- `wrangler.jsonc` (change): removes the Durable Object binding; adds migration `v2` `deleted_classes: ["McpSession"]`; adds the `ANON_READ_LIMIT` binding (30 a minute) in both environments.
- `package.json` (change): `@modelcontextprotocol/server` 2.5.0 in, `@modelcontextprotocol/sdk` out.
- `tests/mcp-client.ts` (change): the helper speaks both eras and sends a token.
- `tests/mcp-auth.test.ts`, `tests/mcp-transport.test.ts` (create); `tests/mcp-parity.test.ts`, `tests/mcp-cook.test.ts`, `tests/mcp-errors.test.ts`, `tests/mcp-read.test.ts` (change).
- `README.md`, `docs/runbooks/go-live.md` (change): how to connect, the edge rate-limit rule, and the live checks.
- `scripts/edge-rate-rule.sh` (create): puts the one free-plan rate-limit rule on the zone through the Cloudflare API, idempotently.

---

### Task 1: Every MCP request needs a checked sign-in

Surface: authentication, authorization

**Files:**
- Create: `src/mcp/http.ts`, `tests/mcp-auth.test.ts`
- Modify: `src/index.ts:21-59` (`mcpEndpoint` moves out), `src/mcp/server.ts:28-29,36-39,241-244` (the instructions, `subjectHeader`, `unverified`)
- Delete: `src/mcp/access.ts`

**Interfaces:**
- Consumes: `authenticate(authorization, env, needLive)`, `signInRequired`, `signInInvalid`, `signInUnavailable` (`src/auth/verify.ts`); `challenge(env, invalid)` (`src/auth/metadata.ts:19`); `readAllowed(env, req, cookId, n)` (`src/limits.ts`).
- Produces:
  - `mcpFetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>`, which `src/index.ts` calls for every method on the MCP host's `/`.
  - `type McpCaller = { cookId: string; authorization: string }`, passed to the server factory as `authInfo.extra.caller`, and `authInfo.extra.waitUntil = ctx.waitUntil.bind(ctx)` for work after the answer (Task 5).

- [ ] **Step 1: Write the hostile tests** in `tests/mcp-auth.test.ts`:
  - `initialize with no token is 401 with resource_metadata`: status 401, and `www-authenticate` equals `Bearer resource_metadata="https://mcp.sudo.food/.well-known/oauth-protected-resource"`.
  - `a forged token is 401 invalid_token`: a token signed with a key that is not in the JWKS gets 401, with `error="invalid_token"` in the header.
  - `a token for another audience is 401`: a valid signature with `aud: "https://sudo.food"` gets 401.
  - `a revoked session cannot call a cook tool`: `getUser` answers 401, so `tools/call get_kitchen` gets 401 with `signInInvalid`.
  - `sign-in down is 503 with its words`: the JWKS fetch fails with no good keys, so any request gets 503 with JSON-RPC `-32001`, message `signInUnavailable` and `retry-after: 60`.
  - `cached keys carry reads through an outage`: keys fetched once, then the JWKS and `getUser` both fail; a token signed by a cached key still lists tools and calls `get_recipe`, and `get_kitchen` answers 503 `signInUnavailable` (today's rule for cook calls, `src/mcp/access.ts:30`).
  - `a client's x-sudofood-subject header is ignored`: a guard that passes today too (the gate strips it); it keeps passing once the header is gone.
- [ ] **Step 2: Run** `pnpm vitest run tests/mcp-auth.test.ts`. Expected: FAIL, first on the missing `src/mcp/http.ts`; with an empty `mcpFetch` that forwards to today's `mcpEndpoint`, the first test fails with a 200.
- [ ] **Step 3: Implement `mcpFetch`** in `src/mcp/http.ts`.
  - GET and DELETE answer `405` with `allow: POST`, as today.
  - A POST with no `authorization` header, or one that `authenticate` refuses, answers 401 with `challenge(env, invalid)`.
  - `unavailable` answers 503 `signInUnavailable`.
  - Live-session checks (`getUser`) run only when the body holds a cook call (`x-access` `cook`), as today.
  - Rate counting is per cook. Keep the rule from `src/index.ts:36-45`: cook calls are free.
  - Remove `subjectHeader` and `unverified`.
  - Change the instructions' sentences "Reading is free: … without signing in; a kitchen and a cook need a sudo.food sign-in." to: "Every tool needs a sudo.food sign-in, which is free; reading without one is on the REST API at https://api.sudo.food/v1."
- [ ] **Step 4: Run** `pnpm vitest run tests/mcp-auth.test.ts`, then `pnpm check`. Expected: PASS. Then update every `tests/mcp-*.test.ts` that connects without a token to pass one: `connect(token)` (`tests/mcp-client.ts:15`, signature `connect(token?, elicit?)`), with a token from `tests/auth-setup.ts`.
- [ ] **Step 5: Commit** `feat(mcp): every request carries a checked sign-in, so assistants start OAuth at connect`

### Task 2: Origin, CORS and security headers on the MCP host

Surface: cross-origin requests

**Files:**
- Modify: `src/mcp/http.ts`, `src/auth/metadata.ts:7-15`, `src/index.ts:81-112`
- Test: `tests/mcp-auth.test.ts`

**Interfaces:**
- Produces: `allowedOrigin(origin: string | null, env: Env): boolean`.

- [ ] **Step 1: Write the hostile tests:**
  - `a foreign Origin is 403`: `Origin: https://evil.example` gets 403 with a JSON-RPC body naming the allowed origins. No token is checked and no server is built: assert that the `authenticate` spy was not called.
  - `allowed origins pass`: each of `https://claude.ai`, `https://claude.com`, `https://chatgpt.com`, the site origin, `http://localhost:6274`, `http://127.0.0.1:8080` and no Origin header reaches the token check.
  - `a preflight from an allowed origin`: OPTIONS gets 204 with these headers:
    - `access-control-allow-origin` = that origin
    - `access-control-allow-headers` including `authorization, content-type, mcp-protocol-version, mcp-method, mcp-name`
    - `access-control-expose-headers` = `www-authenticate, retry-after`
    - `vary: origin`
  - `a preflight from a foreign origin` gets 403.
  - `MCP responses carry security headers`: every MCP response has `x-content-type-options: nosniff`, `cache-control: no-store`, `referrer-policy: no-referrer` and `strict-transport-security: max-age=31536000; includeSubDomains`.
  - `the site carries HSTS`: `GET /` and `GET /v1/recipes` both carry the same `strict-transport-security`.
  - `the metadata is readable cross-origin`: GET `/.well-known/oauth-protected-resource` has `access-control-allow-origin: *` and `cache-control: public, max-age=3600`.
  - `the host matches with a trailing dot`: a request to `mcp.sudo.food.` reaches MCP (the case test passes today, since `URL` lowercases hosts; keep it as a guard).
- [ ] **Step 2: Run** `pnpm vitest run tests/mcp-auth.test.ts`. Expected: FAIL. The foreign Origin gets 401, not 403.
- [ ] **Step 3: Implement** the Origin check before the token check in `mcpFetch`, the CORS answers for allowed origins only, and the four headers on every MCP response. Add HSTS through one `app.use` in `src/index.ts` for every host. In the host routing, compare hostnames lowercased with one trailing dot stripped.
- [ ] **Step 4: Run** `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(mcp): refuse foreign origins, answer allowed ones, and send security headers`

### Task 3: Serve MCP 2026-07-28 and 2025-era clients without sessions

Surface: none touched beyond Tasks 1–2. The task rewires transport only.

**Files:**
- Modify: `package.json`, `src/mcp/server.ts` (imports; `createServer` becomes a factory), `src/mcp/http.ts`, `src/index.ts:15,19`, `wrangler.jsonc:62-63,107`, `tests/mcp-client.ts`
- Delete: `src/mcp/session-do.ts`
- Test: `tests/mcp-transport.test.ts`

**Interfaces:**
- Consumes: `createMcpHandler`, `McpServer`, `McpRequestContext` from `@modelcontextprotocol/server`; `CfWorkerJsonSchemaValidator` from `@modelcontextprotocol/server/validators/cf-worker`.
- Produces: `createServer(env: Env, ctx: McpRequestContext): McpServer`. It reads the caller from `ctx.authInfo.extra.caller`.

- [ ] **Step 1: Write the tests** in `tests/mcp-transport.test.ts`:
  - `a 2025-11-25 client initializes and lists tools`: `initialize` then `tools/list` without `mcp-session-id`. Expect 200 and 40 minus the owner tools, the count asserted from `routes`.
  - `a 2026-07-28 client discovers`: `server/discover` with `MCP-Protocol-Version: 2026-07-28` and `Mcp-Method: server/discover`. Expect 200, `resultType: "complete"`, and `serverInfo.name` = `sudo.food`.
  - `a modern tools/call needs matching headers`: a `Mcp-Name` that differs from `params.name` gets 400 with code `-32020`.
  - `an unsupported version`: `MCP-Protocol-Version: 1999-01-01` gets 400 with code `-32022`.
  - `GET and DELETE are 405 with allow: POST`.
  - `an old Mcp-Session-Id is ignored`: a request carrying `mcp-session-id: abc` is served, not answered 404.
  - `a body over 64 KiB is 413`.
  - `a legacy batch of 21 calls is 400 batchMessage`, and `a batch with a cook call counts reads as today`.
- [ ] **Step 2: Run** `pnpm vitest run tests/mcp-transport.test.ts`. Expected: FAIL. `server/discover` gets "Method not found".
- [ ] **Step 3: Implement.**
  - Swap the dependency.
  - Build the handler once per isolate as `createMcpHandler((ctx) => createServer(env, ctx), { legacy: "stateless", maxRequestBodySize: 65536, responseMode: "auto" })`. Call `handler.fetch(request, { authInfo })` from `mcpFetch`.
  - Delete the Durable Object, its export and binding.
  - Add `{ "tag": "v2", "deleted_classes": ["McpSession"] }` to `migrations`.
  - Keep `askAtCheckpoint`'s legacy branch as the text fallback. Under stateless legacy serving, `getClientCapabilities()` never offers elicitation.
- [ ] **Step 4: Run** `pnpm check`. Expected: PASS. Every existing `tests/mcp-*.test.ts` passes through the 2025 path of the updated helper.
- [ ] **Step 5: Commit** `feat(mcp): speak MCP 2026-07-28 and 2025-era clients, with no sessions`

### Task 4: The owner's tools, for the owner only

Surface: authorization

**Files:**
- Create: `src/api/routes/owner.ts`, `tests/owner.test.ts`
- Modify: `src/api/app.ts:18` (add the owner routes to `routes`), `src/mcp/server.ts:59` (`toolRoutes` drops owner routes for everyone; that filter moves into `createServer` and keeps them only when the caller is the owner)

**Interfaces:**
- Consumes: `McpCaller` (Task 1); `createServer(env, ctx)` (Task 3); `drafts`, `reports`, `publish`, `reject`, `hideCook`, `deleteCook` (`src/api/routes/admin.ts`); `env.OWNER_EMAIL` read directly with `asciiLower` (never `readAccessConfig`, which throws without the Access settings).
- Produces:
  - Migration `0024_mcp_activity.sql` also adds `private.owner_id(owner_email text) returns uuid` (security definer, granted to `service_role` only): the id of the `auth.users` row whose lower(email) equals lower(owner_email), else null.
  - `ownerId(env: Env): Promise<string | undefined>`: calls it through `privileged` once per isolate and keeps the answer; a failed call throws (503), never "not the owner" silently cached.
  - `isOwnerCaller(env: Env, cookId: string): Promise<boolean>`.
  - An `x-access: "owner"` middleware for REST: the cook check with liveness (`cookAccess`, as cook routes), then `isOwnerCaller`, else 403 "Only sudo.food's owner can do this."
  - REST routes, each `x-access: "owner"`:
  - `GET /v1/admin/drafts` → `list_drafts` (kind, id, version, slug, sha256, title, content)
  - `POST /v1/admin/publications` → `publish_draft` (kind, id, version, sha256, slug)
  - `POST /v1/admin/rejections` → `reject_draft` (kind, id, version)
  - `GET /v1/admin/reports` → `list_reports`
  - `POST /v1/admin/cooks/{id}/hide` → `hide_cook`
  - `DELETE /v1/admin/cooks/{id}` → `remove_cook`, `x-effect: "destroy"`

- [ ] **Step 1: Write the hostile tests first** in `tests/owner.test.ts`:
  - `a cook's tools/list holds no owner tool`: a non-owner token lists tools; none of the six names appears.
  - `a cook calling publish_draft by name gets 403`: MCP `tools/call publish_draft` with a cook token answers a tool error with 403's words "Only sudo.food's owner can do this."; REST `POST /v1/admin/publications` answers 403 with the same words. Nothing is published (the draft still lists).
  - `no owner account means no owner`: with `OWNER_EMAIL` naming no account, every token gets 403 on owner routes.
  - `the owner match ignores ASCII case`: `OWNER_EMAIL` set in capitals still finds the owner's account; the owner's token lists the six tools.
  - `a failed owner lookup is 503, then retried`: the first `owner_id` call answers 500 → 503 `signInUnavailable`; the next request looks it up again and succeeds.
  - `an anonymous REST call to /v1/admin/drafts is 401`.
- [ ] **Step 2: Then the behaviour tests:** the owner lists drafts, publishes one with the listed sha256 and a slug (the recipe then reads as published), rejects another, lists reports, hides then deletes a cook; `remove_cook` carries `destructiveHint: true`.
- [ ] **Step 3: Run** `pnpm vitest run tests/owner.test.ts`. Expected: FAIL, the routes are 404 and the tools absent.
- [ ] **Step 4: Implement** the routes over the existing functions (the /admin page keeps its own routes and Access); map `publish`'s `{status, message}` to `ApiError`. In `createServer`, register an owner route only when `isOwnerCaller(env, caller.cookId)`; the route's middleware checks again from the request's token. Write the migration's `owner_id` part here; Task 5 adds the table to the same file.
- [ ] **Step 5: Run** `pnpm check`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(mcp): the owner runs drafts, reports and cooks from the chat`

### Task 5: The activity record and `list_activity`

Surface: personal data

**Files:**
- Create: `supabase/migrations/0024_mcp_activity.sql`, `src/mcp/activity.ts`, `tests/activity.test.ts`
- Modify: `src/mcp/server.ts` (wrap each tool handler), `src/api/routes/owner.ts` (adds `GET /v1/admin/activity` → `list_activity`, the seventh owner tool)

**Interfaces:**
- Consumes: `McpCaller` and `authInfo.extra.waitUntil` (Task 1), the owner middleware (Task 4), `toolErrorFor`'s `code` once Task 11 lands (until then, the HTTP status as text).
- Produces:
  - Table `private.mcp_activity (id bigint identity, user_id uuid references auth.users on delete cascade, tool text, at timestamptz default now(), outcome text check in ('ok','tool_error','input_required','refused'), code text, ms integer, era text, client text)`, no grants to `anon` or `authenticated`; `upkeep` deletes rows older than 90 days.
  - `recordActivity(env: Env, waitUntil: (p: Promise<unknown>) => void, row: { userId: string; tool: string; outcome: "ok" | "tool_error" | "input_required" | "refused"; code?: string; ms: number; era: "modern" | "legacy"; client?: string }): void` — one insert, after the answer.
  - `GET /v1/admin/activity?filter=&limit=&next=` → `{ items: { handle, user_id, tool, at, outcome, code, ms, era, client }[], next }`, newest first; Lucene filter on `handle`, `tool`, `at`, as the other lists.

- [ ] **Step 1: Write the hostile test first.** `an activity row holds no arguments, email or token`: call `put_cook` with notes `"call me at alice@example.com"`; read the row; no column holds the notes, the email or the token; `client` is clipped to 64 characters.
- [ ] **Step 2: Then:** `each tool call writes one row with its outcome` (ok, a 404 tool error, a checkpoint's `input_required`, a refused `requestState` or invalid input as `refused` with its JSON-RPC code); `the owner's tools/list now holds seven tools`; `a failed insert never fails the tool call` (the database answers 500 to the insert; the tool still answers, one `console.error` names the failure without ids); `list_activity shows the handle, newest first`; `rows older than 90 days go at upkeep`.
- [ ] **Step 3: Run** `pnpm vitest run tests/activity.test.ts`. Expected: FAIL, no table.
- [ ] **Step 4: Implement**; insert with the service key through `privileged`, inside `waitUntil`.
- [ ] **Step 5: Run** `pnpm check` (it applies migrations to the local database). Expected: PASS.
- [ ] **Step 6: Commit** `feat(mcp): the owner sees who called which tool, when and how it went`

### Task 6: Sign-in by email link, with the code beside it

Surface: authentication and sessions

**Files:**
- Create: `src/auth/link.ts`, `tests/auth-link.test.ts` (Vitest), one Playwright case in the existing sign-in e2e file
- Modify: `src/auth/pages.ts` (`/auth/sign-in` sets the pending cookie; the code page says link or code; export `afterSignIn`; `words.tooManySent` becomes "Too many links sent to this email. Try again in a few minutes." and `words.unavailable` "Sign-in is unavailable right now. Reading recipes still works on sudo.food."), `supabase/templates/code.html`, `supabase/config.toml:69` (`otp_expiry = 3600`; magic-link and confirmation subjects become "Sign in to sudo.food"), the code page's "10 minutes" words

**Interfaces:**
- Consumes: `safeNext(env, next)`, `startSession(c, tokens)`, `afterSignIn(c, …, next)`, `auth(env, path, …)`, `formAllowed` (`src/limits.ts`).
- Produces: `GET /auth/link?token_hash=…` (a page, no state change) and `POST /auth/link` (verifies, signs in, redirects); cookie `sudofood_pending` (path `/auth`, httpOnly, Secure, SameSite=Lax, max-age 3600) holding a `safeNext` path.

- [ ] **Step 1: Write the hostile tests first:**
  - `opening the link signs nobody in`: `GET /auth/link?token_hash=x` makes no call to Supabase `/verify` (spy) and sets no session cookie.
  - `a pending cookie cannot send the cook off the site`: a cookie of `https://evil.example/` or `//evil.example` redirects to the account page after sign-in.
  - `a malformed token_hash is refused before Supabase`: not `^[A-Za-z0-9_-]{1,200}$` → the "link was used or is older than 1 hour" page, no `/verify` call.
  - `the POST needs the site's Origin`: a cross-site POST answers 403 (the existing `/auth/*` guard covers it; the test pins it).
  - `link POSTs are rate limited`: past `FORM_LIMIT`, 429 with its words.
- [ ] **Step 2: Then:**
  - `the link signs in and returns to the approval page`: with a pending cookie of `/auth/consent?authorization_id=abc`, `POST /auth/link` with a valid token hash calls `/verify` with `{ type: "email", token_hash }`, starts the session and redirects there (or to `/auth/handle?next=…` for a new account).
  - `without a pending cookie the page says to use the code`: the GET page shows no button and says "Signing in for Claude or ChatGPT, or on another device? Type the code from the same email in the window where you started."
  - `a used link shows the send-again form`.
  - The email template renders a link to `{{ .SiteURL }}/auth/link?token_hash={{ .TokenHash }}` and `{{ .Token }}`.
- [ ] **Step 3: Run** `pnpm vitest run tests/auth-link.test.ts`. Expected: FAIL, 404.
- [ ] **Step 4: Implement.** `config.toml` covers the local stack only. Production's template, subject and `mailer_otp_exp: 3600` go through the Management API PATCH of runbook step 8.6; Task 12 updates that step and runs it.
- [ ] **Step 5: Run** `pnpm check`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(auth): sign in by email link, with the code beside it for another browser`

### Task 7: Anonymous reads cannot spend the day

Surface: abuse and quota

**Files:**
- Modify: `src/limits.ts`, `wrangler.jsonc` (binding `ANON_READ_LIMIT`, namespace `1004`, 30 per 60 s, both environments), `supabase/migrations/0024_mcp_activity.sql` (the pool: a `limit_anonymous_reads_daily` setting in `private.settings`, default 20000, and `count_anonymous_reads(n int) returns boolean`, true while today's count stays within it), `src/env.d.ts`
- Test: `tests/limits.test.ts` (or the existing rate-limit test file)

**Interfaces:**
- Produces: `readAllowed` picks `ANON_READ_LIMIT` when `cookId` is undefined; `anonymousDayOpen(env: Env, waitUntil: (p: Promise<unknown>) => void): Promise<boolean>`, called after `readAllowed` passes in the REST `readLimit` middleware and in the site's recipe-search page handler, both only when there is no cook, with `c.executionCtx.waitUntil`. Only allowed reads count. It is — an isolate-local count that calls `count_anonymous_reads(n)` every 50 anonymous reads and, once refused, answers false until the next UTC midnight.

- [ ] **Step 1: Write the hostile tests first:**
  - `31 anonymous reads in a minute: the 31st is 429` with `networkMessage`; a signed-in cook from the same address still reads.
  - `past the daily pool, anonymous reads are 503 breather and signed-in reads go on`.
  - `the pool is counted in batches`: 120 allowed anonymous reads (from 4 addresses, 30 each) make 2 calls to `count_anonymous_reads`, not 120.
- [ ] **Step 2: Run** `pnpm vitest run tests/limits.test.ts`. Expected: FAIL, the 31st read passes.
- [ ] **Step 3: Implement.** The edge rule is not code in the Worker: Task 12 adds it.
- [ ] **Step 4: Run** `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(limits): anonymous reads get their own minute and a daily pool`

### Task 8: Checkpoint questions over multi-round-trip requests

Surface: authorization (the state the client echoes back)

**Files:**
- Create: `src/mcp/keys.ts`
- Modify: `src/mcp/server.ts:167-213` (`askAtCheckpoint`)
- Test: `tests/mcp-cook.test.ts`

**Interfaces:**
- Produces:
  - `deriveKey(env: Env, info: string): Promise<Uint8Array>`, which is HKDF-SHA256 over `AUTH_SECRET`, 32 bytes.
  - `subjectOf(ctx): string`, which is `ctx.http.authInfo.extra.caller.cookId` (Task 1's `McpCaller`).
  - `stateCodec(env)`, which is `createRequestStateCodec<{ cookId: string; step: number }>({ key, ttlSeconds: 600, bind: ctx => `${ctx.mcpReq.method}\0${subjectOf(ctx)}` })`.

- [ ] **Step 1: Write the hostile tests first:**
  - `a tampered requestState is refused`: flip one character, and the response is JSON-RPC `-32602`. Nothing is recorded: `list_observations` with filter `id:"checkpoint-2"` returns `items: []`.
  - `another cook's requestState is refused`: state minted for cook A and echoed by cook B gets `-32602`.
  - `an expired requestState is refused`: the clock moves 601 s, and the request gets `-32602`.
- [ ] **Step 2: Then the behaviour tests:**
  - `a modern client gets the checkpoint as input_required`: `update_cook_step` with state `done` on a step that has a checkpoint returns `resultType: "input_required"`. Its `inputRequests` hold one elicitation, whose `message` is the checkpoint's question and whose `enum` holds its answers.
  - `echoing the answer records it`: a retry with `inputResponses` `{answer: "no"}` and the `requestState` returns `{checkpoint: {…, answer: "no", fix}}`, and `checkpoint-<n>` exists.
  - `a legacy client still gets the question as text`: the existing test, unchanged.
- [ ] **Step 3: Run** `pnpm vitest run tests/mcp-cook.test.ts`. Expected: the hostile tests FAIL, because no `requestState` is minted yet.
- [ ] **Step 4: Implement.**
  - For a modern request (`ctx.era === "modern"`) whose client capabilities offer form elicitation, return `inputRequired({ inputRequests: { answer: <elicitation> }, requestState })`. Mark the step done before asking, as today.
  - On the retry, read `ctx.mcpReq.requestState()` and record with `put_observation`.
  - Pass the codec's `verify` as `ServerOptions.requestState.verify`.
- [ ] **Step 5: Run** `pnpm check`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(mcp): checkpoint questions ask modern clients through multi-round-trip requests`

### Task 9: Complete tool metadata

**Files:**
- Modify: `src/mcp/server.ts:221-234`
- Test: `tests/mcp-parity.test.ts`

**Interfaces:**
- Produces: `annotationsFor(route: Route): ToolAnnotations`.

- [ ] **Step 1: Write the tests:**
  - `every tool has a title`.
  - `every name matches ^[a-z][a-z0-9_]{0,63}$`.
  - `tools/list is in a fixed order`: two calls return identical name lists.
  - `annotations follow the route`: for each route, check these against `x-effect` and the method:
    - `readOnlyHint` is `x-effect === "read"`.
    - `destructiveHint` is `x-effect === "destroy"`, and is present as `false` on writes.
    - `idempotentHint` is `true` for GET, PUT and DELETE, and `false` for POST and PATCH.
    - `openWorldHint` is `false`.
  - `every tool declares its security scheme`: `_meta.securitySchemes` deep-equals `[{ type: "oauth2" }]`.
  - `instructions stay within 2400 characters`.
- [ ] **Step 2: Run** `pnpm vitest run tests/mcp-parity.test.ts`. Expected: FAIL on `idempotentHint`.
- [ ] **Step 3: Implement** `annotationsFor`, and add `_meta.securitySchemes` in `registerTool`.
- [ ] **Step 4: Run** `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(mcp): every tool states its title, effect, idempotence and sign-in`

### Task 10: Structured output for every tool

**Files:**
- Modify: `src/mcp/untrusted.ts:32-55`, `src/mcp/server.ts`
- Test: `tests/mcp-read.test.ts`, `tests/mcp-parity.test.ts`

**Interfaces:**
- Produces:
  - `writtenBy(operationId: string): ((key: string) => boolean) | undefined`, the predicate that `untrusted()` already uses.
  - `outputSchemaFor(route: Route): z.ZodObject`. It is the route's 200 (or 201) response schema, with the stranger-written keys moved under an optional `untrusted_text` object, and the top level opened with `.loose()` so a new response field does not break a client.

- [ ] **Step 1: Write the tests:**
  - `every tool with a JSON response declares an outputSchema`.
  - `structuredContent validates against outputSchema for each tool the suite calls`: the test uses the SDK's validator, for get_recipe, list_recipes, get_cook, list_observations and a draft's get_recipe.
  - `the text block is the same JSON as structuredContent`.
  - `a draft's title arrives only under untrusted_text in structuredContent`.
- [ ] **Step 2: Run** `pnpm vitest run tests/mcp-read.test.ts tests/mcp-parity.test.ts`. Expected: FAIL, because there is no `outputSchema`.
- [ ] **Step 3: Implement.**
  - Build `outputSchemaFor` from the route's response schema and `writtenBy`.
  - Return `{ content: [{ type: "text", text }], structuredContent: JSON.parse(text) }`.
  - `get_attachment_content` declares `{ download_url: string }`.
- [ ] **Step 4: Run** `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(mcp): tools return structured content that matches a declared schema`

### Task 11: Errors an agent can act on

**Files:**
- Create: `src/mcp/errors.ts`
- Modify: `src/mcp/server.ts:103,124-151`
- Test: `tests/mcp-errors.test.ts`

**Interfaces:**
- Produces: `toolErrorFor(status: number, problem?: Problem, message?: string): CallToolResult`. Its text block is JSON `{ code, message, retryable }`, and the result has `isError: true`.

- [ ] **Step 1: Write the tests.** A table over these statuses, each asserting the result's `code` and `retryable`:

  | Status | `code` | `retryable` | Note |
  |---|---|---|---|
  | 400 | `INVALID_INPUT` | false | |
  | 401 | `SIGN_IN` | false | |
  | 403 | `FORBIDDEN` | false | |
  | 404 | `NOT_FOUND` | false | |
  | 409 | `CONFLICT` | false | |
  | 412 | `CHANGED` | false | Message tells the agent to read again first. |
  | 422 | `UNPROCESSABLE` | false | |
  | 429 | `RATE_LIMITED` | true | |
  | 501 | `NOT_BUILT` | false | Carries `missing` when the Problem has it. |
  | 503 `daily-limit` | `DAILY_LIMIT` | false | |
  | 503 `photos-not-ready` | `PHOTOS_OFF` | false | |
  | 507 | `STORAGE_FULL` | false | |
  | other 5xx | `SERVICE_ERROR` | true | `message` = `downMessage`. |

  An input that fails validation also gives `INVALID_INPUT`, with the field's own words.
- [ ] **Step 2: Run** `pnpm vitest run tests/mcp-errors.test.ts`. Expected: FAIL, because the text is not JSON.
- [ ] **Step 3: Implement** `toolErrorFor`, and route `errorResult`, `parseInput` failures and `toolError` through it. Put one line in the instructions: "A failed tool answers {code, message, retryable}: retry only when retryable is true."
- [ ] **Step 4: Run** `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(mcp): failed tools answer a code, words and whether a retry can help`

### Task 12: Docs, the edge rule, deploy and live checks

**Files:**
- Modify: `README.md` (the "Connect an assistant" section), `docs/runbooks/go-live.md` (MCP live checks)

- [ ] **Step 1: Write the connect section.**
  - The URL is `https://mcp.sudo.food`.
  - Claude: Settings → Connectors → Add custom connector. ChatGPT: the developer-mode connector. Claude Code: `claude mcp add --transport http sudofood https://mcp.sudo.food`.
  - Reading without a sign-in is on `https://api.sudo.food/v1`.
- [ ] **Step 2: Write `scripts/edge-rate-rule.sh`**: reads the zone id and `CLOUDFLARE_API_TOKEN` from the environment, and puts one `http_ratelimit` phase rule (expression on `api.sudo.food` and the site's search path, characteristics `ip.src` and `cf.colo.id`, period 10 s, 10 requests, action block for 10 s (the free plan's only period and timeout)) through the Rulesets API, replacing its own earlier rule by description `sudo.food anonymous reads`. Run it once at deploy; the token needs Zone WAF edit.
- [ ] **Step 3: Write the runbook checks**, each with the command and the result that means it passed:
  - The deny-list grep passes.
  - `pnpm check` passes.
  - Deploy with `CLOUDFLARE_ENV=production pnpm exec wrangler deploy`. The `v2` migration deletes `McpSession`.
  - `curl` shows that a foreign Origin gets 403, no token gets 401 with `resource_metadata`, and `/.well-known/oauth-protected-resource` gets 200 with CORS.
  - MCP Inspector against `https://mcp.sudo.food`, in both protocol eras.
  - The connector added in claude.ai web, with the URL written both with and without the trailing slash. Sign-in completes, and `get_kitchen` answers.
  - The connector in Claude Code: sign-in through the loopback callback.
  - The connector in ChatGPT developer mode.
  - A salmon cook through to a checkpoint.
  - The spec's Done-when lines, each one: the link and code sign-in (also the private-window case and the `curl`-then-press case), the owner's seven tools against a second test account made for the check, `list_activity` after its salmon cook, and 200 anonymous searches in 30 seconds with at most 40 Worker answers.
  - Supabase auth settings pushed (`otp_expiry` 3600, the new template).
- [ ] **Step 4: Run** `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit** `docs(mcp): how to connect, the edge rule, and the live checks`

### Task 13: Review the whole change

- [ ] Load `builder:review` on the branch from the plan commit to HEAD, with this plan, both specs and `pnpm check`. The security pass runs, because Tasks 1, 2, 4, 5, 6, 7 and 8 touch sensitive surfaces. Fix each Critical and Important finding test-first. Stop after two rounds.

---

## Spec check

| Spec line (2026-12-10 account-and-admin) | Task |
|---|---|
| Claude web: add the connector, email link, Approve, salmon cook to its first checkpoint | Task 1, Task 6, Task 12 |
| Claude Code and ChatGPT connect | Task 3, Task 12 |
| Link in another browser: no button and the "Type the code from the same email" line, then the code finishes sign-in | Task 6 |
| A scanner fetching the link changes nothing | Task 6 |
| No token → 401 with `resource_metadata`; foreign Origin → 403 | Task 1, Task 2 |
| Seven owner tools for the owner only; 403 words for anyone else | Task 4 (six), Task 5 (`list_activity`) |
| `list_activity` shows handle, time, outcome; no email or arguments | Task 5 |
| 200 anonymous searches in 30 s: at most 40 reach the Worker | Task 7, Task 12 |
| Anti-goal: one address spends the day's requests | Task 7, Task 12 |
| Anti-goal: a website drives the account through MCP | Task 2 |
| Sign-in down during a cook | Task 1 |
| Serves 2026-07-28 and 2025-era clients; checkpoints still ask | Task 3, Task 8 |
| Directory bar: titles, hints, structured output, actionable errors | Task 9, Task 10, Task 11 |
| Stranger-written text stays marked | Task 10 |
| Whole-change review | Task 13 |

## Lens findings

- **Engineering.** Dropping the Durable Object removes a binding, a migration path and per-session memory. The risk is the delete migration: Task 12 deploys it and checks the deploy output.
- **Design (agent reader).** Each refusal states its fix. New words: R1's sentence in the instructions, the retry line in Task 11, the owner refusal in Task 4, and the link-page lines in Task 6 (taken from the spec).
- **Design (person).** The link page shows no button, only the "Type the code" line, when no pending cookie is there, so a website-only cook sees one button and nothing else.
- **Architecture.** One owner per fact:
  - `untrusted.ts` owns which fields are a stranger's words. Both the wrapper and the output schema read it (Task 10).
  - `routes` owns the tool list, inputs, outputs and effects.
  - `src/mcp/http.ts` owns everything before the SDK.
  - `src/api/routes/admin.ts` owns what an owner action does; the /admin page and the owner routes both call it (Task 4).
  - The owner check has one owner: `isOwnerCaller` over `ownerId(env)`, looked up from `OWNER_EMAIL`; tokens keep carrying no email.

## Cold read

2026-12-11: cold-read by a fresh agent. Paraphrase matched. Findings: 1 Blocker (tokens carry no email, so an email owner check never matches), 8 Major (outage rule vs today's cook liveness, owner config and middleware, tool and page words, where the anonymous pool runs and how it is tested, edge numbers vs done-when, the `waitUntil` path), 10 Nit. All fixed in Review Focus and Tasks 1, 2, 4, 5, 6, 7, 12.
Changed after the read: Review Focus, Tasks 1, 2, 4, 5, 6, 7, 12, Lens findings, Spec check.
