-- A recipe's public rating for its page: how many done cooks rated it and their average, one decimal.
-- The filter repeats the "own or public" policy's condition, so a signed-in caller's own cooking cook
-- is never counted; the answer holds two numbers and names nobody. Uses cooks_recipe_idx.
create or replace function public.recipe_rating(recipe text)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select jsonb_build_object('count', count(*), 'average', round(avg(c.rating), 1))
  from public.cooks c
  where c.recipe_id = recipe and c.status = 'done' and not c.hidden and c.rating is not null
$$;

revoke all on function public.recipe_rating(text) from public, anon, authenticated, service_role;
grant execute on function public.recipe_rating(text) to anon, authenticated;
