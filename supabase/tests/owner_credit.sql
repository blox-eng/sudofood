-- The owner credits a library recipe to their own account (0052): only through the Worker, only a
-- library recipe (no author, not a cook's words) or one the owner already wrote but that does not yet
-- read as theirs (0054), and its address, versions, photos and status stay.
begin;
create extension if not exists pgtap with schema extensions;

select plan(17);

insert into auth.users (id, instance_id, aud, role, email) values
  ('a5200000-0000-4000-8000-0000000000a5', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-credit-owner@example.test'),
  ('b5200000-0000-4000-8000-0000000000b5', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-credit-cook@example.test');
insert into auth.sessions (id, user_id) values
  ('b5250000-0000-4000-8000-0000000000b5', 'b5200000-0000-4000-8000-0000000000b5');

insert into public.recipes (id, title, author_id, status, attachment_ids) values
  ('pgtap-credit-library', 'Credit library', null, 'published', '{c5200000-0000-4000-8000-000000000001}'),
  ('pgtap-credit-theirs', 'Credit theirs', 'b5200000-0000-4000-8000-0000000000b5', 'published', '{}'),
  ('pgtap-credit-own', 'Credit own', 'a5200000-0000-4000-8000-0000000000a5', 'published', '{}');
-- A cook's recipe whose account is gone: author_id went null on the delete, written_by_cook stays.
insert into public.recipes (id, title, author_id, written_by_cook, status) values
  ('pgtap-credit-gone', 'Credit gone', null, true, 'published');
insert into public.recipe_versions (recipe_id, version, status, body) select id, 1, 'published',
  '{"title": "Credit", "base_servings": 2, "main": "salmon", "level": "easy", "total_minutes": 20, "ingredients": [], "steps": []}'
  from public.recipes where id like 'pgtap-credit-%';
update public.recipes set current_version = 1 where id like 'pgtap-credit-%';
create temp table before as select id, uuid, status, current_version, attachment_ids from public.recipes where id like 'pgtap-credit-%';

-- Hostile first: a cook, anon, an authored recipe, an unknown account.
select ok(not has_function_privilege('authenticated', 'public.admin_credit(text, uuid)', 'execute')
  and not has_function_privilege('anon', 'public.admin_credit(text, uuid)', 'execute'), 'no cook credits a recipe, to anyone');
set local role authenticated;
set local request.jwt.claims = '{"sub": "b5200000-0000-4000-8000-0000000000b5", "role": "authenticated", "session_id": "b5250000-0000-4000-8000-0000000000b5"}';
select throws_ok($$ select public.admin_credit('pgtap-credit-library', 'b5200000-0000-4000-8000-0000000000b5') $$,
  '42501', null, 'a cook calling it is refused');
select throws_ok($$ update public.recipes set author_id = 'b5200000-0000-4000-8000-0000000000b5' where id = 'pgtap-credit-library' $$,
  '42501', null, 'a cook cannot claim a library recipe by writing it');
reset role;
select is(public.admin_credit('pgtap-credit-theirs', 'a5200000-0000-4000-8000-0000000000a5'), 'authored', 'a recipe with an author is not credited');
select is((select author_id from public.recipes where id = 'pgtap-credit-theirs'), 'b5200000-0000-4000-8000-0000000000b5'::uuid, 'and stays its author''s');
select is(public.admin_credit('pgtap-credit-gone', 'a5200000-0000-4000-8000-0000000000a5'), 'authored', 'a recipe whose cook''s account is gone is not credited');
select is((select author_id from public.recipes where id = 'pgtap-credit-gone'), null::uuid, 'and stays without an author');
select is(public.admin_credit('pgtap-credit-library', 'd5200000-0000-4000-8000-0000000000d5'), 'no-account', 'an unknown account is not credited');
select is(public.admin_credit('pgtap-credit-nothing', 'a5200000-0000-4000-8000-0000000000a5'), 'no-recipe', 'an unknown recipe answers so');

-- The owner credits it.
select is(public.admin_credit('pgtap-credit-library', 'a5200000-0000-4000-8000-0000000000a5'), 'ok', 'the owner credits a library recipe');
select is((select (author_id, written_by_cook) from public.recipes where id = 'pgtap-credit-library'),
  ('a5200000-0000-4000-8000-0000000000a5'::uuid, true), 'it is the owner''s, in their words');
select is(public.admin_credit('pgtap-credit-own', 'a5200000-0000-4000-8000-0000000000a5'), 'ok', 'the owner credits a recipe they already wrote');
select is((select (author_id, written_by_cook) from public.recipes where id = 'pgtap-credit-own'),
  ('a5200000-0000-4000-8000-0000000000a5'::uuid, true), 'it reads as their words now');
select is(public.admin_credit('pgtap-credit-own', 'b5200000-0000-4000-8000-0000000000b5'), 'authored', 'the owner''s recipe does not go to another account');
select results_eq($$ select id, uuid, status, current_version, attachment_ids from public.recipes where id like 'pgtap-credit-%' order by id $$,
  $$ select * from before order by id $$, 'its address, status, version and photos stay');
select is((select count(*)::int from public.recipe_versions where recipe_id = 'pgtap-credit-library'), 1, 'its versions stay');
select is(public.admin_credit('pgtap-credit-library', 'b5200000-0000-4000-8000-0000000000b5'), 'authored', 'once credited, it does not change hands');

select * from finish();
rollback;
