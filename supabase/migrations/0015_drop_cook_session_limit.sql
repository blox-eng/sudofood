-- 0007's cook_session limit has counted nothing since 0012 dropped the cook sessions: its setting,
-- its ledger kind and its words in the refusal go.
delete from private.write_ledger where kind = 'cook_session';
delete from private.settings where key = 'limit_cook_session_per_hour';

alter table private.write_ledger drop constraint write_ledger_kind_check;
alter table private.write_ledger add constraint write_ledger_kind_check
  check (kind in ('cook_log', 'report', 'suggestion', 'photo', 'log_edit', 'handle', 'draft', 'cook', 'observation', 'attachment'));

-- 0013's refusal, without the cook session.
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

  if write_kind in ('log_edit', 'handle', 'draft', 'report') then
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
      case when write_kind = 'cook' then 'started' when write_kind = 'attachment' then 'uploaded' else 'sent' end,
      sent || ' ' || case write_kind when 'cook_log' then 'cook log' when 'cook' then 'cook'
        when 'observation' then 'observation' when 'attachment' then 'file' else 'suggestion' end
        || case when sent = 1 then '' else 's' end,
      minutes, case when minutes = 1 then 'minute' else 'minutes' end);
  end if;
end $$;

