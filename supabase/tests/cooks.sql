-- Kitchens, cooks, observations, attachments and reports. A kitchen is its owner's alone; a cook is
-- private while it cooks and public once done, unless the owner hides it; a file is readable where
-- an entity that lists it is.
begin;
create extension if not exists pgtap with schema extensions;

select plan(31);

insert into auth.users (id, instance_id, aud, role, email) values
  ('a0000000-0000-4000-8000-00000000000a', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-a@example.test'),
  ('b0000000-0000-4000-8000-00000000000b', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-b@example.test'),
  ('d0000000-0000-4000-8000-00000000000d', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-d@example.test');
insert into auth.sessions (id, user_id) values
  ('a5000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-00000000000a'),
  ('b5000000-0000-4000-8000-00000000000b', 'b0000000-0000-4000-8000-00000000000b'),
  ('d5000000-0000-4000-8000-00000000000d', 'd0000000-0000-4000-8000-00000000000d');
insert into public.profiles (user_id, handle) values
  ('a0000000-0000-4000-8000-00000000000a', 'pgtap_a'),
  ('b0000000-0000-4000-8000-00000000000b', 'pgtap_b'),
  ('d0000000-0000-4000-8000-00000000000d', 'pgtap_d');

-- Fixtures (as the table owner): a published recipe with a draft second version, A's kitchen, A's
-- cooks in each state, and A's files.
insert into public.recipes (id, title) values ('pgtap-salmon', 'Pgtap salmon');
insert into public.recipe_versions (recipe_id, version, status, body) values
  ('pgtap-salmon', 1, 'published', '{"title": "Pgtap salmon", "base_servings": 2, "main": "salmon", "level": "easy",
    "total_minutes": 20, "ingredients": [], "steps": []}');
insert into public.recipe_versions (recipe_id, version, body) values
  ('pgtap-salmon', 2, '{"title": "Pgtap salmon 2", "base_servings": 2, "main": "salmon", "level": "easy",
    "total_minutes": 20, "ingredients": [], "steps": []}');
insert into public.kitchens (user_id, equipment_ids, pantry) values
  ('a0000000-0000-4000-8000-00000000000a', '{oven,cast-iron-pan}', '[{"ingredient_id": "egg", "grade": "supermarket"}]');
insert into public.attachments (id, user_id, status, content_type, bytes) values
  ('a1000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-00000000000a', 'uploaded', 'image/jpeg', 1000),
  ('a1000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-00000000000a', 'uploaded', 'image/jpeg', 1000),
  ('a1000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-00000000000a', 'uploaded', 'image/jpeg', 1000);
insert into public.cooks (id, user_id, recipe_id, version, servings, body, status, attachment_ids) values
  ('c1000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-00000000000a', 'pgtap-salmon', 1, 2, '{"steps": []}', 'cooking',
    '{a1000000-0000-4000-8000-000000000001}'),
  ('c1000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-00000000000a', 'pgtap-salmon', 1, 2, '{"steps": []}', 'done',
    '{a1000000-0000-4000-8000-000000000002}'),
  ('c1000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-00000000000a', 'pgtap-salmon', 1, 2, '{"steps": []}', 'done', '{}'),
  ('c1000000-0000-4000-8000-000000000004', 'a0000000-0000-4000-8000-00000000000a', 'pgtap-salmon', 1, 2, '{"steps": []}', 'abandoned', '{}');
update public.cooks set hidden = true where id = 'c1000000-0000-4000-8000-000000000003';
insert into public.observations (cook_id, id, step, answer) values
  ('c1000000-0000-4000-8000-000000000001', 'obs-1', 1, 'yes');

-- Hostile: B cannot read or change A's kitchen.
set local role authenticated;
set local request.jwt.claims to '{"sub":"b0000000-0000-4000-8000-00000000000b","role":"authenticated","session_id":"b5000000-0000-4000-8000-00000000000b"}';
select is_empty($$ select 1 from public.kitchens where user_id = 'a0000000-0000-4000-8000-00000000000a' $$, 'B cannot read A''s kitchen');
select lives_ok($$ update public.kitchens set equipment_ids = '{}' $$, 'B''s update of every kitchen runs');
select throws_ok(
  $$ insert into public.kitchens (user_id, equipment_ids) values ('a0000000-0000-4000-8000-00000000000a', '{}') $$,
  '42501', null, 'B cannot write a kitchen for A'
);

-- Hostile: B cannot read A's cook while it cooks, nor change A's cooks or observations.
select is_empty($$ select 1 from public.cooks where id = 'c1000000-0000-4000-8000-000000000001' $$, 'B cannot read A''s cook while it cooks');
select is_empty($$ select 1 from public.observations where cook_id = 'c1000000-0000-4000-8000-000000000001' $$, 'nor its observations');
select lives_ok($$ update public.cooks set notes = 'Stolen', rating = 1 $$, 'B''s update of every cook runs');
select throws_ok(
  $$ update public.observations set note = 'Stolen' $$,
  '42501', null, 'nobody updates an observation'
);
select throws_ok(
  $$ insert into public.observations (cook_id, id, step, note) values ('c1000000-0000-4000-8000-000000000002', 'obs-b', 1, 'Mine now') $$,
  '42501', null, 'B cannot add an observation to A''s cook'
);
select throws_ok(
  $$ insert into public.cooks (id, user_id, recipe_id, version, servings, body)
     values (gen_random_uuid(), 'a0000000-0000-4000-8000-00000000000a', 'pgtap-salmon', 1, 2, '{"steps": []}') $$,
  '42501', null, 'B cannot start a cook for A'
);
reset role;
select results_eq(
  $$ select (select equipment_ids from public.kitchens where user_id = 'a0000000-0000-4000-8000-00000000000a'),
            (select count(*)::int from public.cooks where notes = 'Stolen') $$,
  $$ values ('{oven,cast-iron-pan}'::text[], 0) $$,
  'and A''s kitchen and cooks are unchanged'
);

-- Hostile: anon cannot read a hidden cook.
set local role anon;
set local request.jwt.claims to '{"role":"anon"}';
select is_empty($$ select 1 from public.cooks where id = 'c1000000-0000-4000-8000-000000000003' $$, 'anon cannot read a hidden cook');
select throws_ok($$ select 1 from public.kitchens $$, '42501', null, 'anon reads no kitchen');
reset role;

-- Hostile: no location is stored anywhere.
select is_empty(
  $$ select table_name || '.' || column_name from information_schema.columns
     where table_schema = 'public' and column_name ~* '(^|_)(lat|lng|lon|latitude|longitude|near|location)(_|$)' $$,
  'no column in the public schema holds a location'
);

-- Hostile: a file is readable by B only when an entity that B can read lists it.
set local role authenticated;
set local request.jwt.claims to '{"sub":"b0000000-0000-4000-8000-00000000000b","role":"authenticated","session_id":"b5000000-0000-4000-8000-00000000000b"}';
select results_eq(
  $$ select id from public.attachments order by id $$,
  $$ values ('a1000000-0000-4000-8000-000000000002'::uuid) $$,
  'B reads only the file of A''s done cook'
);
select throws_ok(
  $$ update public.attachments set status = 'uploaded' $$,
  '42501', null, 'a cook cannot mark a file uploaded'
);
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';
select is((select count(*)::int from public.attachments), 3, 'A reads all of their files');
reset role;

-- Hostile: the 21st cook started in an hour is refused.
set local role authenticated;
set local request.jwt.claims to '{"sub":"d0000000-0000-4000-8000-00000000000d","role":"authenticated","session_id":"d5000000-0000-4000-8000-00000000000d"}';
select lives_ok(
  $$ insert into public.cooks (id, recipe_id, version, servings, body)
     select gen_random_uuid(), 'pgtap-salmon', 1, 2, '{"steps": []}' from generate_series(1, 20) $$,
  'D starts 20 cooks in an hour'
);
select throws_ok(
  $$ insert into public.cooks (id, recipe_id, version, servings, body) values (gen_random_uuid(), 'pgtap-salmon', 1, 2, '{"steps": []}') $$,
  'PT429', 'You''ve started 20 cooks in the last hour. Try again in 60 minutes.',
  'the 21st start is refused'
);
reset role;

-- A starts a cook of a published version only, under their own handle.
set local role authenticated;
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';
select throws_ok(
  $$ insert into public.cooks (id, recipe_id, version, servings, body) values (gen_random_uuid(), 'pgtap-salmon', 2, 2, '{"steps": []}') $$,
  '42501', null, 'a draft version cannot start a cook'
);
select throws_ok(
  $$ insert into public.cooks (id, recipe_id, version, servings, body, handle) values (gen_random_uuid(), 'pgtap-salmon', 1, 2, '{"steps": []}', 'someone') $$,
  '42501', null, 'a cook does not choose its handle'
);
select lives_ok(
  $$ insert into public.cooks (id, recipe_id, version, servings, body) values ('c1000000-0000-4000-8000-000000000009', 'pgtap-salmon', 1, 2, '{"steps": []}') $$,
  'A starts a cook'
);
select is((select handle from public.cooks where id = 'c1000000-0000-4000-8000-000000000009'), 'pgtap_a', 'under A''s handle');
select lives_ok(
  $$ update public.kitchens set avoided_technique_ids = '{deep-fry}' $$,
  'A edits their kitchen'
);

-- Observations: once per id, and only while the cook is cooking or done.
select throws_ok(
  $$ insert into public.observations (cook_id, id, step, answer) values ('c1000000-0000-4000-8000-000000000001', 'obs-1', 1, 'no') $$,
  '23505', null, 'a second observation with the same id is refused by the key'
);
select lives_ok(
  $$ insert into public.observations (cook_id, id, step, actual) values ('c1000000-0000-4000-8000-000000000002', 'obs-2', 2, '{"core_c": 52}') $$,
  'A records an observation on a done cook'
);
select throws_ok(
  $$ insert into public.observations (cook_id, id, step, answer) values ('c1000000-0000-4000-8000-000000000004', 'obs-3', 1, 'yes') $$,
  '42501', null, 'an abandoned cook takes no observation'
);
reset role;

-- A done cook is public; reports name done, public cooks only.
set local role anon;
set local request.jwt.claims to '{"role":"anon"}';
select results_eq(
  $$ select handle, status from public.cooks where id = 'c1000000-0000-4000-8000-000000000002' $$,
  $$ values ('pgtap_a', 'done') $$,
  'anon reads a done cook'
);
select is(
  (select count(*)::int from public.observations where cook_id = 'c1000000-0000-4000-8000-000000000002'), 1,
  'and its observations'
);
reset role;
set local role service_role;
select throws_ok(
  $$ insert into public.reports (cook_id, reason) values ('c1000000-0000-4000-8000-000000000001', 'spam') $$,
  'PT404', 'There is no public cook c1000000-0000-4000-8000-000000000001 to report.',
  'a cook in progress cannot be reported'
);
select throws_ok(
  $$ insert into public.reports (cook_id, reason) values ('c1000000-0000-4000-8000-000000000003', 'spam') $$,
  'PT404', 'There is no public cook c1000000-0000-4000-8000-000000000003 to report.',
  'a hidden cook cannot be reported'
);
select lives_ok(
  $$ insert into public.reports (cook_id, reason) values ('c1000000-0000-4000-8000-000000000002', 'spam') $$,
  'a done, public cook is reported'
);
reset role;

select * from finish();
rollback;
