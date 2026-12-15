-- A recipe's votes (0045): each other account's latest 👍 or 👎 from a done, non-hidden cook, any version,
-- and the newest 20 comments under their handles, for a recipe the caller may read. No account, no email.
-- The tables are emptied first, inside the transaction, so the seed's rows do not count.
begin;
create extension if not exists pgtap with schema extensions;

select plan(14);

set local client_min_messages = warning;
truncate auth.users, public.recipes, public.cooks cascade;

insert into auth.users (id, instance_id, aud, role, email)
  select ('d0000000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid, '00000000-0000-0000-0000-000000000000',
    'authenticated', 'authenticated', 'pgtap-recipe-votes-' || n || '@example.test'
  from generate_series(1, 26) n;
insert into public.profiles (user_id, handle)
  select ('d0000000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid, 'pgtap_rv_' || n
  from generate_series(1, 26) n;
insert into public.recipes (id, title, status, author_id) values
  ('pgtap-rv', 'Recipe votes', 'published', 'd0000000-0000-4000-8000-000000000001'),
  ('pgtap-rv-down', 'Recipe votes down', 'taken_down', 'd0000000-0000-4000-8000-000000000001'),
  ('pgtap-rv-many', 'Recipe votes many', 'published', null);
insert into public.recipe_versions (recipe_id, version, status, body)
  select r.id, v, 'published', jsonb_build_object('title', r.title, 'base_servings', 2, 'main', 'salmon', 'level', 'easy',
    'total_minutes', 20, 'ingredients', '[]'::jsonb, 'steps', '[]'::jsonb)
  from public.recipes r, generate_series(1, 2) v
  where r.id like 'pgtap-rv%';

-- Account 2 votes 👍 on version 1, then 👎 on version 2: its latest is the 👎. Account 3 votes 👍 with no
-- comment. Account 4's only vote is on a hidden cook. Account 5 declines. The author declines too.
insert into public.cooks (id, user_id, recipe_id, version, servings, body, status, vote, vote_comment) values
  ('c2000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000002', 'pgtap-rv', 1, 2, '{"steps": []}', 'done', 'up', 'First go');
insert into public.cooks (id, user_id, recipe_id, version, servings, body, status, vote, vote_comment) values
  ('c2000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000002', 'pgtap-rv', 2, 2, '{"steps": []}', 'done', 'down', '<script>alert(1)</script>'),
  ('c2000000-0000-4000-8000-000000000003', 'd0000000-0000-4000-8000-000000000003', 'pgtap-rv', 1, 2, '{"steps": []}', 'done', 'up', null),
  ('c2000000-0000-4000-8000-000000000004', 'd0000000-0000-4000-8000-000000000004', 'pgtap-rv', 1, 2, '{"steps": []}', 'done', 'down', 'Hidden words'),
  ('c2000000-0000-4000-8000-000000000005', 'd0000000-0000-4000-8000-000000000005', 'pgtap-rv', 1, 2, '{"steps": []}', 'done', 'declined', null),
  ('c2000000-0000-4000-8000-000000000006', 'd0000000-0000-4000-8000-000000000001', 'pgtap-rv', 1, 2, '{"steps": []}', 'done', 'declined', null),
  ('c2000000-0000-4000-8000-000000000007', 'd0000000-0000-4000-8000-000000000002', 'pgtap-rv-down', 1, 2, '{"steps": []}', 'done', 'up', 'Gone');
update public.cooks set hidden = true where id = 'c2000000-0000-4000-8000-000000000004';
-- Accounts 2 to 26 each comment once on another recipe, one statement at a time, so 26 is the newest.
do $$
begin
  for n in 2..26 loop
    insert into public.cooks (id, user_id, recipe_id, version, servings, body, status, vote, vote_comment) values
      (gen_random_uuid(), ('d0000000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid, 'pgtap-rv-many', 1, 2,
       '{"steps": []}', 'done', 'up', 'Comment ' || n);
  end loop;
end $$;

set local role anon;
select is(public.recipe_votes('pgtap-rv'),
  '{"up": 1, "down": 1, "comments": [{"handle": "pgtap_rv_2", "comment": "<script>alert(1)</script>", "vote": "down"}]}'::jsonb,
  'each account''s latest vote counts once, across versions; hidden, declined and the author''s cooks do not');
select ok(public.recipe_votes('pgtap-rv')::text !~ '(d0000000-|example\.test|c2000000-)', 'it names no account, email or cook');
select is(jsonb_array_length(public.recipe_votes('pgtap-rv-many') -> 'comments'), 20, 'at most 20 comments');
select is(public.recipe_votes('pgtap-rv-many') -> 'comments' -> 0 ->> 'comment', 'Comment 26', 'the newest comment first');
select is(public.recipe_votes('pgtap-rv-many') -> 'comments' -> 19 ->> 'comment', 'Comment 7', 'the 20th newest last');
select is((public.recipe_votes('pgtap-rv-many') ->> 'up')::integer, 25, 'the counts are not capped at 20');
select is(public.recipe_votes('pgtap-rv-down'), '{"up": 0, "down": 0, "comments": []}'::jsonb, 'a taken-down recipe shows nobody its votes');
select is(public.recipe_votes('pgtap-nothing'), '{"up": 0, "down": 0, "comments": []}'::jsonb, 'an unknown recipe has no votes');
reset role;

set local role authenticated;
set local request.jwt.claims = '{"sub": "d0000000-0000-4000-8000-000000000001", "role": "authenticated"}';
select is(public.recipe_votes('pgtap-rv-down') ->> 'up', '1', 'its author still reads a taken-down recipe''s votes');
reset role;

select is((select prosecdef from pg_proc where oid = 'public.recipe_votes(text)'::regprocedure), true, 'it runs as its owner (security definer)');
select is((select proconfig from pg_proc where oid = 'public.recipe_votes(text)'::regprocedure), array['search_path=""'], 'its search_path is empty');
select ok(has_function_privilege('anon', 'public.recipe_votes(text)', 'execute'), 'anon can run it');
select ok(has_function_privilege('authenticated', 'public.recipe_votes(text)', 'execute'), 'authenticated can run it');
select ok(not has_function_privilege('public', 'public.recipe_votes(text)', 'execute'), 'public cannot run it');

select * from finish();
rollback;
