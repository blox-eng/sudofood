-- An account's share of the day's download budget (0022), so one signed-in caller cannot spend the
-- budget for everyone: 25 MB a day of the 150 MB. A download without a sign-in counts toward the
-- budget alone; no address is kept for it (the spec keeps none past the rate-limit window), so the
-- per-minute READ_LIMIT and the budget bound it.
insert into private.settings (key, value) values ('limit_account_download_bytes_per_day', '25000000')
on conflict (key) do nothing;

drop function public.record_download(bigint);

-- Counts a read of file_bytes from Storage for the reader (null without a sign-in), unless it would
-- take the reader's day past its share or the day past the budget: true when counted.
create function public.record_download(file_bytes bigint, reader uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtext('download_budget'));
  if reader is not null
     and (select coalesce(sum(l.bytes), 0) from private.write_ledger l
          where l.kind = 'download' and l.user_id = reader and l.at >= private.since_midnight()) + file_bytes
       > private.setting('limit_account_download_bytes_per_day') then
    return false;
  end if;
  if (select coalesce(sum(l.bytes), 0) from private.write_ledger l
      where l.kind = 'download' and l.at >= private.since_midnight()) + file_bytes
     > private.setting('limit_download_bytes_per_day') then
    return false;
  end if;
  insert into private.write_ledger (user_id, kind, bytes) values (reader, 'download', file_bytes);
  return true;
end $$;

revoke all on function public.record_download(bigint, uuid) from public, anon, authenticated;
grant execute on function public.record_download(bigint, uuid) to service_role;
