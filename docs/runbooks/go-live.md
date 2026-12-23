# Go-live runbook

## Go live, in order

Do the steps in this order. Each step waits for the owner's yes. Do the check of each step before you start the next step. If a check fails, stop. Do not go to the next step.

One Worker answers on three hosts: the site and sign-in on `sudo.food`, REST at the root of `api.sudo.food`, and MCP at the root of `mcp.sudo.food`.
The zone `sudo.food` is active on Cloudflare. There is no `workers.dev` stage: `env.production` sets `workers_dev: false`, and the first deploy goes straight to the three custom domains.

Some commands use these shell variables. Set them first, in your own shell only. Do not write their values into the repository.

```sh
ORG=<the owner's GitHub organisation>
REF=<the Supabase project ref>
SUPABASE_ACCESS_TOKEN=<a Supabase access token, scoped to this project>   # for the Management API
SECRET_KEY=<the Supabase project's secret key, sb_secret_...>
```

### Before step 1: secrets and tokens

**Hand over a secret without pasting it.** The owner saves each secret in a file, typed blind, never into a chat:
`mkdir -p -m 700 ~/.config/sudofood && read -rs T && printf %s "$T" > ~/.config/sudofood/<name> && chmod 600 ~/.config/sudofood/<name> && unset T`
The person who runs the steps reads it from there, for example `SUPABASE_ACCESS_TOKEN=$(cat ~/.config/sudofood/supabase-access-token)`.

**The Supabase token.** The owner's token is scoped to this project (`sbp_...`). It does these steps:
- Read the project (step 6.1) and run SQL through the Management API (step 6.5).
- Read the auth config, and write it in steps 7.1, 7.3, 7.4, 8.5 and 8.6.
It was missing these permissions, so their values come from the dashboard:
- `GET /v1/projects/$REF/api-keys` needs `api_gateway_keys_read`. Take the publishable key (step 12.1) and the secret key from **Project Settings**, **API Keys**.
- The pooler config needs `database_pooling_config_read`. Take the Session pooler URL (step 2.2) from **Connect**, **Session pooler**.

**No Supabase CLI login.** The CLI refuses a project-scoped token for `supabase login` and for `--remote=<ref>`. Over SSH, `supabase login` can also hang on a locked desktop keyring. Do not log in: the Management API calls take `SUPABASE_ACCESS_TOKEN` from the shell, and the migrations take a postgres URL (step 6.3), which needs no token.

### 1. GitHub: the repository

1. Create the repository `sudofood` in the owner's organisation. Make it public.
   `gh repo create "$ORG/sudofood" --public --source . --remote origin --push`
   Check: `gh repo view "$ORG/sudofood" --json visibility -q .visibility` shows `PUBLIC`.
2. Protect `main`. Require the CI check `check` and a pull request. Block force pushes and deletion.
   ```sh
   gh api -X PUT "repos/$ORG/sudofood/branches/main/protection" --input - <<'JSON'
   {"required_status_checks": {"strict": true, "contexts": ["check"]}, "enforce_admins": false,
    "required_pull_request_reviews": {"required_approving_review_count": 0}, "restrictions": null,
    "allow_force_pushes": false, "allow_deletions": false}
   JSON
   ```
   Check: `gh api "repos/$ORG/sudofood/branches/main/protection" -q '.required_status_checks.contexts'` shows `["check"]`.
3. Open a test pull request with a one-line change. Make sure that CI is green. Close the pull request.
   Check: `gh pr checks <number> --repo "$ORG/sudofood"` shows `check pass`.

### 2. GitHub: the environment `production`

1. Create the environment `production`. Let only `main` deploy to it.
   `gh api -X PUT "repos/$ORG/sudofood/environments/production" -F "deployment_branch_policy[protected_branches]=false" -F "deployment_branch_policy[custom_branch_policies]=true"`
   `gh api -X POST "repos/$ORG/sudofood/environments/production/deployment-branch-policies" -f name=main`
   Check: `gh api "repos/$ORG/sudofood/environments/production/deployment-branch-policies" -q '.branch_policies[].name'` shows only `main`.
2. Add the three secrets as environment secrets, not repository secrets. Each command asks for the value.
   `for name in CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID SUPABASE_DB_URL; do gh secret set "$name" --env production --repo "$ORG/sudofood"; done`
   - `CLOUDFLARE_API_TOKEN`: these permissions only: Workers Scripts Edit, Workers Routes Edit and Zone Read for `sudo.food`, and Account Settings Read.
   - `CLOUDFLARE_ACCOUNT_ID`: the account that holds the zone `sudo.food`.
   - `SUPABASE_DB_URL`: the **Session pooler** connection string, with the database password in it (dashboard, **Connect**, **Session pooler**: port `5432`, user `postgres.<ref>`). The db push uses it, and no token: the Supabase CLI refuses a project-scoped token for `--remote=<ref>`. GitHub's runners have no IPv6, and the direct host `db.<ref>.supabase.co` has only IPv6, so use the pooler, not the direct URL. URL-encode each special character of the password (`@` is `%40`, `#` is `%23`, `/` is `%2F`, `:` is `%3A`).
   Check: `gh secret list --env production --repo "$ORG/sudofood"` shows the five names. `gh secret list --repo "$ORG/sudofood"` shows none of them. Step 10 adds one more, and "Switch photos on" two more, once Supabase has made them.

### 3. Remove what the old GitHub App left

sudo.food no longer opens GitHub issues, so it has no GitHub App and no GitHub secrets.
1. Remove the Worker secrets `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY` and `GITHUB_REPOSITORY`, where an earlier attempt set them:
   `for name in GITHUB_APP_ID GITHUB_APP_INSTALLATION_ID GITHUB_APP_PRIVATE_KEY GITHUB_REPOSITORY; do pnpm exec wrangler secret delete "$name" --env production; done`
