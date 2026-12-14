-- A recipe's public rating (0036): a count and an average of the rated cooks anyone may read, which
-- names nobody. The tables are emptied first, inside the transaction, so the seed's rows do not count.
begin;
create extension if not exists pgtap with schema extensions;

select plan(9);

set local client_min_messages = warning;
truncate auth.users, public.recipes, public.cooks cascade;

insert into auth.users (id, instance_id, aud, role, email) values
  ('a0000000-0000-4000-8000-00000000000a', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-rating-a@example.test');
insert into public.profiles (user_id, handle) values ('a0000000-0000-4000-8000-00000000000a', 'pgtap_rating_a');
insert into public.recipes (id, title) values ('carbonara', 'Pgtap carbonara'), ('plain', 'Pgtap plain');
insert into public.recipe_versions (recipe_id, version, status, body) values
  ('carbonara', 1, 'published', '{"title": "Pgtap carbonara", "base_servings": 2, "main": "pasta", "level": "easy",
    "total_minutes": 20, "ingredients": [], "steps": []}'),
  ('plain', 1, 'published', '{"title": "Pgtap plain", "base_servings": 2, "main": "pasta", "level": "easy",
    "total_minutes": 20, "ingredients": [], "steps": []}');
insert into public.cooks (id, user_id, handle, recipe_id, version, servings, body, status, rating, hidden) values
  ('c1000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-00000000000a', 'pgtap_rating_a', 'carbonara', 1, 2, '{"steps": []}', 'done', 5, false),
  ('c1000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-00000000000a', 'pgtap_rating_a', 'carbonara', 1, 2, '{"steps": []}', 'done', 4, false),
  ('c1000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-00000000000a', 'pgtap_rating_a', 'carbonara', 1, 2, '{"steps": []}', 'done', null, false),
  ('c1000000-0000-4000-8000-000000000004', 'a0000000-0000-4000-8000-00000000000a', 'pgtap_rating_a', 'carbonara', 1, 2, '{"steps": []}', 'cooking', 1, false),
  ('c1000000-0000-4000-8000-000000000005', 'a0000000-0000-4000-8000-00000000000a', 'pgtap_rating_a', 'carbonara', 1, 2, '{"steps": []}', 'done', 1, true),
  ('c1000000-0000-4000-8000-000000000006', 'a0000000-0000-4000-8000-00000000000a', 'pgtap_rating_a', 'plain', 1, 2, '{"steps": []}', 'done', null, false);

set local role anon;
select is(public.recipe_rating('carbonara'), '{"count": 2, "average": 4.5}'::jsonb, 'two rated done cooks: 5 and 4 make 4.5; unrated, cooking and hidden cooks do not count');
select is(public.recipe_rating('plain'), '{"count": 0, "average": null}'::jsonb, 'a recipe with no rated done cook has a count of 0 and no average');
select is(public.recipe_rating('pgtap-nothing'), '{"count": 0, "average": null}'::jsonb, 'an unknown recipe has a count of 0 and no average');
reset role;

select is((select prosecdef from pg_proc where oid = 'public.recipe_rating(text)'::regprocedure), false, 'it runs as its caller (security invoker)');
select is((select proconfig from pg_proc where oid = 'public.recipe_rating(text)'::regprocedure), array['search_path=""'], 'its search_path is empty');
select ok(has_function_privilege('anon', 'public.recipe_rating(text)', 'execute'), 'anon can run it');
select ok(has_function_privilege('authenticated', 'public.recipe_rating(text)', 'execute'), 'authenticated can run it');
select ok(not has_function_privilege('public', 'public.recipe_rating(text)', 'execute'), 'public cannot run it');
select ok(not has_function_privilege('service_role', 'public.recipe_rating(text)', 'execute'), 'service_role cannot run it');

select * from finish();
rollback;
