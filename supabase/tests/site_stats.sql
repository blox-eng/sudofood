-- The totals under the landing page's Quick start (0035): counts of rows that already exist, which
-- name nobody. The tables are emptied first, inside the transaction, so the seed's rows do not count.
begin;
create extension if not exists pgtap with schema extensions;

select plan(14);

set local client_min_messages = warning;
truncate auth.users, public.recipes, public.kitchens, public.cooks cascade;

insert into auth.users (id, instance_id, aud, role, email, created_at) values
  ('a0000000-0000-4000-8000-00000000000a', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-stats-a@example.test', '2026-12-01 10:00+00'),
  ('b0000000-0000-4000-8000-00000000000b', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-stats-b@example.test', '2026-12-05 10:00+00');
insert into public.profiles (user_id, handle) values
  ('a0000000-0000-4000-8000-00000000000a', 'pgtap_stats_a'),
  ('b0000000-0000-4000-8000-00000000000b', 'pgtap_stats_b');
insert into public.recipes (id, title) values
  ('pgtap-stats-soup', 'Pgtap stats soup'), ('pgtap-stats-draft', 'Pgtap stats draft'), ('pgtap-stats-gone', 'Pgtap stats gone');
insert into public.recipe_versions (recipe_id, version, status, body) values
  ('pgtap-stats-soup', 1, 'published', '{"title": "Pgtap stats soup", "base_servings": 2, "main": "leek", "level": "easy",
    "total_minutes": 20, "ingredients": [], "steps": []}');
insert into public.recipe_versions (recipe_id, version, body) values
  ('pgtap-stats-draft', 1, '{"title": "Pgtap stats draft", "base_servings": 2, "main": "leek", "level": "easy",
    "total_minutes": 20, "ingredients": [], "steps": []}');
-- Taken down: rejected, while it keeps its published version, so anon cannot read it.
insert into public.recipe_versions (recipe_id, version, status, body) values
  ('pgtap-stats-gone', 1, 'published', '{"title": "Pgtap stats gone", "base_servings": 2, "main": "leek", "level": "easy",
    "total_minutes": 20, "ingredients": [], "steps": []}');
update public.recipes set status = 'rejected' where id = 'pgtap-stats-gone';
insert into public.kitchens (user_id, equipment_ids) values ('a0000000-0000-4000-8000-00000000000a', '{oven}');
insert into public.cooks (id, user_id, recipe_id, version, servings, body, status, created_at) values
  ('c1000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-00000000000a', 'pgtap-stats-soup', 1, 2, '{"steps": []}', 'cooking', now() - interval '2 hours'),
  ('c1000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-00000000000b', 'pgtap-stats-soup', 1, 2, '{"steps": []}', 'done', now() - interval '3 days');

set local role anon;
select lives_ok($$ select public.site_stats() $$, 'anon can read the totals');
create temp table stats on commit drop as select public.site_stats() as s;
reset role;

select is((select s -> 'since' from stats), '"2026-12-01"'::jsonb, 'since is the first account''s day');
select is((select s -> 'chefs' from stats), '2'::jsonb, 'chefs counts the accounts');
select is((select s -> 'recipes' from stats), '1'::jsonb, 'recipes counts the published recipes, not drafts or taken-down ones');
select is((select s -> 'cooking' from stats), '1'::jsonb, 'cooking counts the cooks cooking');
select is((select s -> 'done' from stats), '1'::jsonb, 'done counts the cooks done');
select is((select s -> 'kitchens' from stats), '1'::jsonb, 'kitchens counts the saved kitchens');
select is((select s -> 'per_hour' from stats), '[0, 0.04, 0.01]'::jsonb, 'per_hour is cooks started per hour over the last hour, 24 hours and 7 days');
select is(
  (select array_agg(key order by key) from stats, jsonb_object_keys(s) as key),
  array['chefs', 'cooking', 'done', 'kitchens', 'per_hour', 'recipes', 'since'],
  'the answer holds these seven keys only, so no handle, email, id or title can leak'
);
select ok((select prosecdef from pg_proc where oid = 'public.site_stats()'::regprocedure), 'it runs as its owner (security definer)');
select is((select proconfig from pg_proc where oid = 'public.site_stats()'::regprocedure), array['search_path=""'], 'its search_path is empty');
select ok(has_function_privilege('anon', 'public.site_stats()', 'execute'), 'anon can run it');
select ok(has_function_privilege('authenticated', 'public.site_stats()', 'execute'), 'authenticated can run it');
select ok(not has_function_privilege('public', 'public.site_stats()', 'execute'), 'public cannot run it');

select * from finish();
rollback;
