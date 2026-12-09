# Go-live runbook

## Hosts

One Worker answers on three hosts: the site and sign-in on `sudo.food`, REST on `api.sudo.food/v1`, MCP at the root of `mcp.sudo.food`.
The deploy (`.github/workflows/deploy.yml`) builds the site and deploys the Worker with `CLOUDFLARE_ENV=production`, so both read `env.production` in `wrangler.jsonc`. It already holds the three hosts (`PUBLIC_ORIGIN`, `API_URL`, `MCP_URL`), the three custom domains, `workers_dev: false` and `preview_urls: false`.

1. Fill in each `GO-LIVE: ...` value of `env.production.vars` in `wrangler.jsonc`, and commit it. The production build refuses to run while one is left, so nothing deploys before this step.
   - `SUPABASE_URL`: the project's URL, `https://<project-ref>.supabase.co`.
   - `AUTH_JWKS_URL`: `https://<project-ref>.supabase.co/auth/v1/.well-known/jwks.json`.
   - `SUPABASE_PUBLISHABLE_KEY`: the project's publishable key (Supabase dashboard, **Project Settings**, **API Keys**).
   - `TURNSTILE_SITE_KEY`: the site key of the live Turnstile widget for `sudo.food`.
   Check: `CLOUDFLARE_ENV=production pnpm build:site` builds without the "still holds go-live placeholders" error.
2. Set the token audience in the hosted database to `MCP_URL`, exactly (no trailing slash), before the first deploy that serves `mcp.sudo.food`:
   `insert into private.settings (key, value) values ('mcp_resource', 'https://mcp.sudo.food') on conflict (key) do update set value = excluded.value;`
   Tokens issued for another address are refused from then on; an assistant that holds one signs in again.
3. The deploy adds the custom domains from `env.production.routes`; the zone `sudo.food` must be active in the account first.

Check: `https://mcp.sudo.food/.well-known/oauth-protected-resource` names `"resource": "https://mcp.sudo.food"`; `https://sudo.food/v1/recipes` answers 308 to `https://api.sudo.food/v1/recipes`; `https://api.sudo.food/v1/recipes` answers 200; `https://api.sudo.food/` and `https://mcp.sudo.food/` show no site page.

## Free limits

sudo.food runs on free plans only. This section lists each free limit, what happens at the limit, and where to watch it.
Do a check of each item once a week after go-live, and after each spike in traffic.

### Cloudflare Workers Free

Source: <https://developers.cloudflare.com/workers/platform/limits/>.

- **Requests:** 100,000 a day for the account. Every request counts: the API, MCP, the sign-in pages, the photo routes, and every page and file of the site, because `wrangler.jsonc` sets `run_worker_first` so the API and MCP hosts never serve the site's files. A page view is one request for the page and one for each of its files (script, styles, fonts, photos) that the browser does not hold in its cache. At the limit, Cloudflare refuses all of them, the site included, until 00:00 UTC.
  Source: <https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/>.
  Watch: Cloudflare dashboard, **Workers & Pages**, **Overview**. The usage panel shows the requests of the day.
- **CPU time:** 10 ms for each request. A request that uses more fails.
  Watch: **Workers & Pages**, **sudofood**, **Metrics**, **CPU time**. Use `wrangler tail` to see the CPU time of one route.
- **Subrequests:** 50 for each request. A `fetch` to Supabase, GitHub or Turnstile is one subrequest. A request that tries more fails.
  The route with the most is `POST /v1/suggestions`. It uses at most 7: the sign-in keys, the session check, the handle, the claim, the GitHub token, the issue and the record. The daily cron uses 2.
