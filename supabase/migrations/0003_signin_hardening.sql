-- A token stops working the moment its session ends. Supabase signs access tokens for 10 minutes and
-- PostgREST checks only the signature, so a token from a signed-out or revoked session would still
-- read and write until it expires. Every table a cook reaches also needs the session to be live.
create function private.session_live()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from auth.sessions s
    where s.id = (
        select (auth.jwt() ->> 'session_id')::uuid
        where (auth.jwt() ->> 'session_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      )
      and s.user_id = (select auth.uid())
      and (s.not_after is null or s.not_after > now())
  )
$$;

revoke all on function private.session_live() from public, anon, authenticated;
grant execute on function private.session_live() to authenticated;

create policy "live session only" on public.profiles as restrictive
  for all to authenticated using ((select private.session_live())) with check ((select private.session_live()));
create policy "live session only" on public.cook_sessions as restrictive
  for all to authenticated using ((select private.session_live())) with check ((select private.session_live()));
create policy "live session only" on public.cook_logs as restrictive
  for all to authenticated using ((select private.session_live())) with check ((select private.session_live()));
create policy "live session only" on public.suggestions as restrictive
  for all to authenticated using ((select private.session_live())) with check ((select private.session_live()));
-- public_cook_logs needs none: it shows anyone, signed in or not, the same public logs.

-- Code attempts. The Worker counts an attempt before it checks the code, and refuses past five in
-- 15 minutes; a sign-in clears the email's attempts. The lock makes parallel attempts for one email
-- count one after another, so 30 at once cannot all slip under the limit.
create function public.count_signin_attempt(key text)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('signin_attempt:' || key, 0));
  insert into public.signin_failures (email_hmac) values (key);
  return (
    select count(*)::integer from public.signin_failures f
    where f.email_hmac = key and f.at > now() - interval '15 minutes'
  );
end $$;

revoke all on function public.count_signin_attempt(text) from public, anon, authenticated;
grant execute on function public.count_signin_attempt(text) to service_role;

-- An assistant's token carries no email or phone: the assistant gets the cook's handle and cooks,
-- not their contact details. Supabase requires both claims, so they stay, empty. First-party
-- sessions are unchanged.
create or replace function private.custom_access_token_hook(event jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  client_id text := coalesce(nullif(event ->> 'client_id', ''), nullif(event -> 'claims' ->> 'client_id', ''));
  resource text;
  claims jsonb;
begin
  if client_id is null then
    return event;
  end if;
  select value into resource from private.settings where key = 'mcp_resource';
  if resource is null or resource = '' then
    return jsonb_build_object('error', jsonb_build_object(
      'http_code', 500,
      'message', 'The MCP resource is not configured.'
    ));
  end if;
  claims := event -> 'claims' || jsonb_build_object('aud', resource, 'email', '', 'phone', '');
  if jsonb_typeof(claims -> 'user_metadata') = 'object' then
    claims := jsonb_set(claims, '{user_metadata}', (claims -> 'user_metadata') - 'email' - 'phone');
  end if;
  return jsonb_set(event, '{claims}', claims);
end $$;
