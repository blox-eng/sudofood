-- 0007's cook_log, suggestion and log_edit limits have counted nothing since 0012 dropped the cook
-- logs and suggestions, as 0015 found for cook_session: their settings, their ledger kinds and their
-- branches in the refusal go.
delete from private.write_ledger where kind in ('cook_log', 'suggestion', 'log_edit');
delete from private.settings where key in ('limit_cook_log_per_hour', 'limit_suggestion_per_hour', 'limit_log_edit_per_day');

alter table private.write_ledger drop constraint write_ledger_kind_check;
alter table private.write_ledger add constraint write_ledger_kind_check
  check (kind in ('report', 'photo', 'handle', 'draft', 'cook', 'observation', 'attachment'));

-- 0015's refusal, without them.
create or replace function private.write_refusal(cook uuid, write_kind text, out code text, out message text)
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
  if write_kind = 'report' and cook is null then
    if (select count(*) from private.write_ledger l
        where l.kind = 'report' and l.user_id is null and l.at >= private.since_midnight())
       >= private.setting('limit_reports_per_day') then
      code := 'PT503';
      message := breather;
    end if;
    return;
  end if;

  if write_kind in ('handle', 'draft', 'report') then
    if (select count(*) from private.write_ledger l
        where l.user_id = cook and l.kind = write_kind and l.at >= private.since_midnight())
       >= private.setting('limit_' || write_kind || '_per_day') then
      code := 'PT429';
      message := 'You''ve reached today''s limit for your account. Try again tomorrow.';
    end if;
    return;
  end if;

  if write_kind = 'photo' then
    if public.count_public_writes_today() >= private.setting('limit_public_writes_per_day') then
      code := 'PT503';
      message := breather;
    elsif (select count(*) from private.write_ledger l
        where l.user_id = cook and l.kind = 'photo' and l.at >= private.since_midnight())
         >= least(private.setting('limit_account_writes_per_day'), private.setting('limit_photo_per_day')) then
      code := 'PT429';
      message := 'You''ve reached today''s limit for your account. Try again tomorrow.';
    end if;
    return;
  end if;

  per_hour := private.setting('limit_' || write_kind || '_per_hour');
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

-- 0013's trigger function, without the log edit.
create or replace function private.enforce_write_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  write_kind text := tg_argv[0];
  cook uuid := case when write_kind in ('draft', 'observation') then auth.uid() else (to_jsonb(new) ->> 'user_id')::uuid end;
  refusal record;
begin
  if write_kind in ('handle', 'draft', 'observation') and (auth.uid() is null or cook is distinct from auth.uid()) then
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
