-- A recipe found by an Open Food Facts code (#12): a line or swap of a kind that holds the code, or
-- one that carries the code itself. The kinds are looked up when the search runs, never stored here.

-- The tags of the lines and of their swaps: a swap names its kind in its tags (spec §2).
create function private.recipe_kind_tags(body jsonb)
returns text[]
language sql
immutable
set search_path = ''
as $$
  select coalesce(array_agg(distinct t order by t), '{}')
  from jsonb_array_elements(body -> 'ingredients') i,
    lateral (select i union all select s from jsonb_array_elements(coalesce(i -> 'swaps', '[]')) s) holder(h),
    jsonb_array_elements_text(coalesce(h -> 'tags', '[]')) t
$$;

-- The link ids the lines and their swaps carry.
create function private.recipe_link_ids(body jsonb)
returns uuid[]
language sql
immutable
set search_path = ''
as $$
  select coalesce(array_agg(distinct l::uuid order by l::uuid), '{}')
  from jsonb_array_elements(body -> 'ingredients') i,
    lateral (select i union all select s from jsonb_array_elements(coalesce(i -> 'swaps', '[]')) s) holder(h),
    jsonb_array_elements_text(coalesce(h -> 'link_ids', '[]')) l
$$;

revoke all on function private.recipe_kind_tags(jsonb), private.recipe_link_ids(jsonb) from public, anon;
grant execute on function private.recipe_kind_tags(jsonb), private.recipe_link_ids(jsonb) to authenticated, service_role;

alter table public.recipe_versions
  add column kind_tags text[] generated always as (private.recipe_kind_tags(body)) stored,
  add column link_ids uuid[] generated always as (private.recipe_link_ids(body)) stored;
create index recipe_versions_kind_tags_idx on public.recipe_versions using gin (kind_tags);
create index recipe_versions_link_ids_idx on public.recipe_versions using gin (link_ids);

-- 0028's view, with the codes' columns and what a recipe is based on, last.
create or replace view public.recipes_current with (security_invoker = true) as
  select r.id, r.status, r.author_id, r.current_version, r.attachment_ids, r.created_at, r.updated_at,
    v.body ->> 'title' as title, v.version, v.body, v.total_minutes, v.level, v.main, v.ingredient_tags,
    v.technique_ids, v.equipment_ids, v.search, r.uuid, v.kind_tags, v.link_ids, r.based_on_uuid
  from public.recipes r
  join public.recipe_versions v on v.recipe_id = r.id and v.version = r.current_version;
