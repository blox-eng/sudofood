# sudo.food

Recipes your AI assistant can cook with you. Ask it what to make, and cook it step by step.

sudo.food is a site, a REST API and an MCP server, served by one Cloudflare Worker. In production the site is `https://sudo.food`, the API `https://api.sudo.food` and MCP `https://mcp.sudo.food` (the settings `PUBLIC_ORIGIN`, `API_URL` and `MCP_URL`). Locally, with `API_URL` and `MCP_URL` unset, the API is `http://api.localhost:8787` and MCP is `/mcp` on the site.

## Connect an assistant

The address is `https://mcp.sudo.food`. Every tool needs a sudo.food sign-in, which is free: you ask for an email link or a 6-digit code, and either one signs you in. The assistant opens the sign-in itself the first time.

- **Claude:** Settings, Connectors, Add custom connector. Paste the address.
- **ChatGPT:** add the address as a connector in developer mode.
- **Claude Code:** `claude mcp add --transport http sudofood https://mcp.sudo.food`, then `/mcp` to sign in.

Reading recipes without an account is on the REST API, `https://api.sudo.food` (its description is at `https://api.sudo.food/openapi.json`).

What sudo.food keeps about a tool call: for 90 days, the account, the tool, the time, the outcome, the duration and the name the client gives itself. Never the call's arguments, an email or a token.

## Develop

Needs Node 24 and pnpm (the version in `package.json`; `corepack enable` picks it).

```sh
pnpm install
pnpm dev     # http://localhost:8787
pnpm check   # generate, typecheck, test, database tests, browser tests
```

`pnpm dev` needs `.dev.vars` (git-ignored) with the Worker's secrets. `node scripts/dev-vars.mjs` writes one for the local stack when it is missing: the stack's secret key and Storage S3 keys, a random `AUTH_SECRET` and Cloudflare's always-pass Turnstile test secret. Sign in at http://localhost:8787/auth/sign-in; the code arrives in the mail catcher at http://localhost:54324.

Browser tests (`pnpm test:e2e`, Playwright) start the stack and `wrangler dev` themselves: one Worker as above on port 8787, and one on port 8788 with the API and MCP on hosts of their own (`api.localhost:8788`, `mcp.localhost:8788`), for the tests tagged `@hosts`. They need Chromium once: `pnpm exec playwright install --only-shell chromium`.

The database is a local Supabase stack in Docker (API on port 54321, Postgres on 54322, Studio on 54323, mail catcher on 54324). `pnpm check` starts it when it is not running and leaves it running for faster reruns.

```sh
pnpm db:start   # start the stack (creates a local signing key on first run)
pnpm test:db    # pgTAP tests in supabase/tests
pnpm db:reset   # re-apply supabase/migrations and supabase/seed.sql
pnpm db:stop    # stop the stack
```

## Licences

Code: MIT (`LICENSE`). Data, the starter library and every contribution: ODbL 1.0 for the database and DbCL 1.0 for its contents; photos CC BY-SA 4.0 (`LICENSE-DATA`, `library/LICENSE`, and https://sudo.food/docs/data/).
