-- The old cook model leaves: cook sessions, cook logs, their reports, suggestions and the photos the
-- logs held, with every function and trigger that served them. The write ledger, its limits and the
-- settings stay. Contract: the Worker of this release calls none of what goes.

drop view public.public_cook_logs;
drop function public.moderation_queue(integer), public.delete_log(uuid);
drop function public.claim_suggestion(), public.release_suggestion(uuid);
drop function public.upload_refusal(uuid, integer);
drop function public.upkeep(integer);

-- Their policies, indexes and triggers go with them.
drop table public.reports, public.suggestions, public.cook_logs, public.cook_sessions;

drop function private.is_reported(uuid);
drop function private.stamp_cook_session();
drop function private.guard_photo_attach(), private.photo_orphan_age(), private.photo_sweep_lock();

-- 0007's trigger function, without its branch for cook logs, which are gone.
create or replace function private.enforce_write_limit()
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
  -- Edits count only when a cook makes them; the owner's changes go through the service role.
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

-- The daily cron's one call: it keeps the free project awake and prunes the wrong-code counter.
create function public.upkeep()
returns void
language sql
security definer
set search_path = ''
as $$
  -- Rows older than the counter's 15-minute window count for nothing. At most 50,000 a run.
  delete from public.signin_failures
  where ctid in (select f.ctid from public.signin_failures f where f.at < now() - interval '15 minutes' limit 50000)
$$;

revoke all on function public.upkeep() from public, anon, authenticated;
grant execute on function public.upkeep() to service_role;
