#!/usr/bin/env bash
# Puts sudo.food's two edge rules on the zone: the rate limit, and the block of direct image transformations.
# Run it once at deploy, and again after any change here. Each rule replaces its own earlier copy (found by its
# description) and leaves every other rule of its phase alone.
# Needs CLOUDFLARE_ZONE_ID and CLOUDFLARE_API_TOKEN (permission: Zone WAF edit). With --dry-run it prints the
# requests and calls nothing.
set -euo pipefail

dry_run=false
case "${1:-}" in
  "") ;;
  --dry-run) dry_run=true ;;
  *) echo "Usage: scripts/edge-rules.sh [--dry-run]" >&2; exit 2 ;;
esac

for name in CLOUDFLARE_ZONE_ID CLOUDFLARE_API_TOKEN; do
  [ -n "${!name:-}" ] || { echo "Set $name, then run this again." >&2; exit 1; }
done

# The free plan allows one rule, characteristics ip.src and cf.colo.id, a period of 10 seconds and a block of 10 seconds.
# So the one rule covers all three hosts: it is the only edge guard for the site's sign-in and for MCP requests
# that carry no token. The Worker's own limits (ANON_READ_LIMIT, READ_LIMIT) guard what gets past it.
rate_rule=$(jq -n '{
  action: "block",
  description: "sudo.food: 40 requests per 10 s per address",
  expression: "(http.host in {\"sudo.food\" \"api.sudo.food\" \"mcp.sudo.food\"})",
  enabled: true,
  ratelimit: {
    characteristics: ["ip.src", "cf.colo.id"],
    period: 10,
    requests_per_period: 40,
    mitigation_timeout: 10
  }
}')

# The Worker resizes photos itself (fetch with cf.image, src/api/routes/attachments.ts), which this rule does not see.
# Without it, anyone can resize any photo of the zone through /cdn-cgi/image/ on any host, past the Worker's limits.
image_rule=$(jq -n '{
  action: "block",
  description: "sudo.food: no direct image transformations",
  expression: "starts_with(http.request.uri.path, \"/cdn-cgi/image/\")",
  enabled: true
}')

# The token goes to curl through a config on a pipe, so it never shows in the process list.
auth_config() { printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN"; }

put_rule() {
  local phase=$1 rule=$2
  local description url current others body answer
  description=$(jq -r '.description' <<<"$rule")
  url="https://api.cloudflare.com/client/v4/zones/$CLOUDFLARE_ZONE_ID/rulesets/phases/$phase/entrypoint"

  if $dry_run; then
    echo "It would read the rules of the zone's $phase phase, drop the rule described as '$description', add this one and PUT the list to:"
    echo "  $url"
    echo "$rule"
    return
  fi

  # No entrypoint yet answers 404: the phase has no rules.
  current=$(curl -sS --config <(auth_config) "$url")
  if [ "$(jq -r '.success' <<<"$current")" = "true" ]; then
    others=$(jq -c --arg description "$description" '[.result.rules // [] | .[] | select(.description != $description)]' <<<"$current")
  elif jq -e '[.errors[]?.code] | index(10003)' >/dev/null <<<"$current"; then
    others='[]'
  else
    echo "Cloudflare refused the read of $phase: $(jq -c '.errors' <<<"$current")" >&2
    exit 1
  fi

  body=$(jq -n --argjson others "$others" --argjson rule "$rule" '{rules: ($others + [$rule])}')
  answer=$(curl -sS --fail-with-body --config <(auth_config) -H "content-type: application/json" -X PUT "$url" --data "$body")
  echo "Rule '$description' is in place: $(jq -r '.result.rules | length' <<<"$answer") rule(s) in the phase."
}

$dry_run && echo "Dry run: no request is sent."
put_rule http_ratelimit "$rate_rule"
put_rule http_request_firewall_custom "$image_rule"
