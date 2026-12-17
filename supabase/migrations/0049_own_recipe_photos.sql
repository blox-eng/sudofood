-- The author of a live recipe they wrote (written_by_cook) sets, reorders and removes its photos; the
-- first is the cover. Row-level security lets a cook change only a draft row, so this runs as its
-- definer, with the cook's own sign-in. It writes no version: a version's step photos are its own.
-- Every id is one the recipe holds, or the cook's own confirmed upload, as check_attachment_ids
-- (0013) holds, and a recipe holds 50 photos at most. A taken-down recipe is not live: it answers
-- as one that is not the cook's. Safe to run twice.
create or replace function public.set_own_recipe_photos(recipe text, ids uuid[])
returns uuid[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller uuid := auth.uid();
  target public.recipes;
begin
  select * into target from public.recipes r
    where r.id = set_own_recipe_photos.recipe and r.author_id = caller and r.status = 'published'
    for update;
  if caller is null or target.id is null then
    raise exception 'No recipe of yours has that id.' using errcode = 'PT404';
  end if;
  if not target.written_by_cook then
    raise exception 'A library recipe''s photos are the owner''s to change.' using errcode = 'PT409';
  end if;
  ids := coalesce(ids, '{}');
  if cardinality(ids) > 50 then
    raise exception 'This recipe holds 50 photos.' using errcode = 'PT422';
  end if;
  if cardinality(ids) <> (select count(distinct a) from unnest(ids) a) then
    raise exception 'attachment_ids names a photo twice.' using errcode = 'PT422';
  end if;
  if exists (select 1 from unnest(ids) a(id)
             where a.id <> all (target.attachment_ids)
               and not exists (select 1 from public.attachments f where f.id = a.id and f.user_id = caller)) then
    raise exception 'Attach only files you uploaded.' using errcode = 'PT403';
  end if;
  if exists (select 1 from public.attachments f
             where f.id = any (ids) and f.id <> all (target.attachment_ids) and f.status <> 'uploaded') then
    raise exception 'A file is attached once its upload is confirmed.' using errcode = 'PT409';
  end if;
  -- Any update of the column counts as a draft write, so an unchanged list writes nothing.
  if ids is distinct from target.attachment_ids then
    update public.recipes r set attachment_ids = ids where r.id = target.id;
  end if;
  return ids;
end $$;

revoke all on function public.set_own_recipe_photos(text, uuid[]) from public, anon;
grant execute on function public.set_own_recipe_photos(text, uuid[]) to authenticated;