2. If the App `sudofood-bot` was made, uninstall it from the repository and delete it in the organisation's settings. Delete any of its private key files.
Check: `pnpm exec wrangler secret list --env production` shows no name that starts with `GITHUB_`.

### 4. Cloudflare: two Turnstile widgets

Make two widgets, both **Managed**, both for the hostname `sudo.food` only:
- `sudofood-signin`: the sign-in form and the passkey sign-in. Its secret goes to Supabase's captcha only (step 7.3). Supabase checks only the secret, not the widget's action or hostname, so this widget must be used nowhere else.
- `sudofood-forms`: the code, report (`/report/<cook id>`) and photo forms. Its secret is the Worker secret `TURNSTILE_SECRET` (step 10). The Worker checks the action, the hostname and the address of each token.
Check: the Turnstile dashboard shows the two widgets, each with the one hostname `sudo.food`.

### 5. Cloudflare: Access on `/admin`

1. In Zero Trust, add a self-hosted application for `sudo.food`, path `admin`. Add one policy: **Allow**, **Emails**, the owner's own address.
2. Write down the application's **Application Audience (AUD) Tag** and the team domain (`https://<team>.cloudflareaccess.com`). They are `ACCESS_AUD` and `ACCESS_TEAM_DOMAIN` in step 10.
Check (after step 12): `curl -s -o /dev/null -w '%{http_code}\n' https://sudo.food/admin` shows `302` (the Access login). A sign-in with another address is refused. The Worker checks Access's token too, so `/admin` stays shut without this rule.

### 6. Supabase: the project

1. The owner creates the project in their own Supabase organisation, on the Free plan. Select a region in the EU, near the cooks (for example Frankfurt, `eu-central-1`). The region cannot change later.
   Check: `curl -s -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" "https://api.supabase.com/v1/projects/$REF" | jq '{region, status}'` shows the region and `ACTIVE_HEALTHY`.
2. Make sure that the project signs with an asymmetric key. New projects sign with ES256 already. The Worker takes ES256 and RS256 only.
   Check: `curl -s "https://$REF.supabase.co/auth/v1/.well-known/jwks.json" | jq '[.keys[].alg]'` shows `"ES256"`.
   If it shows no ES256 key, open **Project Settings**, **JWT Keys** in the dashboard. Create a standby key of type ECC (P-256), then rotate to it. Do the check again.
3. Apply the migrations with a postgres URL. No link and no token are needed. Use the Session pooler URL (step 2.2). From a machine with IPv6, the direct URL `postgresql://postgres:<password>@db.$REF.supabase.co:5432/postgres` works too. URL-encode the special characters of the password.
   `pnpm exec supabase db push --remote="<the Session pooler URL>"`
   Check: `pnpm exec supabase migration list --remote="<the Session pooler URL>"` shows each migration of `supabase/migrations` as applied on the remote.
4. Set the token audience to the MCP host, exactly (no trailing slash). In the dashboard **SQL Editor**, run:
   `insert into private.settings (key, value) values ('mcp_resource', 'https://mcp.sudo.food') on conflict (key) do update set value = excluded.value;`
   Check: `select value from private.settings where key = 'mcp_resource';` shows `https://mcp.sudo.food`. Tokens for another audience are refused from then on.
5. Create the private bucket `attachments`, 5 MiB a file (the photo limit), any type: the Worker checks each file's type when the upload is confirmed, so a file that fails gets its answer there. The storage ceiling counts each upload on its way as 5 MiB, so the bucket must take no more. `supabase/config.toml` makes it for local runs only. Run this SQL through the Management API:
   ```sh
   curl -sS --fail-with-body -X POST "https://api.supabase.com/v1/projects/$REF/database/query" \
     -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" -H "content-type: application/json" --data @- <<'JSON'
   {"query": "insert into storage.buckets (id, name, public, file_size_limit) values ('attachments', 'attachments', false, 5242880);"}
   JSON
   ```
   Check: `curl -s "https://$REF.supabase.co/storage/v1/bucket/attachments" -H "Authorization: Bearer $SECRET_KEY" -H "apikey: $SECRET_KEY" | jq '{public, file_size_limit}'` shows `false` and `5242880`.
6. Photos can wait: sudo.food goes live without this step, and photos answer `503 photos-not-ready` ("Photos aren't switched on yet. Everything else works.") until "Switch photos on" below is done. Turn on Storage's S3 connection and make the Worker's S3 access key: **Storage**, **Settings**, **S3 Connection**, **Enable connection**, then **New access key** with the description `sudofood worker`. Copy the access key id and the secret access key into the owner's password manager: Supabase shows the secret once. They become the Worker secrets `SUPABASE_S3_ACCESS_KEY_ID` and `SUPABASE_S3_SECRET_ACCESS_KEY` (step 10). The key can read and write every bucket, so it goes only to the Worker and to the deploy's photo upload (step 10).
   The region is done: `eu-central-1`, in part 3 of the open door.
   Check: the page lists the key, and its endpoint is `https://$REF.supabase.co/storage/v1/s3` (or `https://$REF.storage.supabase.co/storage/v1/s3`). The Worker signs addresses for `<SUPABASE_URL>/storage/v1/s3`.

### 7. Supabase: Auth

The hosted settings must match `supabase/config.toml`, except for the local addresses and the local test keys. Steps 1, 3 and 4 use the Management API. Read the settings first with the check command below, and use the names that it shows. If a name is different, stop and correct this runbook.

