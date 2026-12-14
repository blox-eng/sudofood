-- A step carries its photos (steps[].attachment_ids). A version is written by its author, so a step
-- names only files the author uploaded and the Worker confirmed, or files its recipe already holds
-- (a library photo); a link makes a file as readable as the recipe that shows it, as in
-- check_attachment_ids (0013). A write with no signed-in caller (the service role, a migration) is
-- not held to this. On a change, only the photos a change adds are checked. A recipe holds 50 photos
-- at most: a version whose step photos would take it past that is refused, so publishing never
-- has to drop one.
create or replace function private.check_step_photos()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  owner uuid := auth.uid();
  held text[];
  unseen integer;
  added integer;
begin
  if owner is null then
    return new;
  end if;
  select coalesce(array_agg(a::text), '{}') into held from public.recipes r, unnest(r.attachment_ids) a where r.id = new.recipe_id;
  select s.n into unseen
  from jsonb_array_elements(new.body -> 'steps') with ordinality s(step, n),
    jsonb_array_elements_text(case when jsonb_typeof(s.step -> 'attachment_ids') = 'array' then s.step -> 'attachment_ids' else '[]' end) p(id)
  where lower(p.id) <> all (held)
    and not exists (select 1 from public.attachments f where f.id::text = lower(p.id) and f.user_id = owner and f.status = 'uploaded')
    and (tg_op = 'INSERT' or not exists (
      select 1 from jsonb_array_elements(old.body -> 'steps') o(step), jsonb_array_elements_text(
        case when jsonb_typeof(o.step -> 'attachment_ids') = 'array' then o.step -> 'attachment_ids' else '[]' end) q(id)
      where lower(q.id) = lower(p.id)))
  order by s.n
  limit 1;
  if unseen is not null then
    raise exception 'Step % names a photo that is not yours, or not yet confirmed.', unseen using errcode = 'PT403';
  end if;
  select count(distinct lower(p.id)) into added
  from jsonb_array_elements(new.body -> 'steps') s(step),
    jsonb_array_elements_text(case when jsonb_typeof(s.step -> 'attachment_ids') = 'array' then s.step -> 'attachment_ids' else '[]' end) p(id)
  where lower(p.id) <> all (held);
  if cardinality(held) + added > 50 then
    raise exception 'This recipe holds 50 photos; a version cannot add more.' using errcode = 'PT422';
  end if;
  return new;
end $$;

revoke all on function private.check_step_photos() from public, anon, authenticated;

-- After check_body (alphabetical order), so the body's structure is known when this reads it.
drop trigger if exists check_step_photos on public.recipe_versions;
create trigger check_step_photos before insert or update of body on public.recipe_versions
  for each row execute function private.check_step_photos();

-- A published version shows its steps' photos, so publishing adds the ones the recipe does not hold
-- to the recipe's photos, after its own (the cover stays first), each once; check_step_photos has
-- kept them within the 50 a recipe holds. The function runs as its definer, with no caller, so check_attachment_ids lets the ids
-- through: check_step_photos has checked them when the version was written. Its own update of the
-- photos runs only when there is one to add: any update of that column counts as a write to the
-- recipe's triggers.
create or replace function private.publish_recipe()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  newest integer := (
    select max(v.version) from public.recipe_versions v
    where v.recipe_id = new.recipe_id and v.status = 'published'
  );
  added uuid[];
begin
  -- A rejected recipe stays rejected.
  update public.recipes r
  set current_version = newest,
      status = case when newest is null or r.status = 'rejected' then r.status else 'published' end
  where r.id = new.recipe_id;

  if newest is not null then
    select array_agg(f.id order by f.pos) into added
    from (
      select p.id::uuid as id, min(s.n * 1000 + p.k) as pos
      from public.recipe_versions v
        cross join public.recipes r
        cross join lateral jsonb_array_elements(v.body -> 'steps') with ordinality s(step, n)
        cross join lateral jsonb_array_elements_text(
          case when jsonb_typeof(s.step -> 'attachment_ids') = 'array' then s.step -> 'attachment_ids' else '[]' end
        ) with ordinality p(id, k)
      where v.recipe_id = new.recipe_id and v.version = newest and r.id = new.recipe_id
        and p.id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        and p.id::uuid <> all (r.attachment_ids)
      group by p.id::uuid
    ) f;
    if added is not null then
      update public.recipes r set attachment_ids = r.attachment_ids || added where r.id = new.recipe_id;
    end if;
  end if;
  return null;
end $$;
