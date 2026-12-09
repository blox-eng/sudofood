-- Photo downloads from Storage, a byte budget a day (review round 2). The edge cache is one data
-- center's, so each data center reads a public file from Storage once, and a private file is read
-- each time: Storage egress, of which the Free plan has 5 GB a month. Every read the download route
-- makes is counted in bytes, and past the day's budget it reads nothing; 150 MB a day stays under 5 GB.
insert into private.settings (key, value) values ('limit_download_bytes_per_day', '150000000')
on conflict (key) do nothing;

alter table private.write_ledger add column bytes bigint;
alter table private.write_ledger drop constraint write_ledger_kind_check;
alter table private.write_ledger add constraint write_ledger_kind_check
  check (kind in ('report', 'handle', 'draft', 'cook', 'observation', 'attachment', 'download'));

-- Counts a read of file_bytes from Storage, unless it would take the day past the budget: true when counted.
create function public.record_download(file_bytes bigint)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtext('download_budget'));
  if (select coalesce(sum(l.bytes), 0) from private.write_ledger l
      where l.kind = 'download' and l.at >= private.since_midnight()) + file_bytes
     > private.setting('limit_download_bytes_per_day') then
    return false;
  end if;
  insert into private.write_ledger (kind, bytes) values ('download', file_bytes);
  return true;
end $$;

revoke all on function public.record_download(bigint) from public, anon, authenticated;
grant execute on function public.record_download(bigint) to service_role;
