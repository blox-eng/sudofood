-- The author of a live recipe they wrote sets its photos (0049): only their own live, cook-written
-- recipe, only photos it holds or their own confirmed uploads, 50 at most, and no new version.
begin;
create extension if not exists pgtap with schema extensions;

select plan(34);

insert into auth.users (id, instance_id, aud, role, email) values
  ('a4900000-0000-4000-8000-0000000000a4', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-photos-a@example.test'),
  ('b4900000-0000-4000-8000-0000000000b4', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-photos-b@example.test');
insert into auth.sessions (id, user_id) values
  ('a5490000-0000-4000-8000-0000000000a4', 'a4900000-0000-4000-8000-0000000000a4'),
  ('b5490000-0000-4000-8000-0000000000b4', 'b4900000-0000-4000-8000-0000000000b4');
insert into public.profiles (user_id, handle) values
  ('a4900000-0000-4000-8000-0000000000a4', 'pgtap_photos_a'),
  ('b4900000-0000-4000-8000-0000000000b4', 'pgtap_photos_b');

insert into public.attachments (id, user_id, status) values
  ('a4900000-0000-4000-8000-000000000001', 'a4900000-0000-4000-8000-0000000000a4', 'uploaded'),
  ('a4900000-0000-4000-8000-000000000002', 'a4900000-0000-4000-8000-0000000000a4', 'uploaded'),
  ('a4900000-0000-4000-8000-000000000003', 'a4900000-0000-4000-8000-0000000000a4', 'pending'),
  ('a4900000-0000-4000-8000-000000000004', 'a4900000-0000-4000-8000-0000000000a4', 'uploaded'),
  ('a4900000-0000-4000-8000-000000000005', 'a4900000-0000-4000-8000-0000000000a4', 'uploaded'),
  ('a4900000-0000-4000-8000-000000000006', 'a4900000-0000-4000-8000-0000000000a4', 'uploaded'),
  ('a4900000-0000-4000-8000-000000000007', 'a4900000-0000-4000-8000-0000000000a4', 'uploaded'),
  ('b4900000-0000-4000-8000-000000000001', 'b4900000-0000-4000-8000-0000000000b4', 'uploaded');

-- Four recipes of A's, each published as its cook publishes: a live one, a library one (the owner's
-- words), a taken-down one, and a draft.
create function pg_temp.body(title text) returns jsonb language sql immutable as $$
  select jsonb_build_object('title', title, 'base_servings', 2, 'main', 'salmon', 'level', 'easy',
    'total_minutes', 70, 'ingredients', '[]'::jsonb, 'steps', '[]'::jsonb)
$$;
insert into public.recipes (id, title, author_id, attachment_ids)
  select r, r, 'a4900000-0000-4000-8000-0000000000a4', '{a4900000-0000-4000-8000-000000000001}'
  from unnest(array['draft-pgtap-photos-live', 'draft-pgtap-photos-library', 'draft-pgtap-photos-down', 'draft-pgtap-photos-draft']) r;
insert into public.recipe_versions (recipe_id, version, body)
  select r.id, 1, pg_temp.body(r.title) from public.recipes r where r.id like 'draft-pgtap-photos-%';
select public.publish_own_recipe('a4900000-0000-4000-8000-0000000000a4', v.recipe_id, replace(v.recipe_id, 'draft-', ''), v.body)
  from public.recipe_versions v
  where v.recipe_id in ('draft-pgtap-photos-live', 'draft-pgtap-photos-library', 'draft-pgtap-photos-down');
update public.recipes set written_by_cook = false where id = 'pgtap-photos-library';
select is(public.admin_take_down('pgtap-photos-down'), 'ok', 'the owner takes one down');

select ok(not has_function_privilege('anon', 'public.set_own_recipe_photos(text, uuid[])', 'execute'),
  'anon cannot set a recipe''s photos');

-- Hostile first: another cook, a library recipe, a taken-down one, a draft, others' and unconfirmed files, 51.
set local role authenticated;
set local request.jwt.claims = '{"sub": "b4900000-0000-4000-8000-0000000000b4", "role": "authenticated", "session_id": "b5490000-0000-4000-8000-0000000000b4"}';
select throws_ok($$ select public.set_own_recipe_photos('pgtap-photos-live', '{b4900000-0000-4000-8000-000000000001}') $$,
  'PT404', 'No recipe of yours has that id.', 'B cannot set the photos of A''s recipe');

set local request.jwt.claims = '{"sub": "a4900000-0000-4000-8000-0000000000a4", "role": "authenticated", "session_id": "a5490000-0000-4000-8000-0000000000a4"}';
select throws_ok($$ select public.set_own_recipe_photos('pgtap-photos-library', '{}') $$,
  'PT409', 'A library recipe''s photos are the owner''s to change.', 'a library recipe''s photos are the owner''s');
select throws_ok($$ select public.set_own_recipe_photos('pgtap-photos-down', '{}') $$,
  'PT404', 'No recipe of yours has that id.', 'a taken-down recipe is not live');
select throws_ok($$ select public.set_own_recipe_photos('draft-pgtap-photos-draft', '{}') $$,
  'PT404', 'No recipe of yours has that id.', 'a draft''s photos change as a draft''s do');
select throws_ok($$ select public.set_own_recipe_photos('pgtap-photos-live', '{a4900000-0000-4000-8000-000000000001,b4900000-0000-4000-8000-000000000001}') $$,
  'PT403', 'Attach only files you uploaded.', 'another cook''s photo is refused');
select throws_ok($$ select public.set_own_recipe_photos('pgtap-photos-live', '{a4900000-0000-4000-8000-000000000003}') $$,
  'PT409', 'A file is attached once its upload is confirmed.', 'an unconfirmed photo is refused');
select throws_ok($$ select public.set_own_recipe_photos('pgtap-photos-live', array(select gen_random_uuid() from generate_series(1, 51))) $$,
  'PT422', 'This recipe holds 50 photos.', '51 photos are refused before any is looked at');
select throws_ok($$ select public.set_own_recipe_photos('pgtap-photos-live', '{a4900000-0000-4000-8000-000000000001,a4900000-0000-4000-8000-000000000001}') $$,
  'PT422', 'attachment_ids names a photo twice.', 'a photo is listed once');
reset role;
select is((select attachment_ids from public.recipes where id = 'pgtap-photos-live'), '{a4900000-0000-4000-8000-000000000001}'::uuid[],
  'a refused change writes nothing');

-- A sets, reorders and removes.
set local role authenticated;
set local request.jwt.claims = '{"sub": "a4900000-0000-4000-8000-0000000000a4", "role": "authenticated", "session_id": "a5490000-0000-4000-8000-0000000000a4"}';
select is(public.set_own_recipe_photos('pgtap-photos-live', '{a4900000-0000-4000-8000-000000000002,a4900000-0000-4000-8000-000000000001}'),
  '{a4900000-0000-4000-8000-000000000002,a4900000-0000-4000-8000-000000000001}'::uuid[], 'A adds a photo of their own, as the cover');
reset role;
select is((select attachment_ids from public.recipes where id = 'pgtap-photos-live'),
  '{a4900000-0000-4000-8000-000000000002,a4900000-0000-4000-8000-000000000001}'::uuid[], 'the recipe holds the list A sent');
select is((select count(*)::integer from public.recipe_versions where recipe_id = 'pgtap-photos-live'), 1, 'no version is written');
select is((select status from public.recipes where id = 'pgtap-photos-live'), 'published', 'the recipe stays live');

set local role authenticated;
set local request.jwt.claims = '{"sub": "a4900000-0000-4000-8000-0000000000a4", "role": "authenticated", "session_id": "a5490000-0000-4000-8000-0000000000a4"}';
select is(public.set_own_recipe_photos('pgtap-photos-live', '{}'), '{}'::uuid[], 'A removes every photo');
reset role;
select is((select attachment_ids from public.recipes where id = 'pgtap-photos-live'), '{}'::uuid[], 'the recipe holds none');

-- A live recipe whose step 1 holds photo 5 and step 2 photo 4: dropping them from the list keeps them
-- after the photos sent, in step order, so a visitor still reads what the steps show.
insert into public.recipes (id, title, author_id) values ('draft-pgtap-photos-steps', 'steps', 'a4900000-0000-4000-8000-0000000000a4');
insert into public.recipe_versions (recipe_id, version, body) values ('draft-pgtap-photos-steps', 1,
  pg_temp.body('steps') || jsonb_build_object('steps', jsonb_build_array(
    jsonb_build_object('technique', 'sear', 'equipment_ids', '[]'::jsonb, 'attachment_ids', jsonb_build_array('A4900000-0000-4000-8000-000000000005')),
    jsonb_build_object('technique', 'sear', 'equipment_ids', '[]'::jsonb, 'attachment_ids', jsonb_build_array('a4900000-0000-4000-8000-000000000004')))));
select public.publish_own_recipe('a4900000-0000-4000-8000-0000000000a4', v.recipe_id, 'pgtap-photos-steps', v.body)
  from public.recipe_versions v where v.recipe_id = 'draft-pgtap-photos-steps';

set local role authenticated;
set local request.jwt.claims = '{"sub": "a4900000-0000-4000-8000-0000000000a4", "role": "authenticated", "session_id": "a5490000-0000-4000-8000-0000000000a4"}';
select is(public.set_own_recipe_photos('pgtap-photos-steps', '{a4900000-0000-4000-8000-000000000001}'),
  '{a4900000-0000-4000-8000-000000000001,a4900000-0000-4000-8000-000000000005,a4900000-0000-4000-8000-000000000004}'::uuid[],
  'a photo a step holds stays in the list, after the ones sent, in step order');
select is(public.set_own_recipe_photos('pgtap-photos-steps', '{a4900000-0000-4000-8000-000000000004,a4900000-0000-4000-8000-000000000001}'),
  '{a4900000-0000-4000-8000-000000000004,a4900000-0000-4000-8000-000000000001,a4900000-0000-4000-8000-000000000005}'::uuid[],
  'a step photo sent keeps the place it was sent at');
reset role;
set local role anon;
set local request.jwt.claims = '{"role": "anon"}';
select is((select count(*)::integer from public.attachments where id in ('a4900000-0000-4000-8000-000000000004', 'a4900000-0000-4000-8000-000000000005')), 2,
  'anyone still reads the photos the steps of a live recipe show');
reset role;
select is((select photos from public.recipes_current where id = 'pgtap-photos-steps'), 3, 'photos counts each photo once');

-- A change to a live recipe with its photo list (update_recipe): publish and the list are one call, and
-- the step photos kept are the new version's. Step 1 holds photo 6; the change puts photo 7 there and
-- sends a list of photo 1 only.
select ok(not has_function_privilege('anon', 'public.publish_own_change(uuid, text, jsonb, uuid[])', 'execute')
  and not has_function_privilege('authenticated', 'public.publish_own_change(uuid, text, jsonb, uuid[])', 'execute'),
  'only the Worker publishes a change with its photos');
create function pg_temp.with_step_photo(id text) returns jsonb language sql as $$
  select pg_temp.body('swap') || jsonb_build_object('steps', jsonb_build_array(
    jsonb_build_object('technique', 'sear', 'equipment_ids', '[]'::jsonb, 'attachment_ids', jsonb_build_array(id))))
$$;
insert into public.recipes (id, title, author_id, attachment_ids)
  values ('draft-pgtap-photos-swap', 'swap', 'a4900000-0000-4000-8000-0000000000a4', '{a4900000-0000-4000-8000-000000000001}');
insert into public.recipe_versions (recipe_id, version, body)
  values ('draft-pgtap-photos-swap', 1, pg_temp.with_step_photo('a4900000-0000-4000-8000-000000000006'));
select public.publish_own_recipe('a4900000-0000-4000-8000-0000000000a4', v.recipe_id, 'pgtap-photos-swap', v.body)
  from public.recipe_versions v where v.recipe_id = 'draft-pgtap-photos-swap';
insert into public.recipe_versions (recipe_id, version, body)
  values ('pgtap-photos-swap', 2, pg_temp.with_step_photo('a4900000-0000-4000-8000-000000000007'));

select throws_ok($$ select public.publish_own_change('b4900000-0000-4000-8000-0000000000b4', 'pgtap-photos-swap',
    (select body from public.recipe_versions where recipe_id = 'pgtap-photos-swap' and version = 2), '{}') $$,
  'PT404', 'No draft of yours has that id.', 'B cannot publish A''s change');
select throws_ok($$ select public.publish_own_change('a4900000-0000-4000-8000-0000000000a4', 'pgtap-photos-swap', pg_temp.body('other'), '{}') $$,
  'PT409', 'The draft changed while publishing. Try again.', 'a refused publish sets no photos');
select is((select attachment_ids from public.recipes where id = 'pgtap-photos-swap'),
  '{a4900000-0000-4000-8000-000000000001,a4900000-0000-4000-8000-000000000006}'::uuid[], 'the list is as it was');

select is(public.publish_own_change('a4900000-0000-4000-8000-0000000000a4', 'pgtap-photos-swap',
    (select body from public.recipe_versions where recipe_id = 'pgtap-photos-swap' and version = 2), '{a4900000-0000-4000-8000-000000000001}'),
  '{a4900000-0000-4000-8000-000000000001,a4900000-0000-4000-8000-000000000007}'::uuid[],
  'the list keeps the new version''s step photo, not the one it replaced');
select is((select (current_version, attachment_ids)::text from public.recipes where id = 'pgtap-photos-swap'),
  '(2,"{a4900000-0000-4000-8000-000000000001,a4900000-0000-4000-8000-000000000007}")', 'the change is live with that list');
select is((select count(*)::integer from public.recipe_versions where recipe_id = 'pgtap-photos-swap' and status = 'draft'), 0, 'no draft is left');
set local role anon;
set local request.jwt.claims = '{"role": "anon"}';
select is((select array_agg(id order by id)::text from public.attachments
    where id in ('a4900000-0000-4000-8000-000000000006', 'a4900000-0000-4000-8000-000000000007')),
  '{a4900000-0000-4000-8000-000000000007}', 'anyone reads the new step photo, and no one the replaced one');
reset role;
select is((select photos from public.recipes_current where id = 'pgtap-photos-swap'), 2, 'photos counts the two');

-- 49 held, and 50 sent with the step's photo among them: the new step photo makes 51, so nothing goes live.
update public.recipes set attachment_ids = attachment_ids || array(select gen_random_uuid() from generate_series(1, 47))
  where id = 'pgtap-photos-swap';
insert into public.recipe_versions (recipe_id, version, body)
  values ('pgtap-photos-swap', 3, pg_temp.with_step_photo('a4900000-0000-4000-8000-000000000002'));
create temp table held as select attachment_ids from public.recipes where id = 'pgtap-photos-swap';
select throws_ok($$ select public.publish_own_change('a4900000-0000-4000-8000-0000000000a4', 'pgtap-photos-swap',
    (select body from public.recipe_versions where recipe_id = 'pgtap-photos-swap' and version = 3),
    (select attachment_ids || 'a4900000-0000-4000-8000-000000000004'::uuid from held)) $$,
  'PT422', 'This recipe holds 50 photos.', 'a list past 50 with the new step photos is refused');
select is((select attachment_ids from public.recipes where id = 'pgtap-photos-swap'), (select attachment_ids from held), 'the list is as it was');
select is((select current_version from public.recipes where id = 'pgtap-photos-swap'), 2, 'the change is not live');
select is((select status from public.recipe_versions where recipe_id = 'pgtap-photos-swap' and version = 3), 'draft', 'its version stays a draft');

select * from finish();
rollback;
