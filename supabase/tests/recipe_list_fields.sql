-- The recipe list (0048) carries what a cook picks tonight's recipe by: how many photos a recipe holds,
-- how many cooks finished it in public, and the handle of the cook who wrote it.
begin;
create extension if not exists pgtap with schema extensions;

select plan(16);

insert into auth.users (id, instance_id, aud, role, email) values
  ('a4000000-0000-4000-8000-0000000000a4', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-list-a@example.test'),
  ('b4000000-0000-4000-8000-0000000000b4', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-list-b@example.test');
insert into public.profiles (user_id, handle) values
  ('a4000000-0000-4000-8000-0000000000a4', 'pgtap_list_a'), ('b4000000-0000-4000-8000-0000000000b4', 'pgtap_list_b');
-- a, b: the recipe's photos. c: a step photo it does not hold.
insert into public.attachments (id, user_id, status) values
  ('a4100000-0000-4000-8000-00000000000a', null, 'uploaded'),
  ('a4100000-0000-4000-8000-00000000000b', null, 'uploaded'),
  ('a4100000-0000-4000-8000-00000000000c', null, 'uploaded');
insert into public.recipes (id, title, attachment_ids) values
  ('pgtap-list', 'Pgtap list', array['a4100000-0000-4000-8000-00000000000a', 'a4100000-0000-4000-8000-00000000000b']::uuid[]);
insert into public.recipes (id, title, author_id, written_by_cook) values
  ('pgtap-list-own', 'Pgtap list own', 'a4000000-0000-4000-8000-0000000000a4', true);
insert into public.recipes (id, title, author_id, written_by_cook, status) values
  ('pgtap-list-down', 'Pgtap list down', 'a4000000-0000-4000-8000-0000000000a4', true, 'taken_down');
insert into public.recipe_versions (recipe_id, version, status, body) values
  ('pgtap-list', 1, 'published', '{"title": "Pgtap list", "base_servings": 2, "main": "egg", "level": "easy", "total_minutes": 5, "ingredients": [],
    "steps": [{"technique": "sear", "equipment_ids": []},
      {"technique": "sear", "equipment_ids": [], "attachment_ids": ["a4100000-0000-4000-8000-00000000000b", "a4100000-0000-4000-8000-00000000000c"]}]}'),
  ('pgtap-list-own', 1, 'published', '{"title": "Pgtap list own", "base_servings": 2, "main": "egg", "level": "easy", "total_minutes": 5, "ingredients": [],
    "steps": [{"technique": "sear", "equipment_ids": []}]}');

select is((select photos from public.recipes_current where id = 'pgtap-list'), 3,
  'photos counts each id once, from the recipe and from every step');
select is((select photos from public.recipes_current where id = 'pgtap-list-own'), 0, 'a recipe with no photo holds 0');
select row_eq($$ select step1, step_photos, step_count, ingredient_count, base_servings from public.recipes_current where id = 'pgtap-list' $$,
  row(null::text, '[[], ["a4100000-0000-4000-8000-00000000000b", "a4100000-0000-4000-8000-00000000000c"]]'::jsonb, 2, 0, '2'::jsonb),
  'the list reads what the page shows of a body, a step with no photo list as none');

-- d1: done. d2: done and hidden. d3: still cooking.
insert into public.cooks (id, user_id, recipe_id, version, servings, body, status, hidden) values
  ('d4000000-0000-4000-8000-000000000001', 'b4000000-0000-4000-8000-0000000000b4', 'pgtap-list', 1, 2, '{"steps": [{"technique": "sear"}]}', 'done', false),
  ('d4000000-0000-4000-8000-000000000002', 'b4000000-0000-4000-8000-0000000000b4', 'pgtap-list', 1, 2, '{"steps": [{"technique": "sear"}]}', 'done', true),
  ('d4000000-0000-4000-8000-000000000003', 'b4000000-0000-4000-8000-0000000000b4', 'pgtap-list', 1, 2, '{"steps": [{"technique": "sear"}]}', 'cooking', false);
select is((select cooked from public.recipes_current where id = 'pgtap-list'), 1, 'cooked counts done cooks that are not hidden');

-- An old updated_at, set past the touch trigger: now() is one moment inside this test's transaction.
alter table public.recipes disable trigger touch;
update public.recipes set updated_at = '2026-01-01T00:00:00Z' where id = 'pgtap-list';
alter table public.recipes enable trigger touch;
insert into public.cooks (id, user_id, recipe_id, version, servings, body, status) values
  ('d4000000-0000-4000-8000-000000000004', 'b4000000-0000-4000-8000-0000000000b4', 'pgtap-list', 1, 2, '{"steps": [{"technique": "sear"}]}', 'cooking');
select is((select updated_at from public.recipes where id = 'pgtap-list'), '2026-01-01T00:00:00Z'::timestamptz,
  'starting a cook, which leaves cooked as it was, changes no recipe''s updated_at');
update public.cooks set hidden = false where id = 'd4000000-0000-4000-8000-000000000002';
select is((select cooked from public.recipes_current where id = 'pgtap-list'), 2, 'un-hiding a done cook counts it');
select is((select updated_at from public.recipes where id = 'pgtap-list'), '2026-01-01T00:00:00Z'::timestamptz,
  'a cook changes no recipe''s updated_at');

delete from public.cooks where id = 'd4000000-0000-4000-8000-000000000001';
select is((select cooked from public.recipes_current where id = 'pgtap-list'), 1, 'deleting a done cook uncounts it');

update public.cooks set status = 'done' where id = 'd4000000-0000-4000-8000-000000000003';
select is((select cooked from public.recipes_current where id = 'pgtap-list'), 2, 'finishing a cook counts it');

select is((select author_handle from public.recipes_current where id = 'pgtap-list-own'), 'pgtap_list_a',
  'a recipe a cook wrote carries its author''s handle');
select is((select author_handle from public.recipes_current where id = 'pgtap-list'), null::text, 'a library recipe carries none');

set local role anon;
set local request.jwt.claims to '{}';
select is((select author_handle from public.recipes_current where id = 'pgtap-list-own'), 'pgtap_list_a',
  'anyone reads the author''s handle');
select is(public.recipe_author_handle('pgtap-list-down'), null::text,
  'a taken-down recipe names no author, even to a direct call');
select is((select array[photos, cooked] from public.recipes_current where id = 'pgtap-list'), array[3, 2], 'anyone reads photos and cooked');
reset role;

select ok(not has_function_privilege('authenticated', 'private.count_recipe_cooks()', 'execute'), 'a cook cannot run the count');
select ok(not has_schema_privilege('anon', 'private', 'usage'), 'anon has no use of schema private');

select * from finish();
rollback;
