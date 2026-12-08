#!/bin/sh
# Starts the local Supabase stack unless it is already running. Stop it with `pnpm db:stop`.
set -eu
cd "$(dirname "$0")/.."

sh scripts/ensure-signing-key.sh
supabase status > /dev/null 2>&1 && exit 0

log=supabase/.temp/start.log
mkdir -p supabase/.temp
if ! supabase start > "$log" 2>&1; then
  cat "$log"
  exit 1
fi
# A stack restored from its backup skips config.toml's buckets; this creates any that are missing.
supabase seed buckets --local > "$log" 2>&1 || { cat "$log"; exit 1; }
