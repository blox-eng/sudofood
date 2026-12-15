-- A cook publishes their own recipe, and the owner can take any recipe down. Safe to run twice.

-- A recipe its cook published went live without the owner's review: its words are the cook's. The mark
-- stays when the cook's account goes (author_id becomes null). Only publish_own_recipe sets it.
alter table public.recipes add column if not exists written_by_cook boolean not null default false;

alter table public.recipes drop constraint if exists recipes_status_check;
alter table public.recipes add constraint recipes_status_check
  check (status in ('draft', 'published', 'rejected', 'taken_down'));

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
  -- A rejected recipe stays rejected, and a taken-down one stays down.
  update public.recipes r
  set current_version = newest,
      status = case when newest is null or r.status in ('rejected', 'taken_down') then r.status else 'published' end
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

-- The author publishes their newest draft version: a draft recipe at the address they pick, a live
-- one under its own address. Only the Worker calls it, after it checked checked_body (the version's
-- body) as it checks every draft: a version written straight to the database is never published
-- unchecked. Everything the owner's review checks still holds: the address rule, and only published
-- techniques and equipment.
drop function if exists public.publish_own_recipe(text, text);
create or replace function public.publish_own_recipe(author uuid, recipe_id text, slug text, checked_body jsonb)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  recipe public.recipes;
  draft public.recipe_versions;
  published text;
  parent_status text;
begin
  select * into recipe from public.recipes r
    where r.id = publish_own_recipe.recipe_id and r.author_id = author and r.status <> 'rejected';
  if found then
    select * into draft from public.recipe_versions v
      where v.recipe_id = recipe.id and v.status = 'draft' order by v.version desc limit 1;
  end if;
  if recipe.id is null or draft.version is null then
    raise exception 'No draft of yours has that id.' using errcode = 'PT404';
  end if;
  -- A copy of a taken-down recipe stays a draft. The parent row stays locked until this commits, so a
  -- take-down running at the same moment waits for it.
  if recipe.based_on_uuid is not null then
    select p.status into parent_status from public.recipes p where p.uuid = recipe.based_on_uuid for share;
    if parent_status = 'taken_down' then
      raise exception 'The recipe it was made from was taken down, so it cannot go live.' using errcode = 'PT409';
    end if;
  end if;
  if draft.body is distinct from checked_body then
    raise exception 'The draft changed while publishing. Try again.' using errcode = 'PT409';
  end if;
  if exists (select 1 from unnest(draft.link_ids) l(id) where not exists (select 1 from public.links k where k.id = l.id)) then
    raise exception 'The recipe names a food code sudo.food does not hold. Send the codes again.' using errcode = 'PT422';
  end if;
  begin
    published := private.publish_version(recipe.id, draft.version,
      private.content_sha256(private.version_content(recipe, draft)),
      case when recipe.id like 'draft-%' then slug else recipe.id end);
    update public.recipes r set written_by_cook = true where r.id = published;
    return published;
  exception
    when unique_violation then
      raise exception 'That address is taken. Pick another.' using errcode = 'PT409';
    when sqlstate 'PT409' then
      if sqlerrm like 'The slug % is in use.' then
        raise exception 'That address is taken. Pick another.' using errcode = 'PT409';
      end if;
      raise;
  end;
end $$;

revoke all on function public.publish_own_recipe(uuid, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.publish_own_recipe(uuid, text, text, jsonb) to service_role;

-- The owner takes a live recipe down and puts it back.
create or replace function public.admin_take_down(recipe text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.recipes r set status = 'taken_down' where r.id = recipe and r.status = 'published';
  if found then return 'ok'; end if;
  return case when exists (select 1 from public.recipes r where r.id = recipe) then 'not-live' else 'no-recipe' end;
end $$;

create or replace function public.admin_restore(recipe text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.recipes r set status = 'published' where r.id = recipe and r.status = 'taken_down';
  if found then return 'ok'; end if;
  return case when exists (select 1 from public.recipes r where r.id = recipe) then 'not-taken-down' else 'no-recipe' end;
end $$;

revoke all on function public.admin_take_down(text), public.admin_restore(text) from public, anon, authenticated;
grant execute on function public.admin_take_down(text), public.admin_restore(text) to service_role;

-- A taken-down recipe and its versions are its author's alone to read.
drop policy if exists "published or own" on public.recipe_versions;
create policy "published or own" on public.recipe_versions for select to anon, authenticated
  using (exists (
    select 1 from public.recipes r where r.id = recipe_id
      and ((recipe_versions.status = 'published' and r.status <> 'taken_down') or r.author_id = (select auth.uid()))));

create or replace view public.recipes_current with (security_invoker = true) as
  select r.id, r.status, r.author_id, r.current_version, r.attachment_ids, r.created_at, r.updated_at,
    v.body ->> 'title' as title, v.version, v.body, v.total_minutes, v.level, v.main, v.ingredient_tags,
    v.technique_ids, v.equipment_ids, v.search, r.uuid, v.kind_tags, v.link_ids, r.based_on_uuid,
    v.published_at, r.written_by_cook
  from public.recipes r
  join public.recipe_versions v on v.recipe_id = r.id and v.version = r.current_version;

-- A cook copies its recipe's steps and weights: a cook of a cook-written recipe holds the cook's words.
-- The mark is the recipe's when the cook starts; only this trigger sets it.
alter table public.cooks add column if not exists recipe_written_by_cook boolean not null default false;

create or replace function private.stamp_recipe_written_by_cook()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.recipe_written_by_cook := coalesce((select r.written_by_cook from public.recipes r where r.id = new.recipe_id), false);
  return new;
end $$;
revoke all on function private.stamp_recipe_written_by_cook() from public, anon, authenticated;

drop trigger if exists stamp_recipe_written_by_cook on public.cooks;
create trigger stamp_recipe_written_by_cook before insert on public.cooks
  for each row execute function private.stamp_recipe_written_by_cook();
grant select (recipe_written_by_cook) on public.cooks to anon, authenticated;

-- A done cook copies its recipe's text: it is public only while the caller can read its recipe, so a
-- taken-down recipe's cooks are read only by their cooks and the recipe's author.
drop policy if exists "own or public" on public.cooks;
create policy "own or public" on public.cooks for select to anon, authenticated
  using (user_id = (select auth.uid())
    or (status = 'done' and not hidden and exists (select 1 from public.recipes r where r.id = cooks.recipe_id)));
