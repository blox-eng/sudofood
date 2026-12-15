-- A cook that declined to vote stays declined: no 👍 or 👎 after it, from any client or a replayed form.
-- check_vote is 0040's with that one rule added. Safe to run twice.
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
  if old.vote = 'declined' and new.vote in ('up', 'down') then
    raise exception 'You declined to vote on this cook.' using errcode = 'PT409';
  end if;
  if new.vote <> 'declined'
     and exists (select 1 from public.recipes r where r.id = new.recipe_id and r.author_id = new.user_id) then
    raise exception 'You can''t vote on your own recipe.' using errcode = 'PT422';
  end if;
  return new;
end $$;

revoke all on function private.check_vote() from public, anon, authenticated;
