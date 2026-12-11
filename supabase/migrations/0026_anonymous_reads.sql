-- Anonymous reads cannot spend the day. Workers Free allows 100,000 requests a day and a refusal inside
-- the Worker costs one, so reads with no sign-in share a pool for the day, as 0018's pools do for writes.
-- Each Worker isolate reports its reads in batches (src/limits.ts); past the pool, anonymous reads get
-- the breather and signed-in cooks go on. The day is the UTC day, as private.since_midnight() has it.
insert into private.settings (key, value) values ('limit_anonymous_reads_daily', '20000')
on conflict (key) do nothing;

create table private.anonymous_reads (
  day date primary key,
  reads integer not null
);

revoke all on private.anonymous_reads from public, anon, authenticated;
alter table private.anonymous_reads enable row level security;

-- Adds n reads to today's count and answers whether the count is still within the pool.
create function public.count_anonymous_reads(n integer)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  total integer;
begin
  if n is null or n < 1 or n > 1000 then
    raise exception 'n must be from 1 to 1000.' using errcode = '22023';
  end if;
  insert into private.anonymous_reads as r (day, reads)
    values ((now() at time zone 'utc')::date, n)
    on conflict (day) do update set reads = r.reads + excluded.reads
    returning r.reads into total;
  return total <= private.setting('limit_anonymous_reads_daily');
end $$;

revoke all on function public.count_anonymous_reads(integer) from public, anon, authenticated;
grant execute on function public.count_anonymous_reads(integer) to service_role;

-- 0025's upkeep, and the days before today's count for nothing.
create or replace function public.upkeep(max_files integer)
returns table (key text)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if max_files is null or max_files < 1 then
    raise exception 'max_files must be at least 1.' using errcode = '22023';
  end if;

  -- Rows older than the counter's 1-hour window count for nothing. At most 50,000 a run.
  delete from public.signin_failures
  where ctid in (select f.ctid from public.signin_failures f where f.at < now() - interval '1 hour' limit 50000);

  delete from private.mcp_activity
  where id in (select a.id from private.mcp_activity a where a.at < now() - interval '90 days' limit 50000);

  delete from private.anonymous_reads where day < (now() at time zone 'utc')::date;

  delete from public.attachments where status <> 'uploaded' and created_at < now() - interval '1 hour';

  return query
    select o.name from storage.objects o
    where o.bucket_id = 'attachments'
      and ((o.name like 'uploads/%' and o.created_at < now() - interval '1 hour')
        or (o.name like 'files/%' and not exists (select 1 from public.attachments a where 'files/' || a.id = o.name)))
    order by o.created_at
    limit max_files;
end $$;
