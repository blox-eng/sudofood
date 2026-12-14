-- A recipe page's two reads. Cook photos: the files of the done, non-hidden cooks anyone may read (the
-- "own or public" and "with its cook" policies apply, and the filter repeats them so a signed-in caller's
-- own cooking cook never shows), newest finished cook first; a cook's own photos carry no step label,
-- an observation's photo carries the label of its step in the cook's own body. No handle, note or user id.
create or replace function public.recipe_cook_photos(recipe text, max integer)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('attachment_id', p.attachment_id, 'step_label', p.step_label)), '[]'::jsonb)
  from (
    select f.attachment_id, f.step_label
    from (
      select c.updated_at, 0 as part, 0 as step, a.ord, a.id as attachment_id, null::text as step_label
      from public.cooks c, unnest(c.attachment_ids) with ordinality a (id, ord)
      where c.recipe_id = recipe and c.status = 'done' and not c.hidden
      union all
      select c.updated_at, 1, o.step, a.ord, a.id, c.body -> 'steps' -> (o.step - 1) ->> 'label'
      from public.cooks c
      join public.observations o on o.cook_id = c.id
      cross join lateral unnest(o.attachment_ids) with ordinality a (id, ord)
      where c.recipe_id = recipe and c.status = 'done' and not c.hidden
    ) f
    order by f.updated_at desc, f.part, f.step, f.ord
    limit greatest(max, 0)
  ) p
$$;

-- A recipe's family: every published recipe below it, through based_on_uuid, depth then title.
-- Runs as its owner because a rejected variation is hidden from readers while its published child is
-- not; it returns published rows only and no column carries a rejected recipe's id or title (parent_id and
-- parent_title are null and parent_published false when the parent is not published). Each row carries its
-- rating count and average (done, non-hidden cooks, as recipe_rating counts them). Depth at most 20.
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
      (select count(*) from public.cooks c where c.recipe_id = t.id and c.status = 'done' and not c.hidden and c.rating is not null) as rating_count,
      (select round(avg(c.rating), 1) from public.cooks c where c.recipe_id = t.id and c.status = 'done' and not c.hidden and c.rating is not null) as rating_average
    from tree t
    join public.recipe_versions v on v.recipe_id = t.id and v.status = 'published'
      and v.version = (select r.current_version from public.recipes r where r.id = t.id)
    join public.recipes p on p.uuid = t.parent_uuid
    left join public.recipe_versions pv on pv.recipe_id = p.id and pv.version = p.current_version
    where t.depth > 0 and t.status = 'published'
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', f.id, 'title', f.title, 'parent_id', f.parent_id,
    'parent_title', f.parent_title, 'parent_published', f.parent_published,
    'rating_count', f.rating_count, 'rating_average', f.rating_average) order by f.depth, f.title, f.id), '[]'::jsonb)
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
    'parent_published', case when s.based_on_uuid is not null then coalesce(p.status = 'published', false) end)
  from top t
  join public.recipes m on m.id = t.id
  join public.recipe_versions mv on mv.recipe_id = m.id and mv.version = m.current_version
  join public.recipes s on s.id = recipe
  left join public.recipes p on p.uuid = s.based_on_uuid
  left join public.recipe_versions pv on pv.recipe_id = p.id and pv.version = p.current_version
$$;

revoke all on function public.recipe_cook_photos(text, integer) from public, anon, authenticated, service_role;
grant execute on function public.recipe_cook_photos(text, integer) to anon, authenticated;
revoke all on function public.recipe_family(text) from public, anon, authenticated, service_role;
grant execute on function public.recipe_family(text) to anon, authenticated;
revoke all on function public.recipe_mother(text) from public, anon, authenticated, service_role;
grant execute on function public.recipe_mother(text) to anon, authenticated;
