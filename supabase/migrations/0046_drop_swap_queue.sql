-- The swap-suggestion queue goes: a cook's variation is a recipe of its own now, not a swap waiting
-- for the owner. The order matters: swap_content takes the table's row type, so it goes before the table;
-- from_own_cook backs one of the table's policies, so it goes after.
drop function if exists public.admin_publish_swap(uuid, text, jsonb, integer);
drop function if exists private.publish_swap(uuid, text, jsonb, integer);
drop function if exists private.swap_content(public.swap_suggestions);
drop table if exists public.swap_suggestions;
drop function if exists private.from_own_cook(uuid, uuid, integer, text);

-- 0030's queue without the swap branch. Same signature and settings, so the service role's grant stays.
create or replace function public.admin_drafts()
returns table (kind text, id text, version integer, content jsonb, sha256 text, created_at timestamptz)
language sql
stable
set search_path = ''
as $$
  select d.kind, d.id, d.version, d.content, private.content_sha256(d.content), d.created_at
  from (
    select 'recipe' as kind, v.recipe_id as id, v.version, private.version_content(r, v) as content, v.created_at
    from public.recipe_versions v join public.recipes r on r.id = v.recipe_id
    where v.status = 'draft' and r.status <> 'rejected'
    union all
    select 'technique', t.id, null, private.technique_content(t), t.created_at from public.techniques t where t.status = 'draft'
    union all
    select 'equipment', e.id, null, private.equipment_content(e), e.created_at from public.equipment e where e.status = 'draft'
  ) d
  order by d.created_at, d.id
$$;
