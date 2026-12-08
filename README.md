# sudo.food

Recipes your AI assistant can cook with you. Ask it what to make, cook it step by step, and your cook log lands on sudo.food for everyone.

sudo.food is a REST API under `/v1` and an MCP server under `/mcp`, served by one Cloudflare Worker.

## Develop

Needs Node 24 and pnpm (the version in `package.json`; `corepack enable` picks it).

```sh
pnpm install
pnpm dev     # http://localhost:8787
pnpm check   # generate, typecheck, test, database tests
```

The database is a local Supabase stack in Docker (API on port 54321, Postgres on 54322, Studio on 54323, mail catcher on 54324). `pnpm check` starts it when it is not running and leaves it running for faster reruns.

```sh
pnpm db:start   # start the stack (creates a local signing key on first run)
pnpm test:db    # pgTAP tests in supabase/tests
pnpm db:reset   # re-apply supabase/migrations and supabase/seed.sql
pnpm db:stop    # stop the stack
```

## Licences

Code: MIT (`LICENSE`). Recipes: CC BY-SA 4.0 (`recipes/LICENSE`).
