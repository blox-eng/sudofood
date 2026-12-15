-- A done cook carries one vote on the recipe it cooked: up, down, or declined (asked and refused, never
-- counted), with an optional comment. Only a real cook votes, and never on the cook's own recipe.
-- A cook's score: the published recipes they wrote that have a 👍 and are not below zero, plus the 👍
-- on those recipes. Each account's latest 👍 or 👎 on a recipe is its one vote there, so more cooks of
-- the same recipe do not add more votes. Levels start at scores 3, 10 and 30. Safe to run twice.
alter table public.cooks add column if not exists vote text;
alter table public.cooks add column if not exists vote_comment text;
-- When the vote last changed: an edit to the cook's notes does not make an old vote the latest.
alter table public.cooks add column if not exists voted_at timestamptz;
alter table public.cooks drop constraint if exists cooks_vote_check;
alter table public.cooks add constraint cooks_vote_check check (vote in ('up', 'down', 'declined'));
alter table public.cooks drop constraint if exists cooks_vote_comment_check;
alter table public.cooks add constraint cooks_vote_comment_check
  check (vote_comment is null or (char_length(vote_comment) <= 500 and coalesce(vote, '') in ('up', 'down')));

-- A vote needs a done cook of someone else's recipe. A decline is no vote, so the author may decline.
create or replace function private.check_vote()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.vote is not distinct from old.vote then
    return new;
  end if;
  new.voted_at := case when new.vote is null then null else clock_timestamp() end;
  if new.vote is null then
    return new;
  end if;
  if new.status <> 'done' then
    raise exception 'Finish the cook first, then vote.' using errcode = 'PT409';
  end if;
  if new.vote <> 'declined'
     and exists (select 1 from public.recipes r where r.id = new.recipe_id and r.author_id = new.user_id) then
    raise exception 'You can''t vote on your own recipe.' using errcode = 'PT422';
  end if;
  return new;
end $$;

drop trigger if exists check_vote on public.cooks;
create trigger check_vote before insert or update of vote on public.cooks
  for each row execute function private.check_vote();

grant select (vote, vote_comment) on public.cooks to anon, authenticated;
grant update (vote, vote_comment) on public.cooks to authenticated;

-- private.score finds an author's published recipes on every write that scales.
create index if not exists recipes_author_published on public.recipes (author_id) where status = 'published';
create index if not exists cooks_votes on public.cooks (recipe_id)
  where status = 'done' and not hidden and vote in ('up', 'down');

create or replace function private.score(account uuid)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  with latest as (
    select distinct on (c.recipe_id, c.user_id) c.recipe_id, c.vote
    from public.recipes r
    join public.cooks c on c.recipe_id = r.id
      and c.status = 'done' and not c.hidden and c.vote in ('up', 'down') and c.user_id <> account
    where r.author_id = account and r.status = 'published'
    order by c.recipe_id, c.user_id, c.voted_at desc nulls last, c.id
  ), tally as (
    select recipe_id,
      count(*) filter (where vote = 'up') as up,
      count(*) filter (where vote = 'down') as down
    from latest
    group by recipe_id
  )
  select coalesce(count(*) + sum(up), 0)::integer from tally where up >= 1 and up >= down
$$;

create or replace function private.level(score integer)
returns integer
language sql
immutable
set search_path = ''
as $$ select case when score >= 30 then 3 when score >= 10 then 2 when score >= 3 then 1 else 0 end $$;

-- The score that reaches the level after this one, or null at the top.
create or replace function private.next_score(level integer)
returns integer
language sql
immutable
set search_path = ''
as $$ select (array[3, 10, 30])[level + 1] $$;

revoke all on function private.score(uuid), private.level(integer), private.next_score(integer), private.check_vote()
  from public, anon, authenticated;

-- The caller's own level and score.
create or replace function public.my_level()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('level', private.level(s), 'score', s, 'next_score', private.next_score(private.level(s)))
  from (select private.score(auth.uid()) as s) t
$$;

revoke all on function public.my_level() from public, anon;
grant execute on function public.my_level() to authenticated;
