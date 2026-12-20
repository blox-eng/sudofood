-- A recipe's photo list changes only from a live session. set_own_recipe_photos (0049) and
-- add_own_recipe_photos (0055) run as their definer, so the "live session only" policies (0003) never
-- saw them: a token whose session was signed out, but not yet expired, could still change photos. They
-- are now wrappers that check the session first, with the words and code a signed-out write gets
-- elsewhere, around private functions that do the work. The Worker's publish paths, publish_own_change
-- and publish_own_photos, carry no session and call the private functions directly.
-- set_recipe_photos also takes the author's write-limit lock before the row, as 0056 does for adding,
-- and publish_own_change takes it before it publishes, so update_recipe's list and a new version of the
-- same recipe no longer lock in opposite orders.
-- Safe to run twice.
create or replace function private.set_recipe_photos(recipe text, ids uuid[])
returns uuid[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller uuid := auth.uid();
  target public.recipes;
begin
  -- The author's write-limit lock, then the row: the order a version write takes them in.
  if caller is not null then
    perform pg_advisory_xact_lock(hashtext('write_limit:' || caller::text));
  end if;
  select * into target from public.recipes r
    where r.id = set_recipe_photos.recipe and r.author_id = caller and r.status = 'published'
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
  ids := ids || coalesce((
    select array_agg(f.id order by f.pos)
    from (
      select p.id::uuid as id, min(s.n * 1000 + p.k) as pos
      from public.recipe_versions v
        cross join lateral jsonb_array_elements(v.body -> 'steps') with ordinality s(step, n)
        cross join lateral jsonb_array_elements_text(
          case when jsonb_typeof(s.step -> 'attachment_ids') = 'array' then s.step -> 'attachment_ids' else '[]' end
        ) with ordinality p(id, k)
      where v.recipe_id = target.id and v.version = target.current_version
        and p.id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        and p.id::uuid <> all (ids)
      group by p.id::uuid
    ) f), '{}');
  if cardinality(ids) > 50 then
    raise exception 'This recipe holds 50 photos.' using errcode = 'PT422';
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

revoke all on function private.set_recipe_photos(text, uuid[]) from public, anon, authenticated;

create or replace function private.add_recipe_photos(recipe text, covers uuid[], rest uuid[])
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
    where r.id = add_recipe_photos.recipe and r.author_id = caller and r.status in ('published', 'draft')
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
    return private.set_recipe_photos(target.id, ids);
  end if;
  if cardinality(ids) > 50 then
    raise exception 'This recipe holds 50 photos.' using errcode = 'PT422';
  end if;
  update public.recipes r set attachment_ids = ids where r.id = target.id;
  return ids;
end $$;

revoke all on function private.add_recipe_photos(text, uuid[], uuid[]) from public, anon, authenticated;

create or replace function public.set_own_recipe_photos(recipe text, ids uuid[])
returns uuid[]
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or not private.session_live() then
    raise exception 'Sign in to change a recipe''s photos.' using errcode = '42501';
  end if;
  return private.set_recipe_photos(recipe, ids);
end $$;

revoke all on function public.set_own_recipe_photos(text, uuid[]) from public, anon;
grant execute on function public.set_own_recipe_photos(text, uuid[]) to authenticated;

create or replace function public.add_own_recipe_photos(recipe text, covers uuid[], rest uuid[])
returns uuid[]
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or not private.session_live() then
    raise exception 'Sign in to change a recipe''s photos.' using errcode = '42501';
  end if;
  return private.add_recipe_photos(recipe, covers, rest);
end $$;

revoke all on function public.add_own_recipe_photos(text, uuid[], uuid[]) from public, anon;
grant execute on function public.add_own_recipe_photos(text, uuid[], uuid[]) to authenticated;

create or replace function public.publish_own_change(author uuid, recipe_id text, checked_body jsonb, ids uuid[])
returns uuid[]
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtext('write_limit:' || author::text));
  perform public.publish_own_recipe(author, recipe_id, recipe_id, checked_body);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', author, 'role', 'authenticated')::text, true);
  return private.set_recipe_photos(recipe_id, ids);
end $$;

revoke all on function public.publish_own_change(uuid, text, jsonb, uuid[]) from public, anon, authenticated;
grant execute on function public.publish_own_change(uuid, text, jsonb, uuid[]) to service_role;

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
  return private.add_recipe_photos(recipe_id, covers, rest);
end $$;

revoke all on function public.publish_own_photos(uuid, text, jsonb, uuid[], uuid[]) from public, anon, authenticated;
grant execute on function public.publish_own_photos(uuid, text, jsonb, uuid[], uuid[]) to service_role;
