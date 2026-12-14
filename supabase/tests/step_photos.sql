-- A step carries its photos (0037): the version's author names only files they uploaded and the
-- Worker confirmed, or files the recipe already holds.
begin;
create extension if not exists pgtap with schema extensions;

select plan(15);

insert into auth.users (id, instance_id, aud, role, email) values
  ('a0000000-0000-4000-8000-00000000000a', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-steps-a@example.test'),
  ('b0000000-0000-4000-8000-00000000000b', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-steps-b@example.test');
insert into auth.sessions (id, user_id) values
  ('a5000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-00000000000a'),
  ('b5000000-0000-4000-8000-00000000000b', 'b0000000-0000-4000-8000-00000000000b');
insert into public.profiles (user_id, handle) values ('a0000000-0000-4000-8000-00000000000a', 'pgtap_steps_a'), ('b0000000-0000-4000-8000-00000000000b', 'pgtap_steps_b');
-- a1: A's confirmed photo. b1: B's confirmed photo. b2: B's photo, upload not confirmed. 11: a library photo.
insert into public.attachments (id, user_id, status) values
  ('a1000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-00000000000a', 'uploaded'),
  ('b1000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-00000000000b', 'uploaded'),
  ('b1000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-00000000000b', 'pending'),
  ('11000000-0000-4000-8000-000000000001', null, 'uploaded');
insert into public.recipes (id, title, author_id, attachment_ids) values
  ('pgtap-steps', 'Pgtap steps', 'b0000000-0000-4000-8000-00000000000b', array['11000000-0000-4000-8000-000000000001']::uuid[]);
insert into public.recipe_versions (recipe_id, version, body) values
  ('pgtap-steps', 1, '{"title": "Pgtap steps", "base_servings": 2, "main": "egg", "level": "easy", "total_minutes": 5, "ingredients": [],
    "steps": [{"technique": "sear", "equipment_ids": []}, {"technique": "sear", "equipment_ids": []}]}');

set local role authenticated;
set local request.jwt.claims to '{"sub":"b0000000-0000-4000-8000-00000000000b","role":"authenticated","session_id":"b5000000-0000-4000-8000-00000000000b"}';

select throws_ok($$ insert into public.recipe_versions (recipe_id, version, body) values ('pgtap-steps', 2,
  '{"title": "Pgtap steps", "base_servings": 2, "main": "egg", "level": "easy", "total_minutes": 5, "ingredients": [],
    "steps": [{"technique": "sear", "equipment_ids": []}, {"technique": "sear", "equipment_ids": [], "attachment_ids": ["a1000000-0000-4000-8000-000000000001"]}]}') $$,
  'PT403', 'Step 2 names a photo that is not yours, or not yet confirmed.',
  'a step cannot name another cook''s confirmed photo');
select throws_ok($$ insert into public.recipe_versions (recipe_id, version, body) values ('pgtap-steps', 2,
  '{"title": "Pgtap steps", "base_servings": 2, "main": "egg", "level": "easy", "total_minutes": 5, "ingredients": [],
    "steps": [{"technique": "sear", "equipment_ids": [], "attachment_ids": ["b1000000-0000-4000-8000-000000000002"]}, {"technique": "sear", "equipment_ids": []}]}') $$,
  'PT403', 'Step 1 names a photo that is not yours, or not yet confirmed.',
  'a step cannot name the author''s own photo before its upload is confirmed');
select throws_ok($$ insert into public.recipe_versions (recipe_id, version, body) values ('pgtap-steps', 2,
  '{"title": "Pgtap steps", "base_servings": 2, "main": "egg", "level": "easy", "total_minutes": 5, "ingredients": [],
    "steps": [{"technique": "sear", "equipment_ids": []}, {"technique": "sear", "equipment_ids": [], "attachment_ids": ["not-a-uuid"]}]}') $$,
  'PT403', 'Step 2 names a photo that is not yours, or not yet confirmed.',
  'a step cannot name an id that is no file');
select throws_ok($$ update public.recipe_versions set body = jsonb_set(body, '{steps,1,attachment_ids}', '["a1000000-0000-4000-8000-000000000001"]')
  where recipe_id = 'pgtap-steps' and version = 1 $$,
  'PT403', 'Step 2 names a photo that is not yours, or not yet confirmed.',
  'a change to a draft cannot add another cook''s photo either');

select lives_ok($$ insert into public.recipe_versions (recipe_id, version, body) values ('pgtap-steps', 2,
  '{"title": "Pgtap steps", "base_servings": 2, "main": "egg", "level": "easy", "total_minutes": 5, "ingredients": [],
    "steps": [{"technique": "sear", "equipment_ids": []}, {"technique": "sear", "equipment_ids": [], "attachment_ids": ["b1000000-0000-4000-8000-000000000001"]}]}') $$,
  'a step names the author''s own confirmed photo');
select lives_ok($$ insert into public.recipe_versions (recipe_id, version, body) values ('pgtap-steps', 3,
  '{"title": "Pgtap steps", "base_servings": 2, "main": "egg", "level": "easy", "total_minutes": 5, "ingredients": [],
    "steps": [{"technique": "sear", "equipment_ids": [], "attachment_ids": ["11000000-0000-4000-8000-000000000001"]}, {"technique": "sear", "equipment_ids": []}]}') $$,
  'a step names a photo the recipe already holds, a library photo');

reset role;
select is((select body -> 'steps' -> 1 -> 'attachment_ids' from public.recipe_versions where recipe_id = 'pgtap-steps' and version = 2),
  '["b1000000-0000-4000-8000-000000000001"]'::jsonb, 'the photo is kept on its step');
select ok(not has_function_privilege('authenticated', 'private.check_step_photos()', 'execute'), 'a cook cannot run the check');

-- Publishing a version adds its step photos to the recipe's photos (below, as the table owner, signed in as nobody).
set local request.jwt.claims to '{}';
create function pg_temp.sha(recipe text, ver integer) returns text language sql as $$
  select private.content_sha256(private.version_content(r, rv))
  from public.recipes r join public.recipe_versions rv on rv.recipe_id = r.id
  where r.id = recipe and rv.version = ver
$$;

-- c1: the recipe's cover. e1: a photo it holds already. p1, p2, p3: B's confirmed photos, held by no recipe.
insert into public.attachments (id, user_id, status) values
  ('c1000000-0000-4000-8000-000000000001', null, 'uploaded'),
  ('e1000000-0000-4000-8000-000000000001', null, 'uploaded'),
  ('f1000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-00000000000b', 'uploaded'),
  ('f1000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-00000000000b', 'uploaded'),
  ('f1000000-0000-4000-8000-000000000003', 'b0000000-0000-4000-8000-00000000000b', 'uploaded');
insert into public.recipes (id, title, author_id, attachment_ids) values
  ('pgtap-pub', 'Pgtap pub', 'b0000000-0000-4000-8000-00000000000b', array['c1000000-0000-4000-8000-000000000001', 'e1000000-0000-4000-8000-000000000001']::uuid[]),
  ('pgtap-rej', 'Pgtap rej', 'b0000000-0000-4000-8000-00000000000b', array['c1000000-0000-4000-8000-000000000001']::uuid[]);
insert into public.recipe_versions (recipe_id, version, status, body) values
  ('pgtap-pub', 1, 'published', '{"title": "Pgtap pub", "base_servings": 2, "main": "egg", "level": "easy", "total_minutes": 5, "ingredients": [],
    "steps": [{"technique": "sear", "equipment_ids": []}]}'),
  ('pgtap-pub', 2, 'draft', '{"title": "Pgtap pub", "base_servings": 2, "main": "egg", "level": "easy", "total_minutes": 5, "ingredients": [],
    "steps": [{"technique": "sear", "equipment_ids": [], "attachment_ids": ["f1000000-0000-4000-8000-000000000002", "e1000000-0000-4000-8000-000000000001"]},
      {"technique": "sear", "equipment_ids": [], "attachment_ids": ["f1000000-0000-4000-8000-000000000001", "f1000000-0000-4000-8000-000000000002"]}]}'),
  ('pgtap-rej', 1, 'published', '{"title": "Pgtap rej", "base_servings": 2, "main": "egg", "level": "easy", "total_minutes": 5, "ingredients": [],
    "steps": [{"technique": "sear", "equipment_ids": []}]}'),
  ('pgtap-rej', 2, 'draft', '{"title": "Pgtap rej", "base_servings": 2, "main": "egg", "level": "easy", "total_minutes": 5, "ingredients": [],
    "steps": [{"technique": "sear", "equipment_ids": [], "attachment_ids": ["f1000000-0000-4000-8000-000000000003"]}]}');
select pg_temp.sha('pgtap-pub', 2) as sha_pub \gset

set local role anon;
select is((select count(*) from public.attachments where id in ('f1000000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000002')), 0::bigint,
  'a draft''s step photos stay the author''s: a stranger reads neither');
reset role;

set local role service_role;
select private.publish_version('pgtap-pub', 2, :'sha_pub', 'pgtap-pub');
update public.recipe_versions set status = 'rejected' where recipe_id = 'pgtap-rej' and version = 2 and status = 'draft';
reset role;

select is((select attachment_ids from public.recipes where id = 'pgtap-pub'),
  array['c1000000-0000-4000-8000-000000000001', 'e1000000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000002', 'f1000000-0000-4000-8000-000000000001']::uuid[],
  'publishing adds the step photos the recipe lacks after its own, each once, the cover still first');
select is((select current_version from public.recipes where id = 'pgtap-pub'), 2, 'the recipe moved to the published version');
set local role anon;
select is((select count(*) from public.attachments where id in ('f1000000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000002')), 2::bigint,
  'after publishing, anyone reads the step photos');
reset role;
select is((select attachment_ids from public.recipes where id = 'pgtap-rej'), array['c1000000-0000-4000-8000-000000000001']::uuid[],
  'rejecting a draft adds nothing to the recipe''s photos');

-- A recipe holds 50 photos at most: a draft whose step photos would pass that is refused when it is written.
-- d1..d50: the full recipe's photos. g1: B's confirmed photo that it lacks.
insert into public.attachments (id, user_id, status)
  select ('d0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, null, 'uploaded' from generate_series(1, 50) n;
insert into public.attachments (id, user_id, status) values ('a2000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-00000000000b', 'uploaded');
insert into public.recipes (id, title, author_id, attachment_ids)
  select 'pgtap-full', 'Pgtap full', 'b0000000-0000-4000-8000-00000000000b', array_agg(('d0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid) from generate_series(1, 50) n;

set local role authenticated;
set local request.jwt.claims to '{"sub":"b0000000-0000-4000-8000-00000000000b","role":"authenticated","session_id":"b5000000-0000-4000-8000-00000000000b"}';
select throws_ok($$ insert into public.recipe_versions (recipe_id, version, body) values ('pgtap-full', 1,
  '{"title": "Pgtap full", "base_servings": 2, "main": "egg", "level": "easy", "total_minutes": 5, "ingredients": [],
    "steps": [{"technique": "sear", "equipment_ids": [], "attachment_ids": ["a2000000-0000-4000-8000-000000000001"]}]}') $$,
  'PT422', 'This recipe holds 50 photos; a version cannot add more.',
  'a draft whose step photos would pass 50 is refused, not trimmed later');
select lives_ok($$ insert into public.recipe_versions (recipe_id, version, body) values ('pgtap-full', 2,
  '{"title": "Pgtap full", "base_servings": 2, "main": "egg", "level": "easy", "total_minutes": 5, "ingredients": [],
    "steps": [{"technique": "sear", "equipment_ids": [], "attachment_ids": ["d0000000-0000-4000-8000-000000000007"]}]}') $$,
  'a full recipe''s step may still name a photo the recipe holds');
reset role;

select * from finish();
rollback;
