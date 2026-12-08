-- Core tables with row-level security. Cooks reach the database with their own token
-- (roles anon and authenticated); the service role is for the few privileged paths.

-- Nothing new in public is readable or callable by anon or authenticated until granted here.
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke all on functions from anon, authenticated;
alter default privileges revoke execute on functions from public;

-- Settings that differ per environment, read by the access-token hook. Not exposed by the API.
create schema private;

create table private.settings (
  key text primary key,
  value text not null
);

create table public.profiles (
  user_id uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  handle text not null unique check (handle ~ '^[a-z0-9_-]{3,30}$'),
  created_at timestamptz not null default now()
);

create table public.cook_sessions (
  code text primary key check (code ~ '^[a-z0-9-]+-[a-z2-7]{6}$'),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  recipe_id text not null,
  serves integer not null check (serves between 1 and 100),
  state text not null check (state in ('cooking', 'waiting', 'finished', 'expired')),
  step integer not null check (step >= 1),
  wait_until timestamptz,
  last_activity timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create index cook_sessions_user_idx on public.cook_sessions (user_id, created_at);

create table public.cook_logs (
  id uuid primary key default gen_random_uuid(),
  -- A log needs a handle to be shown under, so it points at the profile.
  user_id uuid not null default auth.uid() references public.profiles (user_id) on delete cascade,
  session_code text references public.cook_sessions (code) on delete set null,
  recipe_id text not null,
  rating smallint not null check (rating between 1 and 5),
  notes text not null default '' check (char_length(notes) <= 2000),
  changes text not null default '' check (char_length(changes) <= 2000),
  client_ref text check (char_length(client_ref) <= 100),
  photo_key text,
  hidden boolean not null default false,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, client_ref)
);

create index cook_logs_recipe_created_idx on public.cook_logs (recipe_id, created_at desc);
create index cook_logs_created_idx on public.cook_logs (created_at);

create table public.reports (
  id bigint generated always as identity primary key,
  -- Reports outlive nothing: a reported log cannot be deleted until the owner clears its reports.
  log_id uuid not null references public.cook_logs (id),
  reason text not null check (char_length(reason) <= 1000),
  created_at timestamptz not null default now()
);

create index reports_log_idx on public.reports (log_id);

-- Wrong sign-in codes, counted per HMAC of the email, never the email itself.
create table public.signin_failures (
  email_hmac text not null,
  at timestamptz not null default now()
);

create index signin_failures_email_at_idx on public.signin_failures (email_hmac, at);

create table public.suggestions (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  issue_number integer not null,
  created_at timestamptz not null default now(),
  primary key (user_id, issue_number)
);

-- Every write, appended by triggers and never deleted, so deleting rows does not refill a rate limit.
create table private.write_ledger (
  id bigint generated always as identity primary key,
  user_id uuid,
  kind text not null check (kind in ('cook_log', 'cook_session', 'report', 'suggestion')),
  at timestamptz not null default now()
);

create index write_ledger_user_kind_at_idx on private.write_ledger (user_id, kind, at);
create index write_ledger_at_idx on private.write_ledger (at);

create function private.record_write()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into private.write_ledger (user_id, kind, at)
  values ((to_jsonb(new) ->> 'user_id')::uuid, tg_argv[0], new.created_at);
  return null;
end $$;

revoke all on function private.record_write() from public, anon, authenticated;

create trigger record_write after insert on public.cook_logs
  for each row execute function private.record_write('cook_log');
create trigger record_write after insert on public.cook_sessions
  for each row execute function private.record_write('cook_session');
create trigger record_write after insert on public.reports
  for each row execute function private.record_write('report');
create trigger record_write after insert on public.suggestions
  for each row execute function private.record_write('suggestion');

alter table public.profiles enable row level security;
alter table public.cook_sessions enable row level security;
alter table public.cook_logs enable row level security;
alter table public.reports enable row level security;
alter table public.signin_failures enable row level security;
alter table public.suggestions enable row level security;
alter table private.settings enable row level security;
alter table private.write_ledger enable row level security;

-- Supabase grants every table to anon and authenticated; take that back, then grant per column.
revoke all on public.profiles, public.cook_sessions, public.cook_logs, public.reports,
  public.signin_failures, public.suggestions from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;

-- profiles: a cook reads and names their own; handles reach the public only through the view.
grant select, insert (handle), update (handle) on public.profiles to authenticated;
create policy "own profile: read" on public.profiles
  for select to authenticated using (user_id = (select auth.uid()));
create policy "own profile: create" on public.profiles
  for insert to authenticated with check (user_id = (select auth.uid()));
create policy "own profile: rename" on public.profiles
  for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- cook_sessions: a cook's own. Sessions are never deleted by a cook; they finish or expire.
