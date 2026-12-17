-- The recipe list carries what a cook picks tonight's recipe by: how many photos a recipe holds, how many
-- cooks finished it in public, and the handle of the cook who wrote it.

-- Done cooks that are not hidden: the cooks anyone reads. Kept on the recipe, so the list sorts and
-- filters by it without counting cooks per row.
alter table public.recipes add column if not exists cooked integer not null default 0;

create or replace function private.count_recipe_cooks()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  recipe text := case tg_op when 'DELETE' then old.recipe_id else new.recipe_id end;
begin
  -- The recipe row first: a cook finished at the same moment waits here, then counts what this one
  -- committed. Counting first, each would miss the other's cook.
  perform 1 from public.recipes r where r.id = recipe for update;
  -- Only when the count moves: an update that keeps cooked is a change to the recipe for the touch trigger.
  update public.recipes r
    set cooked = n.cooked
    from (select count(*)::integer as cooked from public.cooks c where c.recipe_id = recipe and c.status = 'done' and not c.hidden) n
    where r.id = recipe and r.cooked <> n.cooked;
  return null;
end $$;
revoke all on function private.count_recipe_cooks() from public, anon, authenticated;

drop trigger if exists count_recipe_cooks on public.cooks;
create trigger count_recipe_cooks after insert or update of status, hidden or delete on public.cooks
  for each row execute function private.count_recipe_cooks();

-- A cook is not a change to its recipe: a change to cooked alone leaves updated_at, the sitemap's lastmod.
drop trigger if exists touch on public.recipes;
create trigger touch before update on public.recipes
  for each row when (old.cooked is not distinct from new.cooked or (to_jsonb(old) - 'cooked') is distinct from (to_jsonb(new) - 'cooked'))
  execute function private.touch();

update public.recipes r
  set cooked = (select count(*) from public.cooks c where c.recipe_id = r.id and c.status = 'done' and not c.hidden);

grant select (cooked) on public.recipes to anon, authenticated;

-- The author's current handle, only for a published recipe a cook wrote, as recipe_family names it (0047). Runs as its
-- owner because a stranger reads no one's profile; no user id or email leaves it. In public, as recipe_family
-- is: the view below runs as its caller, and anon has no use of schema private.
create or replace function public.recipe_author_handle(recipe text)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select p.handle
  from public.recipes r
  join public.profiles p on p.user_id = r.author_id
  where r.id = recipe and r.written_by_cook and r.status = 'published'
$$;
revoke all on function public.recipe_author_handle(text) from public, anon, authenticated, service_role;
grant execute on function public.recipe_author_handle(text) to anon, authenticated, service_role;

-- 0043's columns in 0043's order, then photos (each id once in any case, from the recipe and from every step of the
-- current version), cooked and author_handle. Then what the recipes page shows of a body, so its list of
-- 500 reads no body: step 1's first 181 characters (one past the preview's 180, so it knows to cut),
-- each step's photo ids, the step and ingredient counts and the base servings.
create or replace view public.recipes_current with (security_invoker = true) as
  select r.id, r.status, r.author_id, r.current_version, r.attachment_ids, r.created_at, r.updated_at,
    v.body ->> 'title' as title, v.version, v.body, v.total_minutes, v.level, v.main, v.ingredient_tags,
    v.technique_ids, v.equipment_ids, v.search, r.uuid, v.kind_tags, v.link_ids, r.based_on_uuid,
    v.published_at, r.written_by_cook,
    (select count(*)::integer from (
      select a::text from unnest(r.attachment_ids) a
      union
      select lower(jsonb_array_elements_text(s -> 'attachment_ids'))
      from jsonb_array_elements(case jsonb_typeof(v.body -> 'steps') when 'array' then v.body -> 'steps' else '[]' end) s
      where jsonb_typeof(s -> 'attachment_ids') = 'array'
    ) ids) as photos,
    r.cooked,
    public.recipe_author_handle(r.id) as author_handle,
    left(v.body -> 'steps' -> 0 ->> 'text', 181) as step1,
    (select coalesce(jsonb_agg(case jsonb_typeof(s -> 'attachment_ids') when 'array' then s -> 'attachment_ids' else '[]' end order by n), '[]')
      from jsonb_array_elements(case jsonb_typeof(v.body -> 'steps') when 'array' then v.body -> 'steps' else '[]' end) with ordinality x(s, n)
    ) as step_photos,
    case jsonb_typeof(v.body -> 'steps') when 'array' then jsonb_array_length(v.body -> 'steps') else 0 end as step_count,
    case jsonb_typeof(v.body -> 'ingredients') when 'array' then jsonb_array_length(v.body -> 'ingredients') else 0 end as ingredient_count,
    v.body -> 'base_servings' as base_servings
  from public.recipes r
  join public.recipe_versions v on v.recipe_id = r.id and v.version = r.current_version;
