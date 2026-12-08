#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

pnpm gen
pnpm typecheck
pnpm test

if [ -f supabase/config.toml ]; then
  pnpm db:start
  pnpm test:db
else
  echo "skip test:db: no supabase/config.toml yet"
fi

if [ -f site/requirements.txt ]; then
  pnpm build:site
  pnpm test:e2e
else
  echo "skip test:e2e: no site/requirements.txt yet"
fi
