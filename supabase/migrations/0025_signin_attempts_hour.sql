-- A code and its link now work for 1 hour (otp_expiry = 3600), so wrong codes count for that hour:
-- five wrong codes per email in an hour, not in 15 minutes, which allowed about 20 guesses a code.

create or replace function public.count_signin_attempt(key text)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('signin_attempt:' || key, 0));
  insert into public.signin_failures (email_hmac) values (key);
  return (
    select count(*)::integer from public.signin_failures f
    where f.email_hmac = key and f.at > now() - interval '1 hour'
  );
end $$;

-- As 0024, with the wrong-code rows kept for the counter's hour.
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

  delete from public.attachments where status <> 'uploaded' and created_at < now() - interval '1 hour';

  return query
    select o.name from storage.objects o
    where o.bucket_id = 'attachments'
      and ((o.name like 'uploads/%' and o.created_at < now() - interval '1 hour')
        or (o.name like 'files/%' and not exists (select 1 from public.attachments a where 'files/' || a.id = o.name)))
    order by o.created_at
    limit max_files;
end $$;
