-- A draft renamed and given a photo at the same moment no longer deadlock. 0056's header says every write
-- to a recipe takes the author's write-limit lock and then the recipe's row. That holds for a published
-- recipe only. The rule, by the recipe's status:
-- - Published: the write-limit lock, then the row. A new version takes the lock in enforce_draft_limit
--   before its foreign key locks the row, and publish_own_change, publish_own_photos and
--   set_recipe_photos follow it.
-- - Draft: the row, then the write-limit lock. The Worker's PATCH of a draft row locks it before its
--   enforce_draft_limit trigger takes the lock, and nothing takes the lock and then waits on a draft row:
--   a draft version's PATCH locks only the version, a new version's foreign key takes a key-share lock
--   that a no-key-update lock does not block, and publish_own_recipe runs with no author and takes no
--   write-limit lock.
-- add_recipe_photos took the write-limit lock first for a draft too. It now picks the order by the
-- status it reads, then locks the row only if the status is still that one, so a recipe that changed
-- status in between is not found. A draft row gets the same no-key-update lock its PATCH takes.
-- Safe to run twice.
create or replace function private.add_recipe_photos(recipe text, covers uuid[], rest uuid[])
returns uuid[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller uuid := auth.uid();
  draft boolean := exists (select 1 from public.recipes r
    where r.id = add_recipe_photos.recipe and r.author_id = caller and r.status = 'draft');
  target public.recipes;
  ids uuid[];
begin
  if draft then
    select * into target from public.recipes r
      where r.id = add_recipe_photos.recipe and r.author_id = caller and r.status = 'draft'
      for no key update;
  else
    if caller is not null then
      perform pg_advisory_xact_lock(hashtext('write_limit:' || caller::text));
    end if;
    select * into target from public.recipes r
      where r.id = add_recipe_photos.recipe and r.author_id = caller and r.status = 'published'
      for update;
  end if;
  if caller is null or target.id is null then
    raise exception 'No recipe of yours has that id.' using errcode = 'PT404';
  end if;
  covers := coalesce(covers, '{}');
  rest := coalesce(rest, '{}');
  -- Publishing a version already lists its step photos (publish_own_photos): each new photo is listed once.
  ids := covers || coalesce((
    select array_agg(h.id order by h.n) from unnest(target.attachment_ids) with ordinality h(id, n)
    where h.id <> all (covers || rest)), '{}') || rest;
  if not draft then
    return private.set_recipe_photos(target.id, ids);
  end if;
  if cardinality(ids) > 50 then
    raise exception 'This recipe holds 50 photos.' using errcode = 'PT422';
  end if;
  update public.recipes r set attachment_ids = ids where r.id = target.id;
  return ids;
end $$;

revoke all on function private.add_recipe_photos(text, uuid[], uuid[]) from public, anon, authenticated;
