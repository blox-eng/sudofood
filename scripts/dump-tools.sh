#!/bin/sh
# Saves the cook's and the owner's MCP tools/list from the local Worker, and its instructions, under
# docs/evals with a label, and prints each list's size: the UTF-8 bytes of its compact JSON.
# Usage: sh scripts/dump-tools.sh <label>
set -eu
cd "$(dirname "$0")/.."

label="${1:?Usage: sh scripts/dump-tools.sh <label>}"
out=$(mktemp)
trap 'rm -f "$out"' EXIT

# Vitest hides a passed test's console lines unless told otherwise.
DUMP_TOOLS=1 pnpm vitest run tests/mcp-tools-dump.test.ts --silent=false > "$out"

# printf with no newline keeps each file the exact bytes it measures.
save() {
  line=$(sed -n "s/^$1 //p" "$out")
  if [ -z "$line" ]; then
    echo "The dump printed no '$1' line. Its output:" >&2
    cat "$out" >&2
    exit 1
  fi
  printf '%s' "$line" > "$2"
}

mkdir -p docs/evals
for who in cook owner; do
  file="docs/evals/tools-$who-$label.json"
  save "TOOLS_JSON $who" "$file"
  echo "$file: $(wc -c < "$file") bytes"
done
save INSTRUCTIONS_JSON "docs/evals/instructions-$label.json"
