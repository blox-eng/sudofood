#!/usr/bin/env bash
# Puts sudo.food's one edge rate-limit rule on the zone. Run it once at deploy, and again after any change here.
# It replaces its own earlier rule (found by its description) and leaves every other rule of the phase alone.
# Needs CLOUDFLARE_ZONE_ID and CLOUDFLARE_API_TOKEN (permission: Zone WAF edit). With --dry-run it prints the
# request and calls nothing.
set -euo pipefail

description="sudo.food: 40 requests per 10 s per address"
# The free plan allows one rule, characteristics ip.src and cf.colo.id, a period of 10 seconds and a block of 10 seconds.
# So the one rule covers all three hosts: it is the only edge guard for the site's sign-in and for MCP requests
# that carry no token. The Worker's own limits (ANON_READ_LIMIT, READ_LIMIT) guard what gets past it.
expression='(http.host in {"sudo.food" "api.sudo.food" "mcp.sudo.food"})'

dry_run=false
case "${1:-}" in
  "") ;;
  --dry-run) dry_run=true ;;
  *) echo "Usage: scripts/edge-rate-rule.sh [--dry-run]" >&2; exit 2 ;;
esac

for name in CLOUDFLARE_ZONE_ID CLOUDFLARE_API_TOKEN; do
  [ -n "${!name:-}" ] || { echo "Set $name, then run this again." >&2; exit 1; }
done

rule=$(jq -n --arg description "$description" --arg expression "$expression" '{
  action: "block",
  description: $description,
  expression: $expression,
  enabled: true,
  ratelimit: {
    characteristics: ["ip.src", "cf.colo.id"],
    period: 10,
    requests_per_period: 40,
    mitigation_timeout: 10
  }
}')

url="https://api.cloudflare.com/client/v4/zones/$CLOUDFLARE_ZONE_ID/rulesets/phases/http_ratelimit/entrypoint"

if $dry_run; then
  echo "Dry run: no request is sent."
  echo "It would read the rules of the zone's http_ratelimit phase, drop the rule described as '$description', add this one and PUT the list to:"
  echo "  $url"
  echo "$rule"
  exit 0
fi

# The token goes to curl through a config on a pipe, so it never shows in the process list.
auth_config() { printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN"; }

call() {
  curl -sS --fail-with-body --config <(auth_config) -H "content-type: application/json" "$@"
}

# No entrypoint yet answers 404: the phase has no rules.
current=$(curl -sS --config <(auth_config) "$url")
if [ "$(jq -r '.success' <<<"$current")" = "true" ]; then
  others=$(jq -c --arg description "$description" '[.result.rules // [] | .[] | select(.description != $description)]' <<<"$current")
elif jq -e '[.errors[]?.code] | index(10003)' >/dev/null <<<"$current"; then
  others='[]'
else
  echo "Cloudflare refused the read: $(jq -c '.errors' <<<"$current")" >&2
  exit 1
fi

body=$(jq -n --argjson others "$others" --argjson rule "$rule" '{rules: ($others + [$rule])}')
answer=$(call -X PUT "$url" --data "$body")
echo "Rule '$description' is in place: $(jq -r '.result.rules | length' <<<"$answer") rule(s) in the phase."
