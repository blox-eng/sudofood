-- A recipe's 👍 and 👎 for its page and get_recipe, counted as private.score counts them: each other
-- account's latest 👍 or 👎 from a done, non-hidden cook of the recipe, any version. With them the newest
-- 20 of those latest votes that carry a comment, each under the handle its cook was started with. Runs
-- as its owner because no API role reads a cook's account; it answers only for a recipe the caller may
-- read (the recipes policy's condition) and names no account, email or cook. Safe to run twice.
create or replace function public.recipe_votes(recipe text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with latest as (
    select distinct on (c.user_id) c.handle, c.vote, c.vote_comment, c.voted_at, c.id
    from public.recipes r
    join public.cooks c on c.recipe_id = r.id
      and c.status = 'done' and not c.hidden and c.vote in ('up', 'down') and c.user_id is distinct from r.author_id
    where r.id = recipe and (r.status = 'published' or r.author_id = (select auth.uid()))
    order by c.user_id, c.voted_at desc nulls last, c.id
  ), comments as (
    select l.handle, l.vote_comment, l.vote, l.voted_at, l.id
    from latest l
    where coalesce(l.vote_comment, '') <> ''
    order by l.voted_at desc nulls last, l.id
    limit 20
  )
  select jsonb_build_object(
    'up', (select count(*) from latest where vote = 'up'),
    'down', (select count(*) from latest where vote = 'down'),
    'comments', coalesce((select jsonb_agg(jsonb_build_object('handle', handle, 'comment', vote_comment, 'vote', vote)
      order by voted_at desc nulls last, id) from comments), '[]'::jsonb))
$$;

revoke all on function public.recipe_votes(text) from public, anon, authenticated, service_role;
grant execute on function public.recipe_votes(text) to anon, authenticated;
