# Go-live runbook

## Free limits

sudo.food runs on free plans only. This section lists each free limit, what happens at the limit, and where to watch it.
Do a check of each item once a week after go-live, and after each spike in traffic.

### Cloudflare Workers Free

- **Requests:** 100,000 a day for the account. Static pages, the API and MCP count. At the limit, Cloudflare refuses requests until 00:00 UTC.
  Watch: Cloudflare dashboard, **Workers & Pages**, **Overview**. The usage panel shows the requests of the day.
- **CPU time:** 10 ms for each request. A request that uses more fails.
  Watch: **Workers & Pages**, **sudofood**, **Metrics**, **CPU time**. Use `wrangler tail` to see the CPU time of one route.
- **Rate-limit bindings:** `READ_LIMIT` and `FORM_LIMIT` in `wrangler.jsonc`. Cloudflare does not say which plans include them.
  Check: after the first deploy, send 121 reads in one minute from one address. The last read gets HTTP 429.
  One address at the read limit can use the 100,000 requests of the day. Watch the requests panel for this.
- **Cron triggers:** 5 for the account. sudo.food uses 1.
  Check: **Workers & Pages**, **sudofood**, **Settings**, **Trigger events** shows the cron `17 4 * * *`.
  Watch: the Worker's logs. A failed run writes the line `cron: the daily upkeep failed`, and Cloudflare marks the run failed.

### Cloudflare Durable Objects (SQLite) Free

- **Requests:** 100,000 a day. Each MCP request uses one or more.
  At the limit, MCP stops. The REST API and the site continue to work.
- **Storage:** 5 GB for the account.
  Watch: **Workers & Pages**, **Durable Objects**, **McpSession**, **Metrics**.

### Supabase Free

- **Database:** 500 MB. At the limit, the database goes into read-only mode.
  Watch: Supabase dashboard, the organisation's **Usage** page, **Database size**.
- **Storage:** 1 GB. Cook photos use it. At 300 photos of 5 MB a day, a flood fills it in about one day.
  Watch: the organisation's **Usage** page, **Storage size**. Look at the **photos** bucket in **Storage** too.
  The daily cron removes photos that no cook log points at. It removes at most `PHOTOS_SWEPT_PER_RUN` photos in one run.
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
