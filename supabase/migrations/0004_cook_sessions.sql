-- Cook sessions (Task 11). The Worker alone writes them, through the service role, so a cook's own
-- token cannot skip steps, revive a session or start one past the API's checks straight at PostgREST.
-- Cooks keep reading their own sessions under row-level security. serves 1–100 is checked since 0001.

-- A checkpoint question is waiting for the cook's answer.
alter table public.cook_sessions add column asking boolean not null default false;

-- "continue 7f3k2q": the six characters alone name a cook, so they are unique across all sessions.
create unique index cook_sessions_suffix_idx on public.cook_sessions (right(code, 6));

revoke insert, update on public.cook_sessions from authenticated;
drop policy "own sessions: start" on public.cook_sessions;
drop policy "own sessions: advance" on public.cook_sessions;

-- "expired" is computed when a session is read, never stored.
alter table public.cook_sessions drop constraint cook_sessions_state_check;
alter table public.cook_sessions add constraint cook_sessions_state_check check (state in ('cooking', 'waiting', 'finished'));
alter table public.cook_sessions add constraint cook_sessions_wait_check check (state <> 'waiting' or wait_until is not null);

-- Every write is activity, stamped by the database; a session idle for more than 7 days has expired
-- and no write brings it back.
create function private.stamp_cook_session()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and old.last_activity < now() - interval '7 days' then
    raise exception 'This cook session expired.' using errcode = 'P0001';
  end if;
  new.last_activity := now();
  return new;
end $$;

revoke all on function private.stamp_cook_session() from public, anon, authenticated;

create trigger stamp_cook_session before insert or update on public.cook_sessions
  for each row execute function private.stamp_cook_session();
