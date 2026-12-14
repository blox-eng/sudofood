-- A version records when it was published. Earlier versions never recorded it, so theirs stays null:
-- the time is not guessed. No API role has a column grant on it (0013 grants insert of recipe_id,
-- version, body and update of body); the trigger stamps it once, when a row becomes published, and
-- keeps it as it was on every later write, whoever writes.
alter table public.recipe_versions add column if not exists published_at timestamptz;

create or replace function private.stamp_published_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'published' and (tg_op = 'INSERT' or old.status <> 'published') then
    new.published_at := clock_timestamp();
  elsif tg_op = 'INSERT' then
    new.published_at := null;
  else
    new.published_at := old.published_at;
  end if;
  return new;
end $$;

revoke all on function private.stamp_published_at() from public, anon, authenticated;

create trigger stamp_published_at before insert or update on public.recipe_versions
  for each row execute function private.stamp_published_at();

-- 0031's view, with the publish time last.
create or replace view public.recipes_current with (security_invoker = true) as
  select r.id, r.status, r.author_id, r.current_version, r.attachment_ids, r.created_at, r.updated_at,
    v.body ->> 'title' as title, v.version, v.body, v.total_minutes, v.level, v.main, v.ingredient_tags,
    v.technique_ids, v.equipment_ids, v.search, r.uuid, v.kind_tags, v.link_ids, r.based_on_uuid,
    v.published_at
  from public.recipes r
  join public.recipe_versions v on v.recipe_id = r.id and v.version = r.current_version;