grant select on public.cook_sessions to authenticated;
grant insert (code, recipe_id, serves, state, step, wait_until, last_activity) on public.cook_sessions to authenticated;
grant update (state, step, wait_until, last_activity) on public.cook_sessions to authenticated;
create policy "own sessions: read" on public.cook_sessions
  for select to authenticated using (user_id = (select auth.uid()));
create policy "own sessions: start" on public.cook_sessions
  for insert to authenticated with check (user_id = (select auth.uid()));
create policy "own sessions: advance" on public.cook_sessions
  for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- Whether a log has a report. Policies call it; cooks cannot read reports themselves.
create function private.is_reported(log uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.reports where log_id = log)
$$;

revoke all on function private.is_reported(uuid) from public, anon, authenticated;
grant usage on schema private to authenticated;
grant execute on function private.is_reported(uuid) to authenticated;

-- cook_logs: a cook writes their own; hidden, photo_key, id and dates are not theirs to set.
-- A cook edits or soft-deletes (deleted_at) a log only while it is live: not deleted, hidden or reported.
-- Nobody but the service role hard-deletes. Everyone reads logs through public_cook_logs;
-- the table itself shows a cook only their own visible ones.
grant select on public.cook_logs to authenticated;
grant insert (session_code, recipe_id, rating, notes, changes, client_ref) on public.cook_logs to authenticated;
grant update (rating, notes, changes, deleted_at) on public.cook_logs to authenticated;
create policy "own logs: read visible" on public.cook_logs
  for select to authenticated using (user_id = (select auth.uid()) and not hidden);
create policy "own logs: write" on public.cook_logs
  for insert to authenticated with check (
    user_id = (select auth.uid())
    and (session_code is null or exists (
      select 1 from public.cook_sessions s
      where s.code = session_code and s.user_id = (select auth.uid())
    ))
  );
create policy "own logs: edit while live" on public.cook_logs
  for update to authenticated
  using (user_id = (select auth.uid()) and deleted_at is null and not hidden and not private.is_reported(id))
  with check (user_id = (select auth.uid()));

-- suggestions: a cook records and counts their own.
grant select, insert (issue_number) on public.suggestions to authenticated;
create policy "own suggestions: read" on public.suggestions
  for select to authenticated using (user_id = (select auth.uid()));
create policy "own suggestions: record" on public.suggestions
  for insert to authenticated with check (user_id = (select auth.uid()));

-- reports and signin_failures: the service role only (no grants, no policies).

-- The public face of a cook log. It runs with its owner's rights on purpose, so anon needs
-- no access to cook_logs or profiles; it shows the handle and never an email or a hidden log.
create view public.public_cook_logs with (security_barrier) as
  select l.id, p.handle, l.recipe_id, l.rating, l.notes, l.changes, l.photo_key, l.created_at
  from public.cook_logs l
  join public.profiles p on p.user_id = l.user_id
  where not l.hidden and l.deleted_at is null;

revoke all on public.public_cook_logs from anon, authenticated;
grant select on public.public_cook_logs to anon, authenticated;

-- How many writes of one kind the signed-in cook made since a time, for hourly limits.
-- It reads the write ledger, so deleting or hiding rows does not refill an allowance.
create function public.count_my_writes(kind text, since timestamptz)
returns integer
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  me uuid := auth.uid();
begin
  if me is null then
    return 0;
  end if;
  if kind not in ('cook_log', 'cook_session', 'suggestion') then
    raise exception 'Unknown write kind: %', kind using errcode = '22023';
  end if;
  return (
    select count(*) from private.write_ledger l
    where l.user_id = me and l.kind = count_my_writes.kind and l.at >= since
  );
end $$;

revoke all on function public.count_my_writes(text, timestamptz) from public, anon, authenticated;
grant execute on function public.count_my_writes(text, timestamptz) to authenticated;

-- All public writes since midnight UTC, for the daily cap.
create function public.count_public_writes_today()
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select count(*)::integer from private.write_ledger
  where at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'
$$;

revoke all on function public.count_public_writes_today() from public, anon, authenticated;
grant execute on function public.count_public_writes_today() to service_role;

-- Access-token hook: a token issued to an OAuth client (an assistant) is for the MCP resource
-- only, so its audience is that resource. First-party sessions keep their default audience.
create function private.custom_access_token_hook(event jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  client_id text := coalesce(nullif(event ->> 'client_id', ''), nullif(event -> 'claims' ->> 'client_id', ''));
  resource text;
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
  return jsonb_set(event, '{claims,aud}', to_jsonb(resource));
end $$;

revoke all on function private.custom_access_token_hook(jsonb) from public, anon, authenticated;
grant usage on schema private to supabase_auth_admin;
grant execute on function private.custom_access_token_hook(jsonb) to supabase_auth_admin;
grant select on private.settings to supabase_auth_admin;
create policy "auth reads settings" on private.settings
  for select to supabase_auth_admin using (true);
