-- A recipe's photo list changes only from a live session (0057): a token whose session was signed out,
-- though still signed and unexpired, changes nothing. The Worker's own publish path, which carries no
-- session, still publishes.
begin;
create extension if not exists pgtap with schema extensions;

select plan(10);

insert into auth.users (id, instance_id, aud, role, email) values
  ('a5700000-0000-4000-8000-0000000000a5', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-photo-session@example.test');
insert into auth.sessions (id, user_id) values ('a5750000-0000-4000-8000-0000000000a5', 'a5700000-0000-4000-8000-0000000000a5');
insert into public.profiles (user_id, handle) values ('a5700000-0000-4000-8000-0000000000a5', 'pgtap_photo_session');
insert into public.attachments (id, user_id, status)
  select ('a5700000-0000-4000-8000-00000000000' || n)::uuid, 'a5700000-0000-4000-8000-0000000000a5', 'uploaded' from generate_series(1, 6) n;

create function pg_temp.body(title text, photo text default null) returns jsonb language sql immutable as $$
  select jsonb_build_object('title', title, 'base_servings', 2, 'main', 'salmon', 'level', 'easy', 'total_minutes', 70,
    'ingredients', '[]'::jsonb,
    'steps', case when photo is null then '[]'::jsonb else jsonb_build_array(
      jsonb_build_object('technique', 'sear', 'equipment_ids', '[]'::jsonb, 'attachment_ids', jsonb_build_array(photo))) end)
$$;
insert into public.recipes (id, title, author_id, attachment_ids)
  values ('draft-pgtap-session', 'session', 'a5700000-0000-4000-8000-0000000000a5', '{a5700000-0000-4000-8000-000000000001}');
insert into public.recipe_versions (recipe_id, version, body) values ('draft-pgtap-session', 1, pg_temp.body('session'));
select public.publish_own_recipe('a5700000-0000-4000-8000-0000000000a5', 'draft-pgtap-session', 'pgtap-session', pg_temp.body('session'));

-- Hostile first: the signed-out session, and a token that names no session.
set local role authenticated;
set local request.jwt.claims = '{"sub": "a5700000-0000-4000-8000-0000000000a5", "role": "authenticated", "session_id": "a5750000-0000-4000-8000-0000000000ff"}';
select throws_ok($$ select public.set_own_recipe_photos('pgtap-session', '{a5700000-0000-4000-8000-000000000002}') $$,
  '42501', 'Sign in to change a recipe''s photos.', 'a signed-out session cannot set the photos');
select throws_ok($$ select public.add_own_recipe_photos('pgtap-session', '{}', '{a5700000-0000-4000-8000-000000000002}') $$,
  '42501', 'Sign in to change a recipe''s photos.', 'a signed-out session cannot add a photo');
set local request.jwt.claims = '{"sub": "a5700000-0000-4000-8000-0000000000a5", "role": "authenticated"}';
select throws_ok($$ select public.add_own_recipe_photos('pgtap-session', '{}', '{a5700000-0000-4000-8000-000000000002}') $$,
  '42501', 'Sign in to change a recipe''s photos.', 'a token with no session cannot add a photo');
reset role;
select is((select attachment_ids from public.recipes where id = 'pgtap-session'), '{a5700000-0000-4000-8000-000000000001}'::uuid[],
  'the refused calls changed nothing');

-- The live session works.
set local role authenticated;
set local request.jwt.claims = '{"sub": "a5700000-0000-4000-8000-0000000000a5", "role": "authenticated", "session_id": "a5750000-0000-4000-8000-0000000000a5"}';
select is(public.add_own_recipe_photos('pgtap-session', '{}', '{a5700000-0000-4000-8000-000000000002}'),
  '{a5700000-0000-4000-8000-000000000001,a5700000-0000-4000-8000-000000000002}'::uuid[], 'a live session adds a photo');
select is(public.set_own_recipe_photos('pgtap-session', '{a5700000-0000-4000-8000-000000000002,a5700000-0000-4000-8000-000000000001}'),
  '{a5700000-0000-4000-8000-000000000002,a5700000-0000-4000-8000-000000000001}'::uuid[], 'a live session reorders them');
reset role;

-- The Worker's publish path, with no session, still publishes: a change with its list, and a step photo.
insert into public.recipe_versions (recipe_id, version, body) values ('pgtap-session', 2, pg_temp.body('session 2'));
select is(public.publish_own_change('a5700000-0000-4000-8000-0000000000a5', 'pgtap-session', pg_temp.body('session 2'),
    '{a5700000-0000-4000-8000-000000000001,a5700000-0000-4000-8000-000000000003}'),
  '{a5700000-0000-4000-8000-000000000001,a5700000-0000-4000-8000-000000000003}'::uuid[], 'publish_own_change still sets the list');
select is((select current_version from public.recipes where id = 'pgtap-session'), 2, 'and the change is live');
insert into public.recipe_versions (recipe_id, version, body)
  values ('pgtap-session', 3, pg_temp.body('session 3', 'a5700000-0000-4000-8000-000000000004'));
select is(public.publish_own_photos('a5700000-0000-4000-8000-0000000000a5', 'pgtap-session', pg_temp.body('session 3', 'a5700000-0000-4000-8000-000000000004'),
    '{a5700000-0000-4000-8000-000000000005}', '{a5700000-0000-4000-8000-000000000004}'),
  '{a5700000-0000-4000-8000-000000000005,a5700000-0000-4000-8000-000000000001,a5700000-0000-4000-8000-000000000003,a5700000-0000-4000-8000-000000000004}'::uuid[],
  'publish_own_photos still adds the cover and the step photo');
select is((select current_version from public.recipes where id = 'pgtap-session'), 3, 'and the step photo''s version is live');

select * from finish();
rollback;
