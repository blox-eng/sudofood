-- add_photo adds to a recipe's photos with the row locked (0055): covers first, then the photos held,
-- then the rest; only the author's own live or draft recipe, only their own confirmed uploads.
begin;
create extension if not exists pgtap with schema extensions;

select plan(10);

insert into auth.users (id, instance_id, aud, role, email) values
  ('a5500000-0000-4000-8000-0000000000a5', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-add-a@example.test'),
  ('b5500000-0000-4000-8000-0000000000b5', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-add-b@example.test');
insert into auth.sessions (id, user_id) values
  ('a5550000-0000-4000-8000-0000000000a5', 'a5500000-0000-4000-8000-0000000000a5'),
  ('b5550000-0000-4000-8000-0000000000b5', 'b5500000-0000-4000-8000-0000000000b5');
insert into public.profiles (user_id, handle) values
  ('a5500000-0000-4000-8000-0000000000a5', 'pgtap_add_a'),
  ('b5500000-0000-4000-8000-0000000000b5', 'pgtap_add_b');
insert into public.attachments (id, user_id, status) values
  ('a5500000-0000-4000-8000-000000000001', 'a5500000-0000-4000-8000-0000000000a5', 'uploaded'),
  ('a5500000-0000-4000-8000-000000000002', 'a5500000-0000-4000-8000-0000000000a5', 'uploaded'),
  ('a5500000-0000-4000-8000-000000000003', 'a5500000-0000-4000-8000-0000000000a5', 'uploaded'),
  ('a5500000-0000-4000-8000-000000000004', 'a5500000-0000-4000-8000-0000000000a5', 'uploaded'),
  ('b5500000-0000-4000-8000-000000000001', 'b5500000-0000-4000-8000-0000000000b5', 'uploaded');

create function pg_temp.body(title text) returns jsonb language sql immutable as $$
  select jsonb_build_object('title', title, 'base_servings', 2, 'main', 'salmon', 'level', 'easy',
    'total_minutes', 70, 'ingredients', '[]'::jsonb, 'steps', '[]'::jsonb)
$$;
insert into public.recipes (id, title, author_id, attachment_ids) values
  ('draft-pgtap-add-live', 'live', 'a5500000-0000-4000-8000-0000000000a5', '{a5500000-0000-4000-8000-000000000001}'),
  ('draft-pgtap-add-draft', 'draft', 'a5500000-0000-4000-8000-0000000000a5', '{a5500000-0000-4000-8000-000000000001}');
insert into public.recipe_versions (recipe_id, version, body)
  select r.id, 1, pg_temp.body(r.title) from public.recipes r where r.id like 'draft-pgtap-add-%';
select public.publish_own_recipe('a5500000-0000-4000-8000-0000000000a5', 'draft-pgtap-add-live', 'pgtap-add-live', pg_temp.body('live'));

select ok(not has_function_privilege('anon', 'public.add_own_recipe_photos(text, uuid[], uuid[])', 'execute'),
  'anon cannot add a recipe''s photos');
select ok(not has_function_privilege('authenticated', 'public.publish_own_photos(uuid, text, jsonb, uuid[], uuid[])', 'execute'),
  'only the Worker publishes a version with its photos');

-- Hostile first: another cook's recipe, another cook's photo.
set local role authenticated;
set local request.jwt.claims = '{"sub": "b5500000-0000-4000-8000-0000000000b5", "role": "authenticated", "session_id": "b5550000-0000-4000-8000-0000000000b5"}';
select throws_ok($$ select public.add_own_recipe_photos('pgtap-add-live', '{}', '{b5500000-0000-4000-8000-000000000001}') $$,
  'PT404', 'No recipe of yours has that id.', 'B cannot add to A''s recipe');
set local request.jwt.claims = '{"sub": "a5500000-0000-4000-8000-0000000000a5", "role": "authenticated", "session_id": "a5550000-0000-4000-8000-0000000000a5"}';
select throws_ok($$ select public.add_own_recipe_photos('pgtap-add-live', '{}', '{b5500000-0000-4000-8000-000000000001}') $$,
  'PT403', 'Attach only files you uploaded.', 'another cook''s photo is refused on a live recipe');
select throws_ok($$ select public.add_own_recipe_photos('draft-pgtap-add-draft', '{}', '{b5500000-0000-4000-8000-000000000001}') $$,
  'PT403', 'Attach only files you uploaded.', 'another cook''s photo is refused on a draft');

-- A adds: covers first, the photos held, then the rest; a second call keeps the first's.
select is(public.add_own_recipe_photos('pgtap-add-live', '{a5500000-0000-4000-8000-000000000002}', '{a5500000-0000-4000-8000-000000000003}'),
  '{a5500000-0000-4000-8000-000000000002,a5500000-0000-4000-8000-000000000001,a5500000-0000-4000-8000-000000000003}'::uuid[],
  'the cover first, the held photo, then the gallery photo');
select is(public.add_own_recipe_photos('pgtap-add-live', '{}', '{a5500000-0000-4000-8000-000000000004}'),
  '{a5500000-0000-4000-8000-000000000002,a5500000-0000-4000-8000-000000000001,a5500000-0000-4000-8000-000000000003,a5500000-0000-4000-8000-000000000004}'::uuid[],
  'a second add keeps every photo the first added');
select is(public.add_own_recipe_photos('draft-pgtap-add-draft', '{}', '{a5500000-0000-4000-8000-000000000002}'),
  '{a5500000-0000-4000-8000-000000000001,a5500000-0000-4000-8000-000000000002}'::uuid[], 'a draft takes photos too');
reset role;
select is((select attachment_ids from public.recipes where id = 'draft-pgtap-add-draft'),
  '{a5500000-0000-4000-8000-000000000001,a5500000-0000-4000-8000-000000000002}'::uuid[], 'the draft holds them');
select is((select count(*)::integer from public.recipe_versions where recipe_id = 'pgtap-add-live'), 1, 'adding writes no version');

select * from finish();
rollback;