1. Send the settings:
   ```sh
   curl -sS --fail-with-body -X PATCH "https://api.supabase.com/v1/projects/$REF/config/auth" \
     -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" -H "content-type: application/json" --data @- <<JSON
   {"site_url": "https://sudo.food",
    "uri_allow_list": "https://claude.ai/api/mcp/auth_callback,https://chatgpt.com/connector_platform_oauth_redirect,https://chatgpt.com/connector/oauth/*",
    "jwt_exp": 600, "disable_signup": false, "external_email_enabled": true, "mailer_autoconfirm": false,
    "mailer_otp_length": 6, "mailer_otp_exp": 3600,
    "hook_custom_access_token_enabled": true,
    "hook_custom_access_token_uri": "pg-functions://postgres/private/custom_access_token_hook",
    "rate_limit_verify": 30, "rate_limit_otp": 30}
   JSON
   ```
   - `mailer_otp_exp` is 3600 seconds: the link and the code of one sign-in mail work once, for 1 hour (`supabase/config.toml` has `otp_expiry = 3600`).
   - The redirect allow-list holds the callbacks of `data/assistant-hosts.json` (Claude and ChatGPT). Read that file again first. If it changed, use its addresses.
   - The mail templates and subjects are not here: on the Free plan with Supabase's own mail, Supabase refuses them ("Email template modification is not available for free tier projects using the default email provider", `entitlement_required`). Step 8.6 sets them, after custom SMTP is on.
   - The hook address `pg-functions://postgres/private/custom_access_token_hook` was accepted as it is at go-live.
   - `--fail-with-body` makes a refused PATCH exit with an error and print Supabase's answer. If it does, stop: none of the settings above were saved.
   - The mail limit is not here: Supabase changes it only once custom SMTP is on, so step 8.5 sets it.
   - The rate limits: 30 code checks and 30 code requests in 5 minutes, Supabase's defaults. Supabase counts them for each address, but the Worker calls Supabase itself, so all cooks who sign in through `sudo.food` share one count. A busy hour must fit in it, so do not lower them. The guards for each cook are the Worker's: `FORM_LIMIT` for each address, the Turnstile widget and the counter of wrong codes. The local stack does not apply these limits, so this step is their only test.
   - Supabase can count each cook's own address instead (**Enable IP address forwarding**, header `Sb-Forwarded-For`), but only on calls made with the secret key, and Supabase skips its captcha on those calls. Leave it off.
   Check: `curl -s "https://api.supabase.com/v1/projects/$REF/config/auth" -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" | jq '{site_url, uri_allow_list, jwt_exp, mailer_otp_length, mailer_otp_exp, mailer_autoconfirm, hook_custom_access_token_enabled, hook_custom_access_token_uri, rate_limit_verify, rate_limit_otp}'` shows each value above.
2. The access-token hook points at a function in the schema `private`. If the API or the dashboard refuses a function outside `public`, do not move it to `public`, because the API exposes `public`. Instead, add a migration with a wrapper `public.custom_access_token_hook` that calls the `private` one, revoke it from `anon`, `authenticated` and `public`, and grant it to `supabase_auth_admin` only. Then point the hook at the wrapper.
   Check: in step 13, a token that an assistant gets carries `"aud": "https://mcp.sudo.food"`. Without the hook, it carries `"authenticated"` and the Worker refuses it.
3. Turn on Supabase's captcha with the **sign-in** Turnstile widget's secret (step 4). Its tokens go only to Supabase; the Worker never sees this secret.
   `curl -sS --fail-with-body -X PATCH "https://api.supabase.com/v1/projects/$REF/config/auth" -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" -H "content-type: application/json" -d '{"security_captcha_enabled":true,"security_captcha_provider":"turnstile","security_captcha_secret":"<the sudofood-signin secret>"}'`
   Check: `curl -s "https://api.supabase.com/v1/projects/$REF/config/auth" -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" | jq '{security_captcha_enabled, security_captcha_provider}'` shows `true` and `turnstile`. The deploy does not check it: the Worker passes the sign-in token to Supabase unchecked, so this weekly check is the only guard.
   Check: a code request with no token is refused.
   `curl -s -X POST "https://$REF.supabase.co/auth/v1/otp" -H "apikey: <the publishable key>" -H "content-type: application/json" -d '{"email":"nobody@example.com","create_user":false}' | jq -r .error_code` shows `captcha_failed`.
4. Turn on passkeys and the OAuth 2.1 server, with dynamic client registration and the consent path, in one PATCH:
   ```sh
   curl -sS --fail-with-body -X PATCH "https://api.supabase.com/v1/projects/$REF/config/auth" \
     -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" -H "content-type: application/json" --data @- <<'JSON'
   {"passkey_enabled": true, "webauthn_rp_id": "sudo.food", "webauthn_rp_display_name": "sudo.food",
    "webauthn_rp_origins": "https://sudo.food",
    "oauth_server_enabled": true, "oauth_server_allow_dynamic_registration": true,
    "oauth_server_authorization_path": "/auth/consent"}
   JSON
   ```
   - `webauthn_rp_origins` is one string. Separate more origins with commas.
   - Email sign-in is on (step 1) and passwords are not used; migration 0002 refuses any password.
   - Or, in the dashboard: **Authentication**, **Sign In / Providers**, **Passkeys** (WebAuthn): on, relying party ID `sudo.food`, display name `sudo.food`, origin `https://sudo.food`. Then **Authentication**, **OAuth Server**: turn on the OAuth 2.1 server and **Dynamic client registration**, and set the authorization path to `/auth/consent`.
   Check: `curl -s "https://api.supabase.com/v1/projects/$REF/config/auth" -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" | jq '{passkey_enabled, webauthn_rp_id, webauthn_rp_display_name, webauthn_rp_origins, oauth_server_enabled, oauth_server_allow_dynamic_registration, oauth_server_authorization_path}'` shows `true`, `sudo.food`, `sudo.food`, `https://sudo.food`, `true`, `true` and `/auth/consent`.
5. Check that the passkeys and the OAuth server answer.
   Check: on `https://sudo.food/auth/account` after step 12, **Add a passkey** adds a passkey, and **Sign in with a passkey** signs in.
   Check: `curl -s "https://$REF.supabase.co/auth/v1/.well-known/oauth-authorization-server" | jq '{authorization_endpoint, registration_endpoint}'` shows `https://$REF.supabase.co/auth/v1/oauth/authorize` and `https://$REF.supabase.co/auth/v1/oauth/clients/register`. The metadata names Supabase's own authorize address; the consent path is only where that address sends the cook next. Step 13.3 then sees the redirect to `https://sudo.food/auth/consent` itself.
