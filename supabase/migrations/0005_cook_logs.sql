-- Cook logs (Task 12). A cook writes their own logs with their own token, so the database holds the
-- same rules as the API for a call straight at PostgREST: a log names only a finished cook of the
-- cook's own, of the recipe it cooked, and each cook is logged once. Notes and changes up to 2,000
-- characters and the rating 1–5 are checked since 0001.

drop policy "own logs: write" on public.cook_logs;
create policy "own logs: write" on public.cook_logs
  for insert to authenticated with check (
    user_id = (select auth.uid())
    and (session_code is null or exists (
      select 1 from public.cook_sessions s
      where s.code = session_code
        and s.user_id = (select auth.uid())
        and s.recipe_id = cook_logs.recipe_id
        and s.state = 'finished'
    ))
  );

create unique index cook_logs_session_idx on public.cook_logs (session_code);
