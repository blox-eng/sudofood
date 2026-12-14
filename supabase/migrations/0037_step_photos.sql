-- A step carries its photos (steps[].attachment_ids). A version is written by its author, so a step
-- names only files the author uploaded and the Worker confirmed, or files its recipe already holds
-- (a library photo); a link makes a file as readable as the recipe that shows it, as in
-- check_attachment_ids (0013). A write with no signed-in caller (the service role, a migration) is
-- not held to this. On a change, only the photos a change adds are checked.
create function private.check_step_photos()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  owner uuid := auth.uid();
  held text[];
  unseen integer;
begin
  if owner is null then
    return new;
  end if;
  select coalesce(array_agg(a::text), '{}') into held from public.recipes r, unnest(r.attachment_ids) a where r.id = new.recipe_id;
  select s.n into unseen
  from jsonb_array_elements(new.body -> 'steps') with ordinality s(step, n),
    jsonb_array_elements_text(case when jsonb_typeof(s.step -> 'attachment_ids') = 'array' then s.step -> 'attachment_ids' else '[]' end) p(id)
  where lower(p.id) <> all (held)
    and not exists (select 1 from public.attachments f where f.id::text = lower(p.id) and f.user_id = owner and f.status = 'uploaded')
    and (tg_op = 'INSERT' or not exists (
      select 1 from jsonb_array_elements(old.body -> 'steps') o(step), jsonb_array_elements_text(
        case when jsonb_typeof(o.step -> 'attachment_ids') = 'array' then o.step -> 'attachment_ids' else '[]' end) q(id)
      where lower(q.id) = lower(p.id)))
  order by s.n
  limit 1;
  if unseen is not null then
    raise exception 'Step % names a photo that is not yours, or not yet confirmed.', unseen using errcode = 'PT403';
  end if;
  return new;
end $$;

revoke all on function private.check_step_photos() from public, anon, authenticated;

-- After check_body (alphabetical order), so the body's structure is known when this reads it.
drop trigger if exists check_step_photos on public.recipe_versions;
create trigger check_step_photos before insert or update of body on public.recipe_versions
  for each row execute function private.check_step_photos();