6. Compare the hosted settings with `supabase/config.toml`, section by section: `[auth]`, `[auth.email]`, `[auth.rate_limit]`, `[auth.captcha]`, `[auth.passkey]`, `[auth.webauthn]`, `[auth.oauth_server]`, `[auth.hook.custom_access_token]` and the bucket. Compare `email_sent` and the mail templates and subjects after steps 8.5 and 8.6, which set them. Only these may differ: the addresses (`localhost` becomes `sudo.food`), the captcha secret and the signing key.
   Check: write "hosted settings: match, checked on <date>" in the pull request of the first deploy.

### 8. Resend

1. In the owner's Resend account, add the sending domain `sudo.food`.
2. Add each DNS record that Resend shows to the zone `sudo.food` in Cloudflare. Set each one to **DNS only** (grey cloud), not proxied.
   Check: `dig +short TXT resend._domainkey.sudo.food` shows the DKIM key, and Resend shows the domain as **Verified**.
3. Make an API key with **Sending access** for `sudo.food` only.
4. In Supabase, open **Authentication**, **Emails**, **SMTP Settings**. Turn on custom SMTP: host `smtp.resend.com`, port `465`, user `resend`, password the API key, sender `sudo.food <code@sudo.food>`.
   Check: sign in on `https://sudo.food/auth/sign-in` after steps 8.6 and 12. A mail with the subject `Sign in to sudo.food`, a link and a 6-digit code arrives from `code@sudo.food`.
