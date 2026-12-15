-- A cook publishes their own recipe (0043): only their own draft, at a free address, and only when
-- everything it names is published. The owner can take a recipe down: it leaves every list and page
-- but its author's, and comes back on restore.
begin;
create extension if not exists pgtap with schema extensions;

select plan(35);

insert into auth.users (id, instance_id, aud, role, email) values
  ('a3000000-0000-4000-8000-0000000000a3', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-self-a@example.test'),
  ('b3000000-0000-4000-8000-0000000000b3', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-self-b@example.test');
insert into auth.sessions (id, user_id) values
  ('a5300000-0000-4000-8000-0000000000a3', 'a3000000-0000-4000-8000-0000000000a3'),
  ('b5300000-0000-4000-8000-0000000000b3', 'b3000000-0000-4000-8000-0000000000b3');
insert into public.profiles (user_id, handle) values
  ('a3000000-0000-4000-8000-0000000000a3', 'pgtap_self_a'),
  ('b3000000-0000-4000-8000-0000000000b3', 'pgtap_self_b');

create function pg_temp.body(title text, minutes integer) returns jsonb language sql immutable as $$
  select jsonb_build_object('title', title, 'base_servings', 2, 'main', 'salmon', 'level', 'easy',
    'total_minutes', minutes, 'ingredients', '[]'::jsonb, 'steps', '[]'::jsonb)
$$;
insert into public.recipes (id, title, author_id) values
  ('draft-pgtap-self-a', 'Self A', 'a3000000-0000-4000-8000-0000000000a3'),
  ('draft-pgtap-self-queued', 'Self queued', 'a3000000-0000-4000-8000-0000000000a3');
insert into public.recipe_versions (recipe_id, version, body) values
  ('draft-pgtap-self-a', 1, pg_temp.body('Self A', 70));
insert into public.recipe_versions (recipe_id, version, body)
  select 'draft-pgtap-self-queued', 1, jsonb_set(pg_temp.body('Self queued', 70), '{steps}',
    jsonb_build_array(jsonb_build_object('technique', 'pgtap-unpublished-tech', 'equipment_ids', '[]'::jsonb, 'ingredient_ids', '[]'::jsonb, 'done_when', 'done')));

grant execute on function pg_temp.body(text, integer) to authenticated;

-- The Worker's call: the newest draft's body, as the Worker read and checked it.
create function pg_temp.publish(recipe text, slug text) returns text language sql security definer as $$
  select public.publish_own_recipe(coalesce((current_setting('request.jwt.claims', true)::jsonb ->> 'sub')::uuid, '00000000-0000-0000-0000-000000000000'),
    recipe, slug, (select v.body from public.recipe_versions v where v.recipe_id = recipe and v.status = 'draft' order by v.version desc limit 1))
$$;
grant execute on function pg_temp.publish(text, text) to authenticated;

-- Hostile first: another cook, anon, bad and taken addresses, a queued technique.
set local role authenticated;
set local request.jwt.claims = '{"sub": "b3000000-0000-4000-8000-0000000000b3", "role": "authenticated", "session_id": "b5300000-0000-4000-8000-0000000000b3"}';
select throws_ok($$ select pg_temp.publish('draft-pgtap-self-a', 'self-a') $$,
  'PT404', 'No draft of yours has that id.', 'B cannot publish A''s draft');
reset role;
select ok(not has_function_privilege('anon', 'public.publish_own_recipe(uuid, text, text, jsonb)', 'execute')
  and not has_function_privilege('authenticated', 'public.publish_own_recipe(uuid, text, text, jsonb)', 'execute'),
  'only the Worker publishes: a cook cannot skip its checks');
select throws_ok($$ select public.publish_own_recipe('a3000000-0000-4000-8000-0000000000a3', 'draft-pgtap-self-a', 'self-a', '{}') $$,
  'PT409', 'The draft changed while publishing. Try again.', 'a body other than the one the Worker checked is refused');

set local role authenticated;
set local request.jwt.claims = '{"sub": "a3000000-0000-4000-8000-0000000000a3", "role": "authenticated", "session_id": "a5300000-0000-4000-8000-0000000000a3"}';
select throws_ok($$ select pg_temp.publish('draft-pgtap-self-a', 'draft-x') $$,
  'PT422', 'A slug is 2 to 63 lowercase letters, digits and hyphens, and does not start with draft-.', 'an address cannot start with draft-');
select throws_ok($$ select pg_temp.publish('draft-pgtap-self-a', 'Bad Slug') $$,
  'PT422', 'A slug is 2 to 63 lowercase letters, digits and hyphens, and does not start with draft-.', 'an address is lowercase, digits and hyphens');
select throws_ok($$ select pg_temp.publish('draft-pgtap-self-a', 'porchetta') $$,
  'PT409', 'That address is taken. Pick another.', 'a taken address is refused');
select throws_ok($$ select pg_temp.publish('draft-pgtap-self-queued', 'self-queued') $$,
  'PT422', 'The recipe names techniques or equipment that are not published: pgtap-unpublished-tech. Publish them first.',
  'a recipe naming a technique still in the owner''s queue waits');

-- A publishes.
select is(pg_temp.publish('draft-pgtap-self-a', 'pgtap-self-a'), 'pgtap-self-a', 'A publishes their draft at their address');
reset role;
select is((select status from public.recipes where id = 'pgtap-self-a'), 'published', 'the recipe is published');
select is((select status from public.recipe_versions where recipe_id = 'pgtap-self-a' and version = 1), 'published', 'its version 1 is published');
select ok((select written_by_cook from public.recipes where id = 'pgtap-self-a'), 'a recipe its cook published is marked as the cook''s words');
select ok(not (select written_by_cook from public.recipes where id = 'porchetta'), 'the library''s recipes are not');

-- A new version of a live recipe keeps its address.
insert into public.recipe_versions (recipe_id, version, body) values ('pgtap-self-a', 2, pg_temp.body('Self A', 75));
set local role authenticated;
set local request.jwt.claims = '{"sub": "a3000000-0000-4000-8000-0000000000a3", "role": "authenticated", "session_id": "a5300000-0000-4000-8000-0000000000a3"}';
select is(pg_temp.publish('pgtap-self-a', 'pgtap-self-a'), 'pgtap-self-a', 'a new version of a live recipe goes live under its own address');
select throws_ok($$ select pg_temp.publish('pgtap-self-a', 'pgtap-self-a') $$,
  'PT404', 'No draft of yours has that id.', 'with no draft left, there is nothing to publish');
reset role;
select is((select current_version from public.recipes where id = 'pgtap-self-a'), 2, 'version 2 is current');
insert into public.recipe_versions (recipe_id, version, body) values ('pgtap-self-a', 3, pg_temp.body('Self A', 80));
set local role anon;
set local request.jwt.claims = '{"role": "anon"}';
select is((select count(*)::int from public.recipe_versions where recipe_id = 'pgtap-self-a'), 2, 'anon reads a live recipe''s published versions, not its draft');
reset role;

-- A 👍 for the score checks below.
insert into public.cooks (id, user_id, recipe_id, version, servings, body, status) values
  ('c3000000-0000-4000-8000-000000000001', 'b3000000-0000-4000-8000-0000000000b3', 'pgtap-self-a', 2, 2, '{"steps": []}', 'done');
update public.cooks set vote = 'up' where id = 'c3000000-0000-4000-8000-000000000001';
select is(private.score('a3000000-0000-4000-8000-0000000000a3'), 2, 'a live recipe with a 👍 scores');
insert into public.cooks (id, user_id, recipe_id, version, servings, body, status) values
  ('c3000000-0000-4000-8000-000000000002', 'b3000000-0000-4000-8000-0000000000b3', 'porchetta', 1, 2, '{"steps": []}', 'cooking');
select is((select array_agg(recipe_written_by_cook order by id) from public.cooks where id in ('c3000000-0000-4000-8000-000000000001', 'c3000000-0000-4000-8000-000000000002')),
  array[true, false], 'a cook of a cook-written recipe carries the mark; a cook of the library''s does not');
select ok(not has_column_privilege('authenticated', 'public.cooks', 'recipe_written_by_cook', 'update'), 'no cook clears the mark');

-- The owner takes it down.
select ok(not has_function_privilege('authenticated', 'public.admin_take_down(text)', 'execute'), 'a cook cannot take a recipe down');
select is(public.admin_take_down('pgtap-self-a'), 'ok', 'the owner takes A''s recipe down');
select is((select status from public.recipes where id = 'pgtap-self-a'), 'taken_down', 'the recipe is taken down');
select is(private.score('a3000000-0000-4000-8000-0000000000a3'), 0, 'a taken-down recipe scores nothing');

set local role anon;
set local request.jwt.claims = '{"role": "anon"}';
select is((select count(*)::int from public.recipes_current where id = 'pgtap-self-a')
  + (select count(*)::int from public.recipe_versions where recipe_id = 'pgtap-self-a'), 0, 'anon reads neither the recipe nor its versions');
select is((select count(*)::int from public.cooks where recipe_id = 'pgtap-self-a'), 0, 'nor its done cooks, which copy its text');
reset role;
set local role authenticated;
set local request.jwt.claims = '{"sub": "b3000000-0000-4000-8000-0000000000b3", "role": "authenticated", "session_id": "b5300000-0000-4000-8000-0000000000b3"}';
select is((select count(*)::int from public.recipes where id = 'pgtap-self-a')
  + (select count(*)::int from public.recipe_versions where recipe_id = 'pgtap-self-a'), 0, 'another cook reads neither');
select is((select count(*)::int from public.cooks where recipe_id = 'pgtap-self-a'), 1, 'a cook still reads their own cook of it');
set local request.jwt.claims = '{"sub": "a3000000-0000-4000-8000-0000000000a3", "role": "authenticated", "session_id": "a5300000-0000-4000-8000-0000000000a3"}';
select is((select count(*)::int from public.recipes where id = 'pgtap-self-a')
  + (select count(*)::int from public.recipe_versions where recipe_id = 'pgtap-self-a'), 4, 'the author still reads both');
reset role;

-- A copy of a taken-down recipe does not go live either.
insert into public.recipes (id, title, author_id, based_on_uuid, based_on_version)
  select 'draft-pgtap-self-copy', 'Self copy', 'b3000000-0000-4000-8000-0000000000b3', uuid, 1 from public.recipes where id = 'pgtap-self-a';
insert into public.recipe_versions (recipe_id, version, body) values ('draft-pgtap-self-copy', 1, pg_temp.body('Self copy', 70));
set local request.jwt.claims = '{"sub": "b3000000-0000-4000-8000-0000000000b3", "role": "authenticated"}';
select throws_ok($$ select pg_temp.publish('draft-pgtap-self-copy', 'pgtap-self-copy') $$,
  'PT409', 'The recipe it was made from was taken down, so it cannot go live.', 'a copy of a taken-down recipe stays a draft');
reset role;

-- A new version stays down.
set local role authenticated;
set local request.jwt.claims = '{"sub": "a3000000-0000-4000-8000-0000000000a3", "role": "authenticated", "session_id": "a5300000-0000-4000-8000-0000000000a3"}';
select is(pg_temp.publish('pgtap-self-a', 'pgtap-self-a'), 'pgtap-self-a', 'the author can still publish a new version');
reset role;
select is((select status from public.recipes where id = 'pgtap-self-a'), 'taken_down', 'and the recipe stays down');

-- Restore.
select is(public.admin_restore('pgtap-self-a'), 'ok', 'the owner restores it');
select is((select status from public.recipes where id = 'pgtap-self-a'), 'published', 'the recipe is live again');
select is((select written_by_cook from public.recipes_current where id = 'pgtap-self-a'), true, 'recipes_current carries the mark');

delete from auth.users where id = 'a3000000-0000-4000-8000-0000000000a3';
select ok((select written_by_cook and author_id is null from public.recipes where id = 'pgtap-self-a'), 'the mark stays when its cook''s account goes');
select * from finish();
rollback;
