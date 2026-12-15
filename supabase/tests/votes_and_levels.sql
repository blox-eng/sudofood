-- A done cook carries one vote on someone else's recipe, and a score counts the 👍 of real cooks.
begin;
create extension if not exists pgtap with schema extensions;

select plan(29);

insert into auth.users (id, instance_id, aud, role, email) values
  ('a1000000-0000-4000-8000-0000000000a1', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-votes-a@example.test'),
  ('b1000000-0000-4000-8000-0000000000b1', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-votes-b@example.test');
insert into public.profiles (user_id, handle) values
  ('a1000000-0000-4000-8000-0000000000a1', 'pgtap_votes_a'),
  ('b1000000-0000-4000-8000-0000000000b1', 'pgtap_votes_b');
insert into public.recipes (id, title, status, author_id) values
  ('pgtap-votes-one', 'Votes one', 'published', 'a1000000-0000-4000-8000-0000000000a1'),
  ('pgtap-votes-two', 'Votes two', 'published', 'a1000000-0000-4000-8000-0000000000a1'),
  ('pgtap-votes-nobody', 'Votes nobody', 'published', null);
insert into public.recipe_versions (recipe_id, version, status, body)
  select id, 1, 'published', jsonb_build_object('title', title, 'base_servings', 2, 'main', 'salmon', 'level', 'easy',
    'total_minutes', 20, 'ingredients', '[]'::jsonb, 'steps', '[]'::jsonb)
  from public.recipes where id like 'pgtap-votes-%';
insert into public.cooks (id, user_id, recipe_id, version, servings, body, status) values
  ('c1000000-0000-4000-8000-000000000001', 'b1000000-0000-4000-8000-0000000000b1', 'pgtap-votes-one', 1, 2, '{"steps": []}', 'done'),
  ('c1000000-0000-4000-8000-000000000002', 'b1000000-0000-4000-8000-0000000000b1', 'pgtap-votes-one', 1, 2, '{"steps": []}', 'done'),
  ('c1000000-0000-4000-8000-000000000003', 'b1000000-0000-4000-8000-0000000000b1', 'pgtap-votes-one', 1, 2, '{"steps": []}', 'cooking'),
  ('c1000000-0000-4000-8000-000000000004', 'a1000000-0000-4000-8000-0000000000a1', 'pgtap-votes-one', 1, 2, '{"steps": []}', 'done'),
  ('c1000000-0000-4000-8000-000000000005', 'b1000000-0000-4000-8000-0000000000b1', 'pgtap-votes-two', 1, 2, '{"steps": []}', 'done'),
  ('c1000000-0000-4000-8000-000000000006', 'b1000000-0000-4000-8000-0000000000b1', 'pgtap-votes-two', 1, 2, '{"steps": []}', 'done'),
  ('c1000000-0000-4000-8000-000000000007', 'b1000000-0000-4000-8000-0000000000b1', 'pgtap-votes-nobody', 1, 2, '{"steps": []}', 'done'),
  ('c1000000-0000-4000-8000-000000000008', 'b1000000-0000-4000-8000-0000000000b1', 'pgtap-votes-nobody', 1, 2, '{"steps": []}', 'done');

-- What a vote may hold.
select throws_ok($$ update public.cooks set vote = 'maybe' where id = 'c1000000-0000-4000-8000-000000000001' $$,
  '23514', null, 'a vote is up, down or declined');
select throws_ok($$ update public.cooks set vote = 'up', vote_comment = repeat('x', 501) where id = 'c1000000-0000-4000-8000-000000000001' $$,
  '23514', null, 'a comment is at most 500 characters');
select throws_ok($$ update public.cooks set vote_comment = 'no vote' where id = 'c1000000-0000-4000-8000-000000000001' $$,
  '23514', null, 'a comment needs a vote');
select throws_ok($$ update public.cooks set vote = 'declined', vote_comment = 'why' where id = 'c1000000-0000-4000-8000-000000000001' $$,
  '23514', null, 'a declined vote carries no comment');
select throws_ok($$ update public.cooks set vote = 'up' where id = 'c1000000-0000-4000-8000-000000000003' $$,
  'PT409', 'Finish the cook first, then vote.', 'a cook still cooking cannot vote');
select throws_ok($$ update public.cooks set vote = 'up' where id = 'c1000000-0000-4000-8000-000000000004' $$,
  'PT422', 'You can''t vote on your own recipe.', 'the author cannot vote on their own recipe');
select lives_ok($$ update public.cooks set vote = 'declined' where id = 'c1000000-0000-4000-8000-000000000004' $$,
  'the author may decline: it is no vote');
select lives_ok($$ update public.cooks set vote = 'declined' where id = 'c1000000-0000-4000-8000-000000000008' $$,
  'a cook may decline to vote');
select throws_ok($$ update public.cooks set vote = 'up' where id = 'c1000000-0000-4000-8000-000000000008' $$,
  'PT409', 'You declined to vote on this cook.', 'no vote after a decline');

-- Who may read and write a vote.
select ok(has_column_privilege('anon', 'public.cooks', 'vote', 'select'), 'anon reads votes of public cooks');
select ok(has_column_privilege('authenticated', 'public.cooks', 'vote_comment', 'update'), 'a cook writes their own vote');
select ok(not has_column_privilege('anon', 'public.cooks', 'vote', 'update'), 'anon writes no vote');

-- The score: each account's latest 👍 or 👎 on a recipe is its one vote there.
select is(private.score('a1000000-0000-4000-8000-0000000000a1'), 0, 'no vote, no score: publishing alone earns nothing');
update public.cooks set vote = 'up', vote_comment = 'Lovely' where id = 'c1000000-0000-4000-8000-000000000001';
select is(private.score('a1000000-0000-4000-8000-0000000000a1'), 2, 'a recipe''s first 👍 counts as a recipe and as a 👍');
update public.cooks set vote = 'up' where id = 'c1000000-0000-4000-8000-000000000002';
select is(private.score('a1000000-0000-4000-8000-0000000000a1'), 2, 'a second 👍 from the same account counts once');
update public.cooks set vote = 'down' where id in ('c1000000-0000-4000-8000-000000000005', 'c1000000-0000-4000-8000-000000000006');
select is(private.score('a1000000-0000-4000-8000-0000000000a1'), 2, 'a recipe below zero adds nothing');
update public.cooks set vote = 'down' where id = 'c1000000-0000-4000-8000-000000000002';
select is(private.score('a1000000-0000-4000-8000-0000000000a1'), 0, 'the account''s latest vote is its vote: a 👎 after a 👍 takes it back');
update public.cooks set vote = 'up' where id = 'c1000000-0000-4000-8000-000000000002';
select is(private.score('a1000000-0000-4000-8000-0000000000a1'), 2, 'and a 👍 after that gives it again');
update public.cooks set vote = 'down' where id = 'c1000000-0000-4000-8000-000000000001';
update public.cooks set voted_at = null where id = 'c1000000-0000-4000-8000-000000000001';
select is(private.score('a1000000-0000-4000-8000-0000000000a1'), 2, 'a vote with no time is never the latest');
update public.cooks set vote = 'up' where id = 'c1000000-0000-4000-8000-000000000001';
update public.cooks set hidden = true where id in ('c1000000-0000-4000-8000-000000000001', 'c1000000-0000-4000-8000-000000000002');
select is(private.score('a1000000-0000-4000-8000-0000000000a1'), 0, 'a hidden cook''s vote does not count');
update public.cooks set vote = 'up' where id = 'c1000000-0000-4000-8000-000000000007';
select is(private.score(null), 0, 'a recipe with no author scores for nobody');

-- The levels.
select is(array[private.level(0), private.level(2), private.level(3), private.level(9), private.level(10),
  private.level(29), private.level(30), private.level(500)], array[0, 0, 1, 1, 2, 2, 3, 3], 'levels start at 3, 10 and 30');

-- my_level is the caller's own.
update public.cooks set hidden = false where id = 'c1000000-0000-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claims = '{"sub": "a1000000-0000-4000-8000-0000000000a1", "role": "authenticated"}';
select is((public.my_level() ->> 'score')::int, 2, 'my_level gives the caller''s score');
select is((public.my_level() ->> 'level')::int, 0, 'my_level gives the caller''s level');
select is((public.my_level() ->> 'next_score')::int, 3, 'my_level gives the next level''s score');
reset role;
select ok(not has_function_privilege('anon', 'public.my_level()', 'execute'), 'anon has no level');

-- A vote set on insert meets the same rules.
select throws_ok($$ insert into public.cooks (id, user_id, recipe_id, version, servings, body, status, vote) values
  ('c1000000-0000-4000-8000-000000000008', 'a1000000-0000-4000-8000-0000000000a1', 'pgtap-votes-one', 1, 2, '{"steps": []}', 'done', 'up') $$,
  'PT422', 'You can''t vote on your own recipe.', 'a vote set on insert is checked too');

-- A cook votes on their own cooks only.
insert into auth.sessions (id, user_id) values ('b5000000-0000-4000-8000-0000000000b5', 'b1000000-0000-4000-8000-0000000000b1');
set local role authenticated;
set local request.jwt.claims = '{"sub": "b1000000-0000-4000-8000-0000000000b1", "role": "authenticated", "session_id": "b5000000-0000-4000-8000-0000000000b5"}';
update public.cooks set vote = 'down' where id = 'c1000000-0000-4000-8000-000000000004';
update public.cooks set vote = 'down', vote_comment = 'too salty' where id = 'c1000000-0000-4000-8000-000000000007';
reset role;
select is((select vote from public.cooks where id = 'c1000000-0000-4000-8000-000000000004'), 'declined', 'B cannot vote on A''s cook');
select is((select vote || ': ' || vote_comment from public.cooks where id = 'c1000000-0000-4000-8000-000000000007'), 'down: too salty', 'B votes on their own cook');

select * from finish();
rollback;
