-- A cook's variation names its cook (0038's bodies, nothing else changed): recipe_family and recipe_mother add
-- 'handle', the author's current profile handle, only for a recipe the cook wrote. A library recipe, and one whose
-- author's account is gone (author_id null), carry null. No author id, user id or email leaves either function.
create or replace function public.recipe_family(recipe text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with recursive tree (id, uuid, status, parent_uuid, depth) as (
    select r.id, r.uuid, r.status, null::uuid, 0
    from public.recipes r
    where r.id = recipe and r.status = 'published'
    union all
    select r.id, r.uuid, r.status, t.uuid, t.depth + 1
    from tree t
    join public.recipes r on r.based_on_uuid = t.uuid
    where t.depth < 20
  ),
  family as (
    select t.id, t.depth, v.body ->> 'title' as title,
      case when p.status = 'published' then p.id end as parent_id,
      case when p.status = 'published' then pv.body ->> 'title' end as parent_title,
      p.status = 'published' as parent_published,
      case when r.written_by_cook then p_author.handle end as handle,
      (select count(*) from public.cooks c where c.recipe_id = t.id and c.status = 'done' and not c.hidden and c.rating is not null) as rating_count,
      (select round(avg(c.rating), 1) from public.cooks c where c.recipe_id = t.id and c.status = 'done' and not c.hidden and c.rating is not null) as rating_average
    from tree t
    join public.recipe_versions v on v.recipe_id = t.id and v.status = 'published'
      and v.version = (select r.current_version from public.recipes r where r.id = t.id)
    join public.recipes r on r.id = t.id
    left join public.profiles p_author on p_author.user_id = r.author_id
    join public.recipes p on p.uuid = t.parent_uuid
    left join public.recipe_versions pv on pv.recipe_id = p.id and pv.version = p.current_version
    where t.depth > 0 and t.status = 'published'
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', f.id, 'title', f.title, 'parent_id', f.parent_id,
    'parent_title', f.parent_title, 'parent_published', f.parent_published,
    'rating_count', f.rating_count, 'rating_average', f.rating_average, 'handle', f.handle) order by f.depth, f.title, f.id), '[]'::jsonb)
  from family f
$$;

-- The mother of a recipe's family, for its page: the top published recipe of its chain (itself when it has
-- no parent), with its title, and the recipe's own parent as recipe_family names it: no id or title unless
-- the parent is published; parent_published is null when there is no parent. Null for a recipe that is not
-- published. Runs as its owner to walk through a rejected parent. Depth at most 20.
create or replace function public.recipe_mother(recipe text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with recursive up (id, uuid, parent_uuid, status, depth) as (
    select r.id, r.uuid, r.based_on_uuid, r.status, 0
    from public.recipes r
    where r.id = recipe and r.status = 'published'
    union all
    select r.id, r.uuid, r.based_on_uuid, r.status, u.depth + 1
    from up u
    join public.recipes r on r.uuid = u.parent_uuid
    where u.depth < 20
  ),
  top as (
    select u.id from up u where u.status = 'published' order by u.depth desc limit 1
  )
  select jsonb_build_object(
    'id', m.id, 'title', mv.body ->> 'title',
    'parent_id', case when p.status = 'published' then p.id end,
    'parent_title', case when p.status = 'published' then pv.body ->> 'title' end,
    'parent_published', case when s.based_on_uuid is not null then coalesce(p.status = 'published', false) end,
    'handle', case when s.written_by_cook then s_author.handle end)
  from top t
  join public.recipes m on m.id = t.id
  join public.recipe_versions mv on mv.recipe_id = m.id and mv.version = m.current_version
  join public.recipes s on s.id = recipe
  left join public.profiles s_author on s_author.user_id = s.author_id
  left join public.recipes p on p.uuid = s.based_on_uuid
  left join public.recipe_versions pv on pv.recipe_id = p.id and pv.version = p.current_version
$$;

revoke all on function public.recipe_family(text) from public, anon, authenticated, service_role;
grant execute on function public.recipe_family(text) to anon, authenticated;
revoke all on function public.recipe_mother(text) from public, anon, authenticated, service_role;
grant execute on function public.recipe_mother(text) to anon, authenticated;
