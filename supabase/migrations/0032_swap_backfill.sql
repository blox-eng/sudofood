-- Production applied the starter library (0014) before a swap named its kind, so the live calamari,
-- doner and porchetta swaps have no tags, and the pantry cannot match them (spec §2). A library
-- recipe has no author, so nobody can update_recipe it: this makes, for each swap without tags, a
-- draft version above the newest that carries them. The owner publishes each with publish_draft, so
-- the draft review stays the gate. A fresh database (0014 regenerated with the tags) gets none.
create function private.backfill_swap_tags()
returns void
language plpgsql
set search_path = ''
as $$
declare
  wanted record;
  newest public.recipe_versions;
  line integer;
  swap integer;
begin
  for wanted in
    select * from (values
      ('calamari', 'frozen-calamari', '["calamari", "squid", "seafood"]'::jsonb, 'frozen'),
      ('doner', 'beef-mince', '["beef", "mince", "meat"]'::jsonb, null),
      ('porchetta', 'pork-back', '["pork", "back"]'::jsonb, null)
    ) w(recipe_id, swap_id, tags, grade)
  loop
    -- A draft that waits already holds this change, or another the owner reviews first.
    continue when exists (select 1 from public.recipe_versions v where v.recipe_id = wanted.recipe_id and v.status = 'draft');
    select v.* into newest from public.recipe_versions v
      where v.recipe_id = wanted.recipe_id and v.status = 'published' order by v.version desc limit 1;
    continue when newest.recipe_id is null;
    select l.n - 1, s.n - 1 into line, swap
      from jsonb_array_elements(newest.body -> 'ingredients') with ordinality l(item, n),
        jsonb_array_elements(coalesce(l.item -> 'swaps', '[]')) with ordinality s(item, n)
      where s.item ->> 'id' = wanted.swap_id and not (s.item ? 'tags');
    continue when line is null;
    insert into public.recipe_versions (recipe_id, version, body)
    values (
      wanted.recipe_id,
      (select max(v.version) + 1 from public.recipe_versions v where v.recipe_id = wanted.recipe_id),
      jsonb_set(newest.body, array['ingredients', line::text, 'swaps', swap::text],
        (newest.body #> array['ingredients', line::text, 'swaps', swap::text])
          || jsonb_build_object('tags', wanted.tags)
          || case when wanted.grade is null then '{}'::jsonb else jsonb_build_object('grade', wanted.grade) end)
    );
  end loop;
end $$;
revoke all on function private.backfill_swap_tags() from public, anon, authenticated;

select private.backfill_swap_tags();
