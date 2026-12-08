-- The daily cron (Task 19): one call keeps the free project awake, prunes the wrong-code counter
-- and names stored photos that no log points at, which the Worker then removes from storage.

-- A photo is attached seconds after it is stored, so one older than a day that no log points at
-- is an orphan: a failed attach whose removal failed too, or an attach whose answer was lost.
create function private.photo_orphan_age()
returns interval
language sql
immutable
as $$ select interval '1 day' $$;

-- The sweep and an attach take this lock (exclusive and shared), so a sweep never names a photo that
-- an attach still in flight is taking.
create function private.photo_sweep_lock()
returns bigint
language sql
immutable
as $$ select hashtextextended('photo_sweep', 0) $$;

-- An attach takes only a photo younger than the orphan age, so once the sweep has named a photo,
-- no log can take it before storage removes it. A key with no stored object passes: tests attach
-- made-up keys, and such a key serves nothing.
create function private.guard_photo_attach()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock_shared(private.photo_sweep_lock());
  if exists (
    select 1 from storage.objects o
    where o.bucket_id = 'photos' and o.name = new.photo_key
      and o.created_at < clock_timestamp() - private.photo_orphan_age()
  ) then
    raise exception 'That photo was stored too long ago to attach.' using errcode = '55000';
  end if;
  return new;
end $$;

create trigger guard_photo_attach before update of photo_key on public.cook_logs
  for each row when (new.photo_key is not null and new.photo_key is distinct from old.photo_key)
  execute function private.guard_photo_attach();

-- Any log row counts, hidden and soft-deleted ones too: only the owner's delete lets a photo go.
create index cook_logs_photo_key_idx on public.cook_logs (photo_key) where photo_key is not null;

create function public.upkeep(max_photos integer)
returns table (photo_key text)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if max_photos is null or max_photos < 1 then
    raise exception 'max_photos must be at least 1.' using errcode = '22023';
  end if;

  -- Rows older than the counter's 15-minute window count for nothing. At most 50,000 a run.
  delete from public.signin_failures
  where ctid in (select f.ctid from public.signin_failures f where f.at < now() - interval '15 minutes' limit 50000);

  perform pg_advisory_xact_lock(private.photo_sweep_lock());
  return query
    select o.name from storage.objects o
    where o.bucket_id = 'photos'
      and o.created_at < clock_timestamp() - private.photo_orphan_age()
      and not exists (select 1 from public.cook_logs l where l.photo_key = o.name)
    order by o.created_at
    limit max_photos;
end $$;

revoke all on function public.upkeep(integer) from public, anon, authenticated;
grant execute on function public.upkeep(integer) to service_role;
revoke all on function private.guard_photo_attach() from public, anon, authenticated;
