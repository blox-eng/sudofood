#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

pnpm gen
pnpm typecheck

# Vitest's Worker serves the built site (tests/hosts.test.ts checks what it holds), so it builds first.
if [ -f site/requirements.txt ]; then
  pnpm build:site
else
  echo "skip build:site: no site/requirements.txt yet (wrangler dev serves the stub dist/)"
fi

# Vitest runs against the database, so a changed migration applies before it.
pnpm db:start
pnpm db:reset
pnpm test
pnpm test:db

if ls e2e/*.spec.ts > /dev/null 2>&1; then
  pnpm test:e2e
else
  echo "skip test:e2e: no tests in e2e/ yet"
fi
