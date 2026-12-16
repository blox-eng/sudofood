-- A recipe from a cook (0030): only the Worker writes where a recipe came from. The swap queue is gone (0046).
begin;
create extension if not exists pgtap with schema extensions;

select plan(12);

insert into auth.users (id, instance_id, aud, role, email) values
  ('a0000000-0000-4000-8000-00000000000a', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-a@example.test'),
  ('b0000000-0000-4000-8000-00000000000b', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-b@example.test');
insert into auth.sessions (id, user_id) values
  ('a5000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-00000000000a'),
  ('b5000000-0000-4000-8000-00000000000b', 'b0000000-0000-4000-8000-00000000000b');
insert into public.profiles (user_id, handle) values ('a0000000-0000-4000-8000-00000000000a', 'pgtap_a'), ('b0000000-0000-4000-8000-00000000000b', 'pgtap_b');
insert into public.recipes (id, title, author_id) values ('pgtap-mine', 'Pgtap mine', 'a0000000-0000-4000-8000-00000000000a');
insert into public.recipe_versions (recipe_id, version, status, body) values
  ('pgtap-mine', 1, 'published', '{"title": "Pgtap mine", "base_servings": 2, "main": "salmon", "level": "easy",
    "total_minutes": 20, "ingredients": [], "steps": []}');
insert into public.recipes (id, title, author_id) values ('pgtap-from-cook', 'Pgtap from a cook', 'a0000000-0000-4000-8000-00000000000a');
insert into public.recipe_versions (recipe_id, version, body) values
  ('pgtap-from-cook', 1, '{"title": "Pgtap from a cook", "base_servings": 2, "main": "salmon", "level": "easy",
    "total_minutes": 20, "ingredients": [], "steps": []}');
insert into public.cooks (id, user_id, recipe_id, version, servings, body, status) values
  ('c1000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-00000000000a', 'pgtap-mine', 1, 2,
    '{"steps": [], "ingredients": [{"id": "salmon", "replacement": {"from": "own", "id": "cod", "name": "Cod"}}, {"id": "dill"}]}', 'done'),
  ('c1000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-00000000000a', 'pgtap-mine', 1, 2, '{"steps": []}', 'cooking'),
  ('c1000000-0000-4000-8000-000000000004', 'b0000000-0000-4000-8000-00000000000b', 'pgtap-mine', 1, 2, '{"steps": []}', 'done');
set local role authenticated;
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';
select throws_ok($$ insert into public.recipes (title, based_on_uuid) values ('Mine', gen_random_uuid()) $$,
  '42501', null, 'a cook cannot say what a new recipe is based on');
select throws_ok($$ update public.recipes set based_on_uuid = gen_random_uuid() where id = 'pgtap-mine' $$,
  '42501', null, 'a cook cannot change what a recipe is based on');
select throws_ok($$ update public.recipes set based_on_version = 1 where id = 'pgtap-mine' $$,
  '42501', null, 'a cook cannot change the version a recipe is based on');
select throws_ok($$ update public.cooks set recipe_draft_id = 'pgtap-mine' where id = 'c1000000-0000-4000-8000-000000000002' $$,
  '42501', null, 'a cook cannot name the draft their cook became');

reset role;

-- When the owner publishes the draft, its id becomes its slug, and the cook still names it.
update public.cooks set recipe_draft_id = 'pgtap-from-cook' where id = 'c1000000-0000-4000-8000-000000000002';
update public.recipes set id = 'pgtap-renamed' where id = 'pgtap-from-cook';
select is((select recipe_draft_id from public.cooks where id = 'c1000000-0000-4000-8000-000000000002'), 'pgtap-renamed',
  'a cook follows its draft to its slug');

-- The swap queue is gone, and the admin queue lists the drafts of the three kinds that are left.
select is(to_regclass('public.swap_suggestions'), null, 'the swap queue is gone');
select hasnt_function('public', 'admin_publish_swap', 'the swap publish is gone');
select hasnt_function('private', 'publish_swap', 'the private swap publish is gone');
select hasnt_function('private', 'swap_content', 'the swap review content is gone');
select hasnt_function('private', 'from_own_cook', 'the own-cook check is gone');
insert into public.recipes (id, title, author_id) values ('pgtap-queue', 'Pgtap queue', 'a0000000-0000-4000-8000-00000000000a');
insert into public.recipe_versions (recipe_id, version, body) values
  ('pgtap-queue', 1, '{"title": "Pgtap queue", "base_servings": 2, "main": "salmon", "level": "easy",
    "total_minutes": 20, "ingredients": [], "steps": []}');
insert into public.techniques (id, name, principle) values ('pgtap-queue-tech', 'Pgtap tech', 'Pgtap');
insert into public.equipment (id, name) values ('pgtap-queue-eq', 'Pgtap eq');
select is((select array_agg(distinct kind order by kind) from public.admin_drafts()), array['equipment','recipe','technique'],
  'the admin queue lists recipe, technique and equipment drafts');
select is(has_function_privilege('anon', 'public.admin_drafts()', 'execute') or has_function_privilege('authenticated', 'public.admin_drafts()', 'execute'),
  false, 'anon and authenticated cannot execute admin_drafts');

select * from finish();
rollback;
