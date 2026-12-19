-- The owner credits a library recipe to their own account: it then reads as theirs, a cook's words
-- (written_by_cook), with their handle. Only a recipe with no author that no cook wrote: nobody's
-- recipe changes hands, nor a cook's whose account is gone (its author_id went null, its words stay).
-- The Worker passes the owner's account id, from the owner's own sign-in, never from the request.
-- The address, versions, photos and status stay. Safe to run twice.
create or replace function public.admin_credit(recipe text, owner uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from auth.users u where u.id = owner) then return 'no-account'; end if;
  update public.recipes r set author_id = owner, written_by_cook = true where r.id = recipe and r.author_id is null and not r.written_by_cook;
  if found then return 'ok'; end if;
  return case when exists (select 1 from public.recipes r where r.id = recipe) then 'authored' else 'no-recipe' end;
end $$;

revoke all on function public.admin_credit(text, uuid) from public, anon, authenticated;
grant execute on function public.admin_credit(text, uuid) to service_role;
