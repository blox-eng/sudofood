<img src="site/overrides/favicon.svg" alt="sudo.food" width="96">

# sudo.food

**Give your agents root access to the kitchen.**

I love to cook. I hate maintaining recipes and their 1000 variations.

sudo.food is an open cookbook your assistant cooks from. Claude, ChatGPT, Cursor, whatever. You cook by feel. Your assistant writes it down, does the grams and swaps what you're out of. sudo.food keeps every version. Recipes in grams, fitted to your kitchen, versioned when they get better.

No app. No subscription. No ads. No bullshit.

[![CI](https://github.com/blox-eng/sudofood/actions/workflows/ci.yml/badge.svg)](https://github.com/blox-eng/sudofood/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/blox-eng/sudofood)](https://github.com/blox-eng/sudofood/releases)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-green)](LICENSE)
[![MCP](https://img.shields.io/badge/MCP-mcp.sudo.food-blue)](https://mcp.sudo.food)

```
$ sudo food carbonara --for 2
[sudo] password for chef: ********
chef is in the sudoers file. This incident will be reported to your stomach.
```

It's not a shell command. Say it to your assistant.

## Connect any assistant

The address is `https://mcp.sudo.food`. It works the same in any assistant:

1. Add a remote MCP server.
2. Paste the address.
3. Sign in with your email when it asks. It's free: an email link or a 6-digit code.

An assistant without remote MCP can't reach sudo.food yet.

- **Claude:** Settings, Connectors, Add custom connector. Paste the address.
- **ChatGPT:** custom MCP servers are for ChatGPT Business or Enterprise/Edu on the web. On Business, admins and owners create the plugin. Steps are on https://sudo.food.
- **Claude Code:** `claude mcp add --transport http sudofood https://mcp.sudo.food`, then `/mcp` to sign in.

Or paste this into your assistant:

> You can cook with sudo.food. Add `https://mcp.sudo.food` as a remote MCP server and sign in with my email. First ask me what I cook with and save my kitchen. Then find a recipe that fits, scale it to how many we are, and walk me through it step by step. Ask me at each checkpoint. When we're done, save what worked.

Reading recipes without an account is on the REST API, `https://api.sudo.food` (its description is at `https://api.sudo.food/openapi.json`).

What sudo.food keeps about a tool call: for 90 days, the account, the tool, the time, the outcome, the duration and the name the client gives itself. Never the call's arguments, an email or a token.

## Run it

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

## Contribute

Open an issue first. Small PRs with a test are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Found a security hole? [SECURITY.md](SECURITY.md). Everyone here follows the [code of conduct](CODE_OF_CONDUCT.md).

## Licences

Code: MIT (`LICENSE`). Data, the starter library and every contribution: ODbL 1.0 for the database and DbCL 1.0 for its contents; photos CC BY-SA 4.0 (`LICENSE-DATA`, `library/LICENSE`, and https://sudo.food/docs/data/).
