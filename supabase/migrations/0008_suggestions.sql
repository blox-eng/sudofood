-- Suggestions (Task 15). A suggestion is a GitHub issue that the Worker opens as the GitHub App, so
-- the Worker alone records one, after the issue exists. The cook's limits are checked before the
-- issue opens: the Worker first claims one of the cook's writes with the cook's own token, under the
-- same per-cook lock and in the same words as every other write (0007), so a cook past a limit never
-- reaches GitHub and parallel claims count exactly. A claim is given back only when GitHub is known
-- to have opened no issue for it.

revoke insert on public.suggestions from authenticated;
drop policy "own suggestions: record" on public.suggestions;

-- The claim counts the suggestion; recording the issue afterwards must not count it again.
drop trigger enforce_write_limit on public.suggestions;

-- Claims one suggestion for the signed-in cook, or raises the limit's refusal (PT429, PT503). It
-- answers nothing: a ledger id would tell a cook how many writes the whole site makes.
create function public.claim_suggestion()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  cook uuid := auth.uid();
  refusal record;
begin
  if cook is null or not private.session_live() then
    raise exception 'Sign in to suggest a recipe.' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtext('write_limit:' || cook::text));
  refusal := private.write_refusal(cook, 'suggestion');
  if refusal.code is not null then
    raise exception '%', refusal.message using errcode = refusal.code;
  end if;
  insert into private.write_ledger (user_id, kind) values (cook, 'suggestion');
end $$;

revoke all on function public.claim_suggestion() from public, anon, authenticated;
grant execute on function public.claim_suggestion() to authenticated;

-- Gives back the cook's newest suggestion claim, when GitHub is known to have opened no issue for it.
-- Any one of the cook's claims counts the same. The Worker's service role only.
create function public.release_suggestion(cook uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from private.write_ledger
  where id = (select max(l.id) from private.write_ledger l where l.user_id = cook and l.kind = 'suggestion')
$$;

revoke all on function public.release_suggestion(uuid) from public, anon, authenticated;
grant execute on function public.release_suggestion(uuid) to service_role;
