-- The owner's grants: limitless skips an account's own daily and hourly caps (and, in the Worker, the
-- per-minute limits); the pool pass, held only with limitless, also skips the pools for everyone. A
-- level (0040) multiplies an account's own caps on recipes, cooks, observations and files. Nobody
-- skips the storage ceiling. Safe to run twice.
create table if not exists private.grants (
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null check (kind in ('limitless', 'pool_pass')),
  added_at timestamptz not null default now(),
  primary key (user_id, kind)
);
revoke all on private.grants from public, anon, authenticated;

create or replace function private.holds(account uuid, grant_kind text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$ select exists (select 1 from private.grants g where g.user_id = account and g.kind = grant_kind) $$;

-- 'ok', 'no-account' or 'needs-limitless'. Granting twice is fine.
create or replace function public.admin_add_grant(account uuid, kind text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from auth.users u where u.id = account) then
    return 'no-account';
  end if;
  if kind = 'pool_pass' and not private.holds(account, 'limitless') then
    return 'needs-limitless';
  end if;
  insert into private.grants (user_id, kind) values (account, kind) on conflict do nothing;
  return 'ok';
end $$;

-- 'ok' or 'not-granted'. Taking limitless back takes the pool pass with it.
create or replace function public.admin_remove_grant(account uuid, kind text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not private.holds(account, kind) then
    return 'not-granted';
  end if;
  delete from private.grants g
    where g.user_id = account and (g.kind = admin_remove_grant.kind or admin_remove_grant.kind = 'limitless');
  return 'ok';
end $$;

create or replace function public.rate_exempt(account uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$ select private.holds(account, 'limitless') $$;

-- An account the owner names, before a form asks about it: null when there is none, else its handle
-- (null when it has not chosen one) and its grants.
create or replace function public.admin_account(account uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('id', u.id, 'handle', p.handle,
    'grants', coalesce((select jsonb_agg(g.kind order by g.kind) from private.grants g where g.user_id = u.id), '[]'::jsonb))
  from auth.users u left join public.profiles p on p.user_id = u.id
  where u.id = account
$$;

revoke all on function private.holds(uuid, text), public.admin_add_grant(uuid, text),
  public.admin_remove_grant(uuid, text), public.rate_exempt(uuid), public.admin_account(uuid) from public, anon, authenticated;
grant execute on function public.admin_add_grant(uuid, text), public.admin_remove_grant(uuid, text),
  public.rate_exempt(uuid), public.admin_account(uuid) to service_role;

-- The caller's own level, score and grant.
create or replace function public.my_level()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('level', private.level(s), 'score', s, 'next_score', private.next_score(private.level(s)),
    'limitless', private.holds(auth.uid(), 'limitless'))
  from (select private.score(auth.uid()) as s) t
$$;

-- 0021's function, with the grants and the levels.
-- An account's daily cap at a level: the cap as set, times the level, but a raise stops at a quarter of
-- the pool for that kind, so no one account can empty the day for everyone.
create or replace function private.account_cap(write_kind text, times numeric)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select case when times = 1 then private.setting('limit_' || write_kind || '_per_day')::integer
    else least(floor(private.setting('limit_' || write_kind || '_per_day') * times),
      greatest(private.setting('limit_' || write_kind || '_per_day'), floor(private.setting('limit_' || write_kind || 's_per_day') / 4.0)))::integer
  end
$$;
revoke all on function private.account_cap(text, numeric) from public, anon, authenticated;

create or replace function private.write_refusal(cook uuid, write_kind text, out code text, out message text)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  breather constant text := 'sudo.food is taking a breather. Try again tomorrow.';
  daily constant text := 'You''ve reached today''s limit for your account. Try again tomorrow.';
  scaled constant boolean := write_kind in ('draft', 'cook', 'observation', 'attachment');
  score integer;
  level integer;
  times numeric := 1;
  per_hour integer;
  sent integer;
  oldest timestamptz;
  minutes integer;
begin
  if write_kind = 'report' and cook is null then
    if (select count(*) from private.write_ledger l
        where l.kind = 'report' and l.user_id is null and l.at >= private.since_midnight())
       >= private.setting('limit_reports_per_day') then
      code := 'PT503';
      message := breather;
    end if;
    return;
  end if;

  if write_kind = 'attachment'
     and (select coalesce(sum(case when a.status = 'uploaded' then a.bytes else 5242880 end), 0)
          from public.attachments a)
       > private.setting('limit_storage_bytes') then
    code := 'PT507';
    message := 'sudo.food has no room for more photos right now. Try again in a few days.';
    return;
  end if;

  if write_kind <> 'handle'
     -- Both grants: a pool pass left behind when limitless went skips nothing.
     and not (private.holds(cook, 'pool_pass') and private.holds(cook, 'limitless'))
     and (select count(*) from private.write_ledger l
          where l.kind = write_kind and l.user_id is not null and l.at >= private.since_midnight())
       >= private.setting(case write_kind when 'report' then 'limit_signed_in_reports_per_day' else 'limit_' || write_kind || 's_per_day' end) then
    code := 'PT503';
    message := breather;
    return;
  end if;

  if private.holds(cook, 'limitless') then
    return;
  end if;
  if scaled then
    score := private.score(cook);
    level := private.level(score);
    times := (array[1, 2.5, 6, 15])[level + 1];
  end if;

  if (select count(*) from private.write_ledger l
      where l.user_id = cook and l.kind = write_kind and l.at >= private.since_midnight())
     >= private.account_cap(write_kind, times) then
    code := 'PT429';
    message := daily;
    -- Name the next level only when it raises this cap.
    if scaled then
      if level = 3 then
        message := message || ' You''re at level 3, the top.';
      elsif private.account_cap(write_kind, (array[1, 2.5, 6, 15])[level + 2]) > private.account_cap(write_kind, times) then
        message := message || format(' You''re at level %s; %s more 👍 on your recipes reach level %s.', level, private.next_score(level) - score, level + 1);
      end if;
    end if;
    return;
  end if;
  if write_kind in ('handle', 'draft', 'report') then
    return;
  end if;

  per_hour := floor(private.setting('limit_' || write_kind || '_per_hour') * times);
  select count(*), min(l.at) into sent, oldest from private.write_ledger l
    where l.user_id = cook and l.kind = write_kind and l.at > now() - interval '1 hour';
  if sent >= per_hour then
    minutes := greatest(1, ceil(extract(epoch from oldest + interval '1 hour' - now()) / 60))::integer;
    code := 'PT429';
    message := format('You''ve %s %s in the last hour. Try again in %s %s.',
      case when write_kind = 'cook' then 'started' when write_kind = 'attachment' then 'uploaded' else 'sent' end,
      sent || ' ' || case write_kind when 'attachment' then 'file' else write_kind end
        || case when sent = 1 then '' else 's' end,
      minutes, case when minutes = 1 then 'minute' else 'minutes' end);
  end if;
end $$;
