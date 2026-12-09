-- The daily backstops (the 2026-12-08 ruling; the spec's anti-goal "a bill"). 0007's pool for
-- everyone counted cook logs, suggestions and photos, which 0012 and 0016 removed, so it counted
-- nothing, nor did the photo pools for an account. In their place:
-- - a pool for everyone, per kind and per day, far above what the cooks send, so a flood is stopped
--   before it runs the project past the Free plan: plural keys, as limit_reports_per_day (the web
--   form's own pool) already is;
-- - an account's files per day, beside the hourly 30;
-- - a ceiling on the bytes of stored files, under the Free plan's 1 GB of Storage.
insert into private.settings (key, value) values
  ('limit_cooks_per_day', '2000'),
  ('limit_observations_per_day', '20000'),
  ('limit_attachments_per_day', '200'),
  ('limit_drafts_per_day', '200'),
  ('limit_signed_in_reports_per_day', '500'),
  ('limit_attachment_per_day', '60'),
  ('limit_storage_bytes', '838860800')
on conflict (key) do nothing;

delete from private.write_ledger where kind = 'photo';
delete from private.settings where key in ('limit_public_writes_per_day', 'limit_account_writes_per_day', 'limit_photo_per_day');
drop function public.count_public_writes_today();

alter table private.write_ledger drop constraint write_ledger_kind_check;
alter table private.write_ledger add constraint write_ledger_kind_check
  check (kind in ('report', 'handle', 'draft', 'cook', 'observation', 'attachment'));

-- A pool counts a kind for everyone since midnight.
create index write_ledger_kind_at_idx on private.write_ledger (kind, at);

-- PT503 is a pool for everyone; PT429 is the cook's own; PT507 is the storage ceiling.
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
     and (select coalesce(sum(a.bytes), 0) from public.attachments a where a.status = 'uploaded')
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

-- 0016's trigger function. The library's own files belong to no one and only the service role adds
-- them (scripts/seed-library-photos.ts): no pool counts them, so a deploy never waits on the cooks.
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
  if write_kind = 'attachment' and cook is null then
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
