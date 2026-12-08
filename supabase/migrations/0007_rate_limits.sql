-- Rate limits (Task 14), enforced by the database so the Worker and a call straight at PostgREST meet
-- the same limit in the same words. The Worker relays these errors; it keeps no count of its own.
-- PostgREST answers a PTxxx error with HTTP status xxx and the message as it is.
--
-- Separate pools, so no one flood stops cooking for everyone:
-- - per cook, per hour: cook logs, cooks started, suggestions;
-- - per cook, per day: logs, suggestions and photos together, and photos alone; and, in pools of
--   their own, edits of the cook's logs and handle changes;
-- - for everyone, per day: logs, suggestions and photos (a trip-wire far above what cooks send, so
--   one cook's share can never reach it), and reports on their own. Starting a cook counts only
--   against the cook's hourly limit.

-- The limits, one place for every environment; a hosted project may change them here.
insert into private.settings (key, value) values
  ('limit_cook_log_per_hour', '10'),
  ('limit_cook_session_per_hour', '10'),
  ('limit_suggestion_per_hour', '3'),
  ('limit_account_writes_per_day', '40'),
  ('limit_photo_per_day', '5'),
  ('limit_log_edit_per_day', '100'),
  ('limit_handle_per_day', '3'),
  ('limit_reports_per_day', '300'),
  ('limit_public_writes_per_day', '20000')
on conflict (key) do nothing;

-- A photo attached to a log is a write too.
alter table private.write_ledger drop constraint write_ledger_kind_check;
alter table private.write_ledger add constraint write_ledger_kind_check
  check (kind in ('cook_log', 'cook_session', 'report', 'suggestion', 'photo', 'log_edit', 'handle'));

-- A limit that is not set refuses the write, never skips the check.
create function private.setting(name text)
returns integer
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  limit_value integer := (select value::integer from private.settings where key = name);
begin
  if limit_value is null then
    raise exception 'The rate limit % is not set in private.settings.', name using errcode = 'PT500';
  end if;
  return limit_value;
end $$;

create function private.since_midnight()
returns timestamptz
language sql
stable
set search_path = ''
as $$
  select date_trunc('day', now() at time zone 'utc') at time zone 'utc'
$$;

revoke all on function private.setting(text), private.since_midnight() from public, anon, authenticated;

-- The public-write pool since midnight UTC: logs, suggestions and photos. Reports and started cooks
-- have pools of their own.
create or replace function public.count_public_writes_today()
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select count(*)::integer from private.write_ledger
  where kind in ('cook_log', 'suggestion', 'photo') and at >= private.since_midnight()
$$;

-- Why one more write of this kind by this cook (none for a report) is refused, or nulls when it is not.
-- PT503 is a pool for everyone; PT429 is the cook's own.
create function private.write_refusal(cook uuid, write_kind text, out code text, out message text)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  breather constant text := 'sudo.food is taking a breather. Try again tomorrow.';
  per_hour integer;
  sent integer;
  oldest timestamptz;
  minutes integer;
begin
  if write_kind = 'report' then
    if (select count(*) from private.write_ledger l where l.kind = 'report' and l.at >= private.since_midnight())
       >= private.setting('limit_reports_per_day') then
      code := 'PT503';
      message := breather;
    end if;
    return;
  end if;

  if write_kind in ('log_edit', 'handle') then
    if (select count(*) from private.write_ledger l
        where l.user_id = cook and l.kind = write_kind and l.at >= private.since_midnight())
       >= private.setting('limit_' || write_kind || '_per_day') then
      code := 'PT429';
      message := 'You''ve reached today''s limit for your account. Try again tomorrow.';
    end if;
    return;
  end if;

  if write_kind in ('cook_log', 'suggestion', 'photo') then
    if public.count_public_writes_today() >= private.setting('limit_public_writes_per_day') then
      code := 'PT503';
      message := breather;
      return;
    end if;
    if (select count(*) from private.write_ledger l
        where l.user_id = cook and l.kind in ('cook_log', 'suggestion', 'photo') and l.at >= private.since_midnight())
         >= private.setting('limit_account_writes_per_day')
       or (write_kind = 'photo' and (select count(*) from private.write_ledger l
        where l.user_id = cook and l.kind = 'photo' and l.at >= private.since_midnight())
         >= private.setting('limit_photo_per_day')) then
      code := 'PT429';
      message := 'You''ve reached today''s limit for your account. Try again tomorrow.';
      return;
    end if;
    if write_kind = 'photo' then
      return;
    end if;
  end if;

  per_hour := private.setting('limit_' || write_kind || '_per_hour');
  select count(*), min(l.at) into sent, oldest from private.write_ledger l
    where l.user_id = cook and l.kind = write_kind and l.at > now() - interval '1 hour';
  if sent >= per_hour then
    minutes := greatest(1, ceil(extract(epoch from oldest + interval '1 hour' - now()) / 60))::integer;
    code := 'PT429';
    message := format('You''ve %s %s in the last hour. Try again in %s %s.',
      case write_kind when 'cook_session' then 'started' else 'sent' end,
      sent || ' ' || case write_kind when 'cook_log' then 'cook log' when 'cook_session' then 'cook' else 'suggestion' end
        || case when sent = 1 then '' else 's' end,
      minutes, case when minutes = 1 then 'minute' else 'minutes' end);
  end if;
end $$;

revoke all on function private.write_refusal(uuid, text) from public, anon, authenticated;

-- Before each write: refuse it in plain words, or record it in the ledger at once. Recording here,
-- not after the insert, lets each row of a bulk insert see the rows before it, and a per-cook lock
-- makes parallel writes (an assistant's batch) wait for each other. The pools for everyone take no
-- lock: they are backstops, not exact.
create function private.enforce_write_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  write_kind text := tg_argv[0];
  cook uuid := (to_jsonb(new) ->> 'user_id')::uuid;
  refusal record;
begin
  -- A repeated client_ref is the same log sent again, even on a day that is full: it fails as a
  -- duplicate, and the Worker answers with the first log.
  if write_kind = 'cook_log' then
    if exists (select 1 from public.cook_logs l where l.user_id = cook and l.client_ref = new.client_ref) then
      return new;
    end if;
  end if;

  -- Edits count only when a cook makes them; the owner's moderation goes through the service role.
  if write_kind in ('log_edit', 'handle') and cook is distinct from auth.uid() then
    return new;
  end if;

  if cook is not null then
    perform pg_advisory_xact_lock(hashtext('write_limit:' || cook::text));
  end if;
  refusal := private.write_refusal(cook, write_kind);
  if refusal.code is not null then
    raise exception '%', refusal.message using errcode = refusal.code;
  end if;

  insert into private.write_ledger (user_id, kind, at)
    values (cook, write_kind, case when tg_op = 'INSERT' then new.created_at else now() end);
  return new;
end $$;

revoke all on function private.enforce_write_limit() from public, anon, authenticated;

-- These triggers record the writes now; the after-insert ones of 0001 would count each twice.
drop trigger record_write on public.cook_logs;
drop trigger record_write on public.cook_sessions;
drop trigger record_write on public.suggestions;
drop trigger record_write on public.reports;
drop function private.record_write();

create trigger enforce_write_limit before insert on public.cook_logs
  for each row execute function private.enforce_write_limit('cook_log');
create trigger enforce_write_limit before insert on public.cook_sessions
  for each row execute function private.enforce_write_limit('cook_session');
create trigger enforce_write_limit before insert on public.suggestions
  for each row execute function private.enforce_write_limit('suggestion');
-- Reports are anonymous (the Worker limits the form per network); they have a pool of their own.
create trigger enforce_write_limit before insert on public.reports
  for each row execute function private.enforce_write_limit('report');
-- A cook's own edits: a log's words and rating, its soft delete, and the handle.
create trigger enforce_edit_limit before update of rating, notes, changes, deleted_at on public.cook_logs
  for each row execute function private.enforce_write_limit('log_edit');
create trigger enforce_edit_limit before update of handle on public.profiles
  for each row execute function private.enforce_write_limit('handle');
-- A photo is attached by the Worker alone, once per log.
create trigger enforce_photo_limit before update of photo_key on public.cook_logs
  for each row when (old.photo_key is null and new.photo_key is not null)
  execute function private.enforce_write_limit('photo');

-- Before the Worker stores a photo for a log: the day's uploads for everyone (UPLOADS_PER_DAY, a
-- Worker setting it passes in), then the cook's own shares. Nulls when the photo may be added.
create function public.upload_refusal(log uuid, uploads_per_day integer, out code text, out message text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if (select count(*) from private.write_ledger l where l.kind = 'photo' and l.at >= private.since_midnight()) >= uploads_per_day then
    code := 'PT503';
    message := 'sudo.food is taking a breather. Try again tomorrow.';
    return;
  end if;
  select r.code, r.message into code, message
  from public.cook_logs c, private.write_refusal(c.user_id, 'photo') r
  where c.id = log;
end $$;

revoke all on function public.upload_refusal(uuid, integer) from public, anon, authenticated;
grant execute on function public.upload_refusal(uuid, integer) to service_role;
