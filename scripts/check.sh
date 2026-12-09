#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

pnpm gen
pnpm typecheck
pnpm test

if [ -f supabase/config.toml ]; then
  pnpm db:start
  pnpm db:reset
  pnpm test:db
else
  echo "skip test:db: no supabase/config.toml yet"
fi

if [ -f site/requirements.txt ]; then
  pnpm build:site
else
  echo "skip build:site: no site/requirements.txt yet (wrangler dev serves the stub dist/)"
fi

if ls e2e/*.spec.ts > /dev/null 2>&1; then
  pnpm test:e2e
else
  echo "skip test:e2e: no tests in e2e/ yet"
fi
