-- The owner credits a recipe they already wrote but that does not yet read as theirs (author_id is
-- the owner, written_by_cook false), as well as a library recipe. Another account's recipe, and a
-- cook's whose account is gone (author_id null, written_by_cook true), still answer 'authored'.
-- Same signature and grants as 0052. Safe to run twice.
create or replace function public.admin_credit(recipe text, owner uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from auth.users u where u.id = owner) then return 'no-account'; end if;
  update public.recipes r set author_id = owner, written_by_cook = true
    where r.id = recipe and not r.written_by_cook and (r.author_id is null or r.author_id = owner);
  if found then return 'ok'; end if;
  return case when exists (select 1 from public.recipes r where r.id = recipe) then 'authored' else 'no-recipe' end;
end $$;

revoke all on function public.admin_credit(text, uuid) from public, anon, authenticated;
grant execute on function public.admin_credit(text, uuid) to service_role;
