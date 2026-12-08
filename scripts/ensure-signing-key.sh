#!/bin/sh
# Creates supabase/signing_keys.json (an ES256 key for local tokens) when it is missing.
# The file holds a private key: it is git-ignored and never leaves this machine.
set -eu
cd "$(dirname "$0")/.."

keys=supabase/signing_keys.json
grep -q '"kid"' "$keys" 2>/dev/null && exit 0

umask 077
echo '[]' > "$keys"
if ! out=$(supabase gen signing-key --algorithm ES256 --append --yes 2>&1); then
  rm -f "$keys"
  echo "$out" >&2
  exit 1
fi
