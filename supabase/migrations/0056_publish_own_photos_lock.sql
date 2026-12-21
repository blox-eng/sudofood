-- add_photo's writes (0055) take their locks in the order every recipe write does. A write to a recipe
-- or its versions holds the author's write-limit lock (enforce_write_limit's advisory lock) and then
-- the recipe's row. add_own_recipe_photos locked the row first, so a step photo's new version waiting
-- on the row while holding the write-limit lock deadlocked with it. Both functions now take the
-- write-limit lock first, then the row.
-- publish_own_photos also locks the row before it publishes: publish_own_recipe reads the row unlocked
-- and publish_version checks it unchanged, so a cover or gallery photo added between the two refused
-- the step photo with "The draft changed after it was reviewed." Safe to run twice.
create or replace function public.add_own_recipe_photos(recipe text, covers uuid[], rest uuid[])
returns uuid[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller uuid := auth.uid();
  target public.recipes;
  ids uuid[];
begin
  if caller is not null then
    perform pg_advisory_xact_lock(hashtext('write_limit:' || caller::text));
  end if;
  select * into target from public.recipes r
    where r.id = add_own_recipe_photos.recipe and r.author_id = caller and r.status in ('published', 'draft')
    for update;
  if caller is null or target.id is null then
    raise exception 'No recipe of yours has that id.' using errcode = 'PT404';
  end if;
  covers := coalesce(covers, '{}');
  rest := coalesce(rest, '{}');
  -- Publishing a version already lists its step photos (publish_own_photos): each new photo is listed once.
  ids := covers || coalesce((
    select array_agg(h.id order by h.n) from unnest(target.attachment_ids) with ordinality h(id, n)
    where h.id <> all (covers || rest)), '{}') || rest;
  if target.status = 'published' then
    return public.set_own_recipe_photos(target.id, ids);
  end if;
  if cardinality(ids) > 50 then
    raise exception 'This recipe holds 50 photos.' using errcode = 'PT422';
  end if;
  update public.recipes r set attachment_ids = ids where r.id = target.id;
  return ids;
end $$;

revoke all on function public.add_own_recipe_photos(text, uuid[], uuid[]) from public, anon;
grant execute on function public.add_own_recipe_photos(text, uuid[], uuid[]) to authenticated;

create or replace function public.publish_own_photos(author uuid, recipe_id text, checked_body jsonb, covers uuid[], rest uuid[])
returns uuid[]
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtext('write_limit:' || author::text));
  perform 1 from public.recipes r where r.id = publish_own_photos.recipe_id and r.author_id = author for update;
  perform public.publish_own_recipe(author, recipe_id, recipe_id, checked_body);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', author, 'role', 'authenticated')::text, true);
  return public.add_own_recipe_photos(recipe_id, covers, rest);
end $$;

revoke all on function public.publish_own_photos(uuid, text, jsonb, uuid[], uuid[]) from public, anon, authenticated;
grant execute on function public.publish_own_photos(uuid, text, jsonb, uuid[], uuid[]) to service_role;