- **Rate-limit bindings:** `READ_LIMIT` (120 a minute: API and MCP reads, pages, cook photos, `/mcp` GETs), `ASSET_LIMIT` (600 a minute: a page's scripts, styles, fonts and recipe photos) and `FORM_LIMIT` (20 a minute: web forms) in `wrangler.jsonc`. Each counts per cook with a checked sign-in, else per address. Cloudflare's documentation (checked 2026-12-09) gives no plan and no maximum number of bindings for them; each binding needs a `namespace_id` that no other binding in the account uses.
  Check: after the first deploy, send 121 reads in one minute from one address. The last read gets HTTP 429.
  One address at the read limit can use the 100,000 requests of the day: a Worker that answers 429 still counts the request. The zone's rate-limiting rule (see "Go live, in order") is the outer guard. Watch the requests panel for this.
- **Cron triggers:** 5 for the account. sudo.food uses 1.
  Check: **Workers & Pages**, **sudofood**, **Settings**, **Trigger events** shows the cron `17 4 * * *`.
  Watch: the Worker's logs. A failed run writes the line `cron: the daily upkeep failed`, and Cloudflare marks the run failed.

### Cloudflare Durable Objects (SQLite) Free

Source: <https://developers.cloudflare.com/durable-objects/platform/pricing/>.
Each limit below is for the account. The daily limits start again at 00:00 UTC.
At a limit, each operation of that type fails with an error. MCP stops. The REST API and the site continue to work.

- **Requests:** 100,000 a day. Each MCP request uses one or more.
- **Duration:** 13,000 GB-s a day. An MCP session uses duration while its object is active in memory.
- **Rows read:** 5,000,000 a day.
- **Rows written:** 100,000 a day.
- **Storage:** 5 GB in total. This is a cap, not a monthly allowance. (The 1 GB figure on some pages is for the key-value backend on the paid plan. It does not apply to SQLite objects on the free plan.)
  Watch: **Workers & Pages**, **Durable Objects**, **McpSession**, **Metrics**.

### Supabase Free

Source: <https://supabase.com/docs/guides/platform/billing-faq>.
Over a quota, Supabase sends a mail to the billing address and starts a grace period. If usage stays over the quota after the grace period, Supabase applies a Fair Use restriction to the whole organisation. API requests then get HTTP 402. Supabase can also pause projects or make databases read-only.
The restriction stops at the start of the next billing cycle. A second time over a quota gets no new grace period.

- **Database:** 500 MB. This is a billing quota, measured as the average daily size in the billing period. Over the quota, the Fair Use restriction above applies (HTTP 402), not read-only mode.
  Read-only mode is a different limit: it starts when the disk is about 95% full. The free disk is 2 GB.
  Source: <https://supabase.com/docs/guides/platform/database-size>.
  Watch: Supabase dashboard, the organisation's **Usage** page, **Database size**.
- **Storage:** 1 GB. Cook photos use it. At 300 photos of 5 MB a day, a flood fills it in about one day.
  Watch: the organisation's **Usage** page, **Storage size**. Look at the **photos** bucket in **Storage** too.
  The daily cron removes photos that no cook log points at. It removes at most `PHOTOS_SWEPT_PER_RUN` photos in one run.
- **Egress:** 5 GB uncached in each billing cycle (and 5 GB cached). Downloads from Storage count.
  The Worker keeps each cook photo in Cloudflare's cache after its first view, so only the first view of a photo in each Cloudflare location is egress (at most 5 MB). Photo views also count against `READ_LIMIT`. Egress can still come near the quota with many new photos viewed in many locations.
  Over the quota, the Fair Use restriction above applies.
  Source: <https://supabase.com/docs/guides/platform/manage-your-usage/egress>.
  Watch: the organisation's **Usage** page, **Total Egress**. Put the pointer on a day to see the egress of each service.
- **Pause:** Supabase pauses a free project after 7 days with no activity.
  The daily cron sends one query to the database, so the project stays active.
  Watch: the project's status on the Supabase dashboard. A failed cron run is the first sign.

### Resend Free

- **Mails:** 3,000 a month and 100 a day. Each sign-in code is one mail. At the limit, sign-in codes stop. Passkey sign-in continues to work.
  Watch: Resend dashboard, **Usage**.

### When a limit comes near

1. Find the cause in the metrics: a cook, an address or a route.
2. Lower the limit in `wrangler.jsonc` or in `private.settings`, if a limit can stop the cause.
3. Do not change to a paid plan. The owner decides each change of plan.