5. Now that custom SMTP is on, set the mail limit: 10 mails an hour for the project (Resend's free plan sends 100 a day).
   `curl -sS --fail-with-body -X PATCH "https://api.supabase.com/v1/projects/$REF/config/auth" -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" -H "content-type: application/json" -d '{"rate_limit_email_sent":10}'`
   Check: `curl -s "https://api.supabase.com/v1/projects/$REF/config/auth" -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" | jq .rate_limit_email_sent` shows `10`.
6. Now that custom SMTP is on, set the mail templates and subjects. Supabase refuses them on the Free plan while it sends the mail itself. The template holds a link to `/auth/link` and the 6-digit code, and both come from one token: the first one used signs in, and the other stops working.
   ```sh
   template=$(jq -Rs . supabase/templates/code.html)
   curl -sS --fail-with-body -X PATCH "https://api.supabase.com/v1/projects/$REF/config/auth" \
     -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" -H "content-type: application/json" --data @- <<JSON
   {"mailer_subjects_magic_link": "Sign in to sudo.food", "mailer_subjects_confirmation": "Sign in to sudo.food", "mailer_otp_exp": 3600,
    "mailer_templates_magic_link_content": $template, "mailer_templates_confirmation_content": $template}
   JSON
   ```
   The mail templates carry the link (`{{ .TokenHash }}`) and the code (`{{ .Token }}`). The default template sends a link only, so cooks in a client that opens the sign-in in a pop-up would get no code.
   Check: `curl -s "https://api.supabase.com/v1/projects/$REF/config/auth" -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" | jq -r .mailer_templates_magic_link_content | grep -c -e '{{ .Token }}' -e '{{ .TokenHash }}'` shows `2`, and `... | jq '{mailer_subjects_magic_link, mailer_subjects_confirmation, mailer_otp_exp}'` shows `Sign in to sudo.food` twice and `3600`.

### 9. Cloudflare: Email Routing

This step is done: mail to `hello@sudo.food` and `supabase@sudo.food` goes to the owner's inbox. The destination address is only in Cloudflare.
Check: send a mail to `hello@sudo.food`. It arrives in the owner's inbox.

### 10. Cloudflare: Worker secrets, before the first deploy

`secrets.required` in `wrangler.jsonc` stops a deploy that has no value for a secret. Set these six first. Each command asks for the value. The two Storage S3 keys are not required: they come with "Switch photos on" below.

```sh
for name in AUTH_SECRET TURNSTILE_SECRET SUPABASE_SECRET_KEY ACCESS_TEAM_DOMAIN ACCESS_AUD OWNER_EMAIL; do
  pnpm exec wrangler secret put "$name" --env production
done
```

- `AUTH_SECRET`: 32 random bytes. Make it with `openssl rand -base64 32`.
- `TURNSTILE_SECRET`: the `sudofood-forms` widget's secret. Never the `sudofood-signin` one.
- `SUPABASE_SECRET_KEY`: the project's secret key.
- `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`: from step 5.
- `OWNER_EMAIL`: the owner's own address, as Access gives it.
Check: `pnpm exec wrangler secret list --env production` shows the six names.

The deploy uploads the starter library's photos after the migrations (`pnpm seed:photos`, `scripts/seed-library-photos.ts`) once photos are switched on. Add `SUPABASE_SECRET_KEY` to the GitHub environment `production` too, with the same value:

```sh
gh secret set SUPABASE_SECRET_KEY --env production --repo "$ORG/sudofood"
```

Check: `gh secret list --env production --repo "$ORG/sudofood"` shows six names: the five of step 2 and this one. Until the two S3 keys are added there, the deploy's photo step prints a warning and the deploy goes on.

### 11. Cloudflare: the zone's edge rules

The free plan has one rate-limiting rule, with one period (10 seconds) and one block time (10 seconds). It is the outer guard for the 100,000 Worker requests of the day: a request that the rule blocks never reaches the Worker, so it does not count.
Rule shape (2026-12-11, chosen at the MCP deploy; kept 2026-12-13): one rule for all three hosts, `sudo.food`, `api.sudo.food` and `mcp.sudo.food`, at 40 requests per 10 seconds per address in each Cloudflare data centre, blocked for 10 seconds. It is the only edge guard for the site's sign-in and for requests to `mcp.sudo.food` that carry no token. The Worker's own limits (`ANON_READ_LIMIT`, `READ_LIMIT`) guard what gets past it.
The second rule (2026-12-23) blocks every request whose path starts with `/cdn-cgi/image/`, on every host. The Worker resizes photos itself, through `fetch` with `cf.image`, and the rule does not see those requests. Without the rule, anyone can resize any photo of the zone through that path, past the Worker's limits.
`scripts/edge-rules.sh` puts both rules on the zone. Each rule replaces its own earlier copy, found by its description (`sudo.food: 40 requests per 10 s per address`, `sudo.food: no direct image transformations`), and keeps any other rule, so run it again after any change to it. When the rules are already in place, a run changes nothing.
1. Make an API token with **Zone WAF: Edit** for the zone `sudo.food`, and find the zone id (the zone's **Overview** page, right column). Set both in your own shell only: `CLOUDFLARE_ZONE_ID` and `CLOUDFLARE_API_TOKEN`.
2. Read what it would do: `scripts/edge-rules.sh --dry-run`.
   Check: it prints two request addresses and two rules, and sends nothing.
3. Delete the dashboard rule of an earlier go-live, if one exists: the free plan holds one rule, and Cloudflare refuses the second.
4. Run it once, after step 12 has created the hosts: `scripts/edge-rules.sh`.
   Check: it prints `Rule 'sudo.food: 40 requests per 10 s per address' is in place: 1 rule(s) in the phase.` and `Rule 'sudo.food: no direct image transformations' is in place`.
5. Check that the rate rule blocks: `for i in $(seq 60); do curl -s -o /dev/null -w '%{http_code} ' https://api.sudo.food/recipes; done` shows `200` at first and `429` at the end.
6. Check that the image rule blocks: `curl -s -o /dev/null -w '%{http_code}\n' https://sudo.food/cdn-cgi/image/width=50/https://api.sudo.food/attachments/<a photo id>/content` shows `403`, and the same photo through the Worker, `https://api.sudo.food/attachments/<a photo id>/content?w=640`, shows `200`.

### 12. The first deploy

1. Fill in each `GO-LIVE: ...` value of `env.production.vars` in `wrangler.jsonc`, then commit it in a pull request:
   - `SUPABASE_URL`: `https://<ref>.supabase.co`.
   - `AUTH_JWKS_URL`: `https://<ref>.supabase.co/auth/v1/.well-known/jwks.json`.
   - `SUPABASE_PUBLISHABLE_KEY`: the project's publishable key (**Project Settings**, **API Keys**).
   - `TURNSTILE_SITE_KEY`: the `sudofood-forms` widget's site key.
   - `TURNSTILE_SIGNIN_SITE_KEY`: the `sudofood-signin` widget's site key.
   Check: `CLOUDFLARE_ENV=production pnpm build:site` builds without the "still holds go-live placeholders" error.
2. Merge the pull request. Type its title `feat:` or `fix:`: a merge of only `docs:`, `test:` or `chore:` commits makes no release and no deploy. Once CI passes on `main`, the release (`.github/workflows/release.yml`) tags the next version and deploys that commit: it builds the site, checks Supabase's captcha, applies the migrations, uploads the library's photos once photos are switched on (until then it warns) and deploys the Worker to the three custom domains of `env.production.routes`.
   Check: `gh run watch --repo "$ORG/sudofood" $(gh run list --repo "$ORG/sudofood" --workflow release --event workflow_run --commit <merge-sha> --json databaseId -q '.[0].databaseId')` ends with success, with the deploy job run (not skipped): that is the release run for your merge commit. A failed deploy is re-run with "Re-run failed jobs" on that run: it deploys the same commit and cuts no second tag.
3. Check the hosts:
   - `curl -s https://mcp.sudo.food/.well-known/oauth-protected-resource | jq -r .resource` shows `https://mcp.sudo.food`.
   - `curl -s -o /dev/null -w '%{http_code}\n' https://sudo.food/recipes` shows `404`: REST answers only on its own host.
   - `curl -s -o /dev/null -w '%{http_code}\n' https://api.sudo.food/recipes` shows `200`.
   - `https://api.sudo.food/` and `https://mcp.sudo.food/` show no site page.
   - `curl -s -o /dev/null -w '%{http_code}\n' https://sudo.food/` shows `200`, over HTTPS.

### Switch photos on (after go-live)

Until this is done, every photo operation (prepare, confirm, delete and download a file, the photo link and its page, MCP's upload and download tools) answers `503 photos-not-ready`, `expand=attachments` gives each file's id with no download address, and everything else works.

1. Do step 6 of "Supabase" above: the S3 connection, the access key and the region.
2. Done: `SUPABASE_S3_REGION` is `eu-central-1`, in part 3 of the open door.
3. Add the two keys as Worker secrets:
   ```sh
   for name in SUPABASE_S3_ACCESS_KEY_ID SUPABASE_S3_SECRET_ACCESS_KEY; do
     pnpm exec wrangler secret put "$name" --env production
   done
   ```
   Check: `pnpm exec wrangler secret list --env production` shows eight names.
4. Add the same two keys as secrets of the GitHub environment `production`, with the same values:
   ```sh
   for name in SUPABASE_S3_ACCESS_KEY_ID SUPABASE_S3_SECRET_ACCESS_KEY; do
     gh secret set "$name" --env production --repo "$ORG/sudofood"
   done
   ```
   Check: `gh secret list --env production --repo "$ORG/sudofood"` shows eight names.
5. The next release deploys with the secrets: a merged `feat:` or `fix:` pull request (a `chore:` title makes no release and no deploy). The deploy uploads the library's photos and deploys the Worker with the region. To redeploy without a change, re-run the deploy job alone, not the whole run (a whole re-run re-runs `release`, finds no new version and skips the deploy): `gh run rerun <run-id> --job <deploy-job-id> --repo "$ORG/sudofood"`, with the job id from `gh run view <run-id> --repo "$ORG/sudofood" --json jobs`. Re-running the deploy of an older release after a newer one shipped rolls production back.
   Check: the run's photo step shows no warning, and `curl -s https://api.sudo.food/recipes/porchetta?expand=attachments | jq '.attachments[0].download_url'` shows an address.

### 13. The done-when checks

1. Sign in on `https://sudo.food/auth/sign-in` with an email code, pick a handle, add a passkey, sign out and sign in with the passkey.
2. A token from the forms widget is refused at sign-in. After step 3, ask the assistant for the cook's photo link (`get_photo_link`), open it (the link works for 24 hours or one photo, whichever comes first, even after the cook signs out), and get a token from its form without sending it (the browser's developer tools show it as `cf-turnstile-response`), then send it to Supabase:
   `curl -s -X POST "https://$REF.supabase.co/auth/v1/otp" -H "apikey: <the publishable key>" -H "content-type: application/json" -d '{"email":"nobody@example.com","create_user":false,"gotrue_meta_security":{"captcha_token":"<the token>"}}' | jq -r .error_code` shows `captcha_failed`.
3. Add `https://mcp.sudo.food` to Claude (custom connector) and to ChatGPT. In each, say "cook the salmon for 2". Sign in once when it asks (an email link or code), approve on the consent page, and finish the cook with one checkpoint answer. Check that the cook shows the answer as one observation.
4. In Claude Code, run `claude mcp add --transport http sudofood https://mcp.sudo.food`, open `/mcp` and sign in, then ask "what can I make in 40 minutes?". Only recipes of 40 minutes or less come back. Without a sign-in, the same question over REST works: `curl -s "https://api.sudo.food/recipes?filter=total_minutes:%5B*%20TO%2040%5D"`.
5. Use each route, then read its CPU time as step 14.17 does, with its Observability API command for all routes at once, or in the dashboard, **Workers & Pages**, **sudofood**, **Observability**, open the route's invocation and read its **CPU time**. Each is under 10 ms. `wrangler tail` shows no CPU time, so do not read one from it.
6. Cloudflare's and Supabase's dashboards show the Free plan.
7. Send 31 anonymous reads in one minute from one address: `for i in $(seq 31); do curl -s -o /dev/null -w '%{http_code} ' https://api.sudo.food/recipes/carbonara; sleep 0.3; done`. The last ones show `429`. These 429s can come from the edge rule (step 11) before the Worker sees the reads, so this step does not prove the rate-limit bindings; step 14.16 tells the Worker's refusals from the edge's.

### 14. The MCP live checks

Do these after step 13, on the deployed Worker. Each has its command and the result that means it passed. If one fails, stop and fix it before the next. Use made-up test accounts (`alice@example.com` style addresses you own), never a cook's account.

What the check of `list_activity` looks at: the activity record keeps, for 90 days, the account, tool, time, outcome, duration and the client's self-reported name. It never keeps a tool's arguments, an email or a token.

1. The deny-list grep passes: grep the diff against the deny-list file (case-insensitive, fixed strings, comment and blank lines dropped): `git diff origin/main... | grep -i -F -f <(grep -v '^\s*#' "$DENYLIST" | sed '/^\s*$/d')` prints nothing, with `$DENYLIST` set to the deny-list file.
2. `pnpm check` exits 0.
3. Migrations 0024 to 0027 are applied. `pnpm exec supabase migration list --remote="<the Session pooler URL>"` shows `0024`, `0025`, `0026` and `0027` in both the local and the remote column.
4. Supabase's auth settings carry the new mail: `curl -s "https://api.supabase.com/v1/projects/$REF/config/auth" -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" | jq '{mailer_otp_exp, mailer_subjects_magic_link, mailer_subjects_confirmation}'` shows `3600` and `Sign in to sudo.food` twice. If it does not, do the PATCH of step 8.6 again (it holds the link and code template, the subject and `mailer_otp_exp`).
5. The edge rules are on (step 11): `scripts/edge-rules.sh` printed `is in place` twice, and `curl -s "https://api.cloudflare.com/client/v4/zones/$CLOUDFLARE_ZONE_ID/rulesets/phases/http_ratelimit/entrypoint" -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" | jq '[.result.rules[].description]'` lists `sudo.food: 40 requests per 10 s per address`.
6. Deploy: `CLOUDFLARE_ENV=production pnpm exec wrangler deploy` ends with the Worker's three routes. The `v2` migration deletes `McpSession`. The deploy builds the site for production first (`env.production.build` in `wrangler.jsonc`), so the local build that `pnpm check` leaves in `dist/`, with `localhost:8787` as the MCP address, never ships. Check: `curl -s https://sudo.food/ | grep -c localhost` shows `0`.
   Check: the output shows `Deleted class McpSession` (or the Durable Objects page lists none).
7. A request with no token, a foreign origin and the discovery document:
   - `curl -s -i -X POST https://mcp.sudo.food/ -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | grep -i -E '^HTTP|www-authenticate'` shows `401` and `www-authenticate: Bearer resource_metadata="https://mcp.sudo.food/.well-known/oauth-protected-resource"`.
   - The same with `-H 'Origin: https://evil.example'` shows `403`.
   - `curl -s -i https://mcp.sudo.food/.well-known/oauth-protected-resource -H 'Origin: https://claude.ai' | grep -i -E '^HTTP|access-control-allow-origin'` shows `200` and a CORS header.
8. MCP Inspector (`npx @modelcontextprotocol/inspector`) against `https://mcp.sudo.food`, once with each protocol era: the 2026-07-28 one and the 2025 one. In each, the sign-in completes and `tools/list` answers. The Worker keeps no session, so the Inspector shows no session id.
9. claude.ai on the web: **Settings**, **Connectors**, **Add custom connector**, with `https://mcp.sudo.food`, and again (after removing the first) with `https://mcp.sudo.food/`. Each time the sign-in completes and `get_kitchen` answers.
10. Claude Code: `claude mcp add --transport http sudofood https://mcp.sudo.food`, then `/mcp`. The browser opens sudo.food's sign-in, the loopback callback finishes it, and the tools list.
11. ChatGPT, on the web, following OpenAI's own page (`help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt`): **Plugins**, **+**, **Add custom MCP server**, with the same address. It needs a Business or Enterprise/Edu workspace; on Business an admin or owner adds it. The sign-in completes and the tools list.
12. A salmon cook runs to its first checkpoint: in any of the connectors above, say "cook the salmon for 2" and mark steps done until the checkpoint question comes. The assistant asks the question and records the answer as observation `checkpoint-<step>`.
13. The link and code sign-in:
    - Ask for a sign-in, open the link from the mail in the same browser: it signs in and the pop-up closes.
    - In a private window, open the link: `/auth/link` shows no button and says "Signing in for Claude or ChatGPT, or on another device? Type the code from the same email in the window where you started." The code from the same mail finishes the sign-in in the pop-up.
    - Fetch the link with `curl -s -o /dev/null -w '%{http_code}\n' "<the link>"`, then press the button in the browser: it still signs in.
14. The owner's tools: with the owner's account, `tools/list` holds the seven owner tools (`list_drafts`, `publish_draft`, `reject_draft`, `list_reports`, `hide_cook`, `remove_cook`, `list_activity`). With a second test account made for this check, with another email, `tools/list` holds none of them, and calling `publish_draft` by name answers "Only sudo.food's owner can do this."
15. `list_activity`: after the second account ran the salmon cook to its first checkpoint (step 12), the owner's `list_activity` shows its handle, each call's time and outcome, and no email and no arguments.
16. 200 anonymous searches in 30 seconds from one address: `for i in $(seq 200); do curl -s -o /dev/null -w '%{http_code} %{content_type}\n' "https://api.sudo.food/recipes?filter=title:salmon"; sleep 0.15; done | sort | uniq -c`.
    Check: the Worker's answers are `application/json` (the 200s) and `application/problem+json` (its own 429s and 503s); together they are at most 40 of the 200. Cloudflare's edge refusals are the rest, and they carry neither type. At least 100 of the 200 must be edge refusals: if fewer are, the edge rule is not working, even when the Worker's count is low.
17. The CPU time of production, under the Free plan's 10 ms. Make one owner `tools/list` and one `tools/call` (for example `list_recipes`) on `https://mcp.sudo.food`. In the dashboard, **Workers & Pages**, **sudofood**, **Observability**, find each of the two invocations (filter on the host `mcp.sudo.food`), open it and read its **CPU time**. Turn Workers Observability on first if the page asks for it (`wrangler.jsonc` does not set it).
    Check: the **CPU time** of the `tools/list` invocation and of the `tools/call` invocation are both shown, and both are under 10 ms. A missing or null value means the check was not made, not that it passed. `wrangler tail` is no substitute: do not read a CPU time from it.
    - Each route at once, after step 13.5 used them: the slowest CPU time of each route in the last hour, from the Observability API. Make an API token with **Workers Observability: Write** (the query endpoint takes no read permission), set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in your own shell, then run:
      `curl -s -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/observability/telemetry/query" -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "content-type: application/json" -d "{\"queryId\":\"cpu-by-route\",\"view\":\"calculations\",\"limit\":100,\"timeframe\":{\"from\":$(( ($(date +%s) - 3600) * 1000 )),\"to\":$(( $(date +%s) * 1000 ))},\"parameters\":{\"datasets\":[\"cloudflare-workers\"],\"filters\":[{\"key\":\"\$workers.scriptName\",\"operation\":\"eq\",\"type\":\"string\",\"value\":\"sudofood\"}],\"calculations\":[{\"operator\":\"max\",\"key\":\"\$workers.cpuTimeMs\",\"keyType\":\"number\",\"alias\":\"cpu_ms\"}],\"groupBys\":[{\"type\":\"string\",\"value\":\"\$metadata.trigger\"}]}}" | jq '.result.calculations[0].aggregates | map({route: .groups[0].value, max_cpu_ms: .value}) | sort_by(-.max_cpu_ms)'`
      Check: each route of step 13.5 is listed, and each `max_cpu_ms` is under 10. Note the numbers on GitHub issue #10.
18. The checkpoint prompt in an older client: in a client that offers no forms, a checkpoint comes back as text, with its question and its answers, and the assistant asks the cook.
19. The owner's own caps: ask your assistant to run `add_exemption` with your own account id; `me` gives it.
    Check: `me` shows `limitless: true`.

## Free limits

sudo.food runs on free plans only. This section lists each free limit, what happens at the limit, and where to watch it.
Do a check of each item once a week after go-live, and after each spike in traffic. Each week, also run the captcha check of step 7.3: nothing else notices when Supabase's captcha is off.

### Cloudflare Workers Free

Source: <https://developers.cloudflare.com/workers/platform/limits/>.

- **Requests:** 100,000 a day for the account. Every request counts: the API, MCP, the sign-in pages, and every page and file of the site, because `wrangler.jsonc` sets `run_worker_first` so the API and MCP hosts never serve the site's files. A page view is one request for the page and one for each of its files (script, styles, fonts, photos) that the browser does not hold in its cache. At the limit, Cloudflare refuses all of them, the site included, until 00:00 UTC.
  Source: <https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/>.
  Watch: Cloudflare dashboard, **Workers & Pages**, **Overview**. The usage panel shows the requests of the day.
  Owner's ruling (2026-12-09): stay on Workers Free, with the zone's rate-limiting rule (step 11) and the per-minute limits below. One address can still use up the day; that risk is accepted. Change to Workers Paid only after such an outage happens.
- **CPU time:** 10 ms for each request. A request that uses more fails.
  Watch: **Workers & Pages**, **sudofood**, **Metrics**, **CPU time**. For one route, open its invocation in **Observability** and read its **CPU time**, as step 14.17 does. `wrangler tail` shows no CPU time.
- **Subrequests:** 50 for each request. A `fetch` to Supabase or Turnstile is one subrequest. A request that tries more fails.
  A route uses a few: the sign-in keys, the session check and its own database calls. Confirming an upload uses about six (its Storage reads and writes). The hourly cron uses at most 41: its query and up to 40 file deletes.
- **Rate-limit bindings:** `READ_LIMIT` (120 a minute: API and MCP reads, pages, `/mcp` GETs), `ANON_READ_LIMIT` (30 a minute: REST reads with no sign-in), `COOK_LIMIT` (120 a minute: a cook's or the owner's MCP tool calls, apart from reads), `ASSET_LIMIT` (600 a minute: a page's scripts, styles, fonts and recipe photos) and `FORM_LIMIT` (20 a minute: web forms) in `wrangler.jsonc`. Each counts per cook with a checked sign-in, else per address. Cloudflare's documentation (checked 2026-12-09) gives no plan and no maximum number of bindings for them; each binding needs a `namespace_id` that no other binding in the account uses.
  Check: step 14.16. Its `application/problem+json` 429s are the Worker's, from the bindings; the edge's refusals carry no type.
  One address at the read limit can use the 100,000 requests of the day: a Worker that answers 429 still counts the request. The zone's rate-limiting rule (see "Go live, in order") is the outer guard. Watch the requests panel for this.
- **Cron triggers:** 5 for the account. sudo.food uses 1.
  Check: **Workers & Pages**, **sudofood**, **Settings**, **Trigger events** shows the cron `17 * * * *` (every hour).
  Watch: the Worker's logs. A failed run writes the line `cron: the hourly upkeep failed`, and Cloudflare marks the run failed.

### Cloudflare Durable Objects

sudo.food uses none. MCP keeps no session: every request signs in on its own, and migration `v2` of `wrangler.jsonc` deleted the class `McpSession`.
Check: **Workers & Pages**, **Durable Objects** lists no `McpSession`.

### Supabase Free

Source: <https://supabase.com/docs/guides/platform/billing-faq>.
Over a quota, Supabase sends a mail to the billing address and starts a grace period. If usage stays over the quota after the grace period, Supabase applies a Fair Use restriction to the whole organisation. API requests then get HTTP 402. Supabase can also pause projects or make databases read-only.
The restriction stops at the start of the next billing cycle. A second time over a quota gets no new grace period.

- **Database:** 500 MB. This is a billing quota, measured as the average daily size in the billing period. Over the quota, the Fair Use restriction above applies (HTTP 402), not read-only mode.
  Read-only mode is a different limit: it starts when the disk is about 95% full. The free disk is 2 GB.
  Source: <https://supabase.com/docs/guides/platform/database-size>.
  Watch: Supabase dashboard, the organisation's **Usage** page, **Database size**.
- **Storage:** 1 GB. Attachments use it: photos of cooks, observations, recipes, techniques and equipment, each at most 5 MB once stored. At 30 uploads an hour for each account (the database's limit), a flood of several accounts fills it in about a day.
  An upload waits at `uploads/<id>` until its confirm copies it, stripped, to `files/<id>`. The hourly cron deletes every upload older than an hour, every attachment still pending after an hour, and every file that no attachment names, up to 40 files a run. The storage ceiling (`limit_storage_bytes`, 800 MiB) counts the stored files, and every upload on its way as 5 MiB whatever size it declared. An upload address takes a body of the declared size alone (its signature holds `content-length`), and the confirm refuses another size (`422 size-mismatch`).
  Watch: the organisation's **Usage** page, **Storage size**. Look at the **attachments** bucket in **Storage** too.
- **Egress:** 5 GB uncached in each billing cycle (and 5 GB cached). Downloads from Storage count.
  Every `download_url` is the Worker's own address, `https://api.sudo.food/attachments/<id>/content`; Storage's signed addresses never leave the Worker. The Worker checks who may read the file, then reads it from Storage with a signed address of its own. A file anyone may read (a done public cook's, a published recipe's, technique's or equipment's, the library's) is kept in the Cloudflare cache of each data center for a year under its id alone (`files/<id>` never changes), so Storage serves it once per data center, whatever query string a download adds. A private file (a cook in progress, a draft's) is read from Storage on every download, by its own cook alone. Every download, from the cache too, counts against `READ_LIMIT`.
  Each data center reads a public file from Storage once, and a private file is read each time, so every read is counted in bytes (`private.write_ledger`, kind `download`). A signed-in reader has a share of 25 MB a day (`limit_account_download_bytes_per_day`); a reader without a sign-in counts toward the budget alone, as no address is kept. Past the reader's share or the day's budget (`limit_download_bytes_per_day`, 150 MB, so a month stays under 5 GB) the download answers `503 daily-limit`, "Photos are resting until tomorrow; everything else works.", and reads nothing from Storage; a file in the data center's cache is still served.
  Over the quota, the Fair Use restriction above applies.
  The owner's 2026-12-09 ruling on egress was made when the Worker cached each photo; it does so again (review round 1 of the build). Photos keep their size.
  Source: <https://supabase.com/docs/guides/platform/manage-your-usage/egress>.
  Watch: the organisation's **Usage** page, **Total Egress**. Put the pointer on a day to see the egress of each service.
- **Pause:** Supabase pauses a free project after 7 days with no activity.
  The hourly cron sends one query to the database, so the project stays active.
  Watch: the project's status on the Supabase dashboard. A failed cron run is the first sign.

### Resend Free

- **Mails:** 3,000 a month and 100 a day. Each sign-in code is one mail. At the limit, sign-in codes stop. Passkey sign-in continues to work.
  Watch: Resend dashboard, **Usage**.

### When a limit comes near

1. Find the cause in the metrics: a cook, an address or a route.
2. Lower the limit in `wrangler.jsonc` or in `private.settings`, if a limit can stop the cause.
3. Do not change to a paid plan. The owner decides each change of plan.
