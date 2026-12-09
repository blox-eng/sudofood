-- The storage ceiling (0018) counted only confirmed files, while an upload on its way sits at
-- uploads/<id> for up to an hour. It now counts each pending or confirming upload at the bucket's
-- 5 MiB a file (supabase/config.toml, the runbook), whatever size it declared: a client may send
-- less than it declares, never more (the upload address signs the size, and the confirm checks it).
-- No upload declares more than the bucket takes.
alter table public.attachments add constraint attachments_bytes_max check (bytes <= 5242880);
grant insert (bytes) on public.attachments to authenticated;

-- 0018's function, with the uploads on their way in the ceiling.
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

  if write_kind = 'attachment'
     and (select coalesce(sum(case when a.status = 'uploaded' then a.bytes else 5242880 end), 0)
          from public.attachments a)
       > private.setting('limit_storage_bytes') then
    code := 'PT507';
    message := 'sudo.food has no room for more photos right now. Try again in a few days.';
    return;
  end if;

  if write_kind <> 'handle'
     and (select count(*) from private.write_ledger l
          where l.kind = write_kind and l.user_id is not null and l.at >= private.since_midnight())
       >= private.setting(case write_kind when 'report' then 'limit_signed_in_reports_per_day' else 'limit_' || write_kind || 's_per_day' end) then
    code := 'PT503';
    message := breather;
    return;
  end if;

  if write_kind in ('handle', 'draft', 'report', 'attachment') then
    if (select count(*) from private.write_ledger l
        where l.user_id = cook and l.kind = write_kind and l.at >= private.since_midnight())
       >= private.setting('limit_' || write_kind || '_per_day') then
      code := 'PT429';
      message := 'You''ve reached today''s limit for your account. Try again tomorrow.';
      return;
    end if;
    if write_kind <> 'attachment' then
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
      sent || ' ' || case write_kind when 'attachment' then 'file' else write_kind end
        || case when sent = 1 then '' else 's' end,
      minutes, case when minutes = 1 then 'minute' else 'minutes' end);
  end if;
end $$;
