-- A starter-library draft is born with its slug as its id (0014), so rejecting one left the slug held
-- and private.publish_version answered PT409 "The slug % is in use." for any other draft. This is the
-- 2026-12-11 smash-burger incident, cleared by deleting the rows by hand.
--
-- The rejected row is renamed to draft-<uuid>, not deleted: the rejection stays on the record under
-- the same uuid. The foreign keys to recipes.id cascade, so its versions and any cook's
-- recipe_draft_id follow, and keep_published_version lets a rejected version follow its recipe.
-- Only a recipe that never published is renamed: a published recipe keeps its slug.
create function private.free_rejected_slug()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'rejected' and old.status = 'draft' and old.current_version is null and old.id not like 'draft-%' then
    new.id := 'draft-' || old.uuid;
  end if;
  return new;
end $$;

revoke all on function private.free_rejected_slug() from public, anon, authenticated;

create trigger free_rejected_slug before update of status on public.recipes
  for each row execute function private.free_rejected_slug();

update public.recipes set id = 'draft-' || uuid
  where status = 'rejected' and current_version is null and id not like 'draft-%';
