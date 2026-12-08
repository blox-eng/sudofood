-- Cook logs straight at the database: a log names only a finished cook of the cook's own, of the
-- same recipe, once; notes and changes stay within 2,000 characters and the rating within 1–5.
begin;
create extension if not exists pgtap with schema extensions;

select plan(11);

insert into auth.users (id, instance_id, aud, role, email) values
  ('e0000000-0000-4000-8000-00000000000e', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-e@example.test');
insert into auth.sessions (id, user_id) values
  ('e5000000-0000-4000-8000-00000000000e', 'e0000000-0000-4000-8000-00000000000e');
insert into public.profiles (user_id, handle) values ('e0000000-0000-4000-8000-00000000000e', 'pgtap_e');
insert into public.cook_sessions (code, user_id, recipe_id, serves, state, step) values
  ('salmon-eeeeee', 'e0000000-0000-4000-8000-00000000000e', 'salmon', 2, 'cooking', 1),
  ('salmon-eeeee2', 'e0000000-0000-4000-8000-00000000000e', 'salmon', 2, 'finished', 5);

set local role authenticated;
set local request.jwt.claims to '{"sub":"e0000000-0000-4000-8000-00000000000e","role":"authenticated","session_id":"e5000000-0000-4000-8000-00000000000e"}';

select throws_ok(
  $$ insert into public.cook_logs (session_code, recipe_id, rating) values ('salmon-eeeeee', 'salmon', 5) $$,
  '42501', null, 'a cook that is not finished cannot be logged'
);
select throws_ok(
  $$ insert into public.cook_logs (session_code, recipe_id, rating) values ('salmon-eeeee2', 'carbonara', 5) $$,
  '42501', null, 'a log names the recipe its cook cooked'
);
select lives_ok(
  $$ insert into public.cook_logs (session_code, recipe_id, rating) values ('salmon-eeeee2', 'salmon', 5) $$,
  'a finished cook is logged'
);
select throws_ok(
  $$ insert into public.cook_logs (session_code, recipe_id, rating) values ('salmon-eeeee2', 'salmon', 4) $$,
  '23505', null, 'a cook is logged once'
);
select lives_ok(
  $$ insert into public.cook_logs (recipe_id, rating, notes, changes) values ('salmon', 1, repeat('x', 2000), repeat('y', 2000)) $$,
  'notes and changes of 2,000 characters are taken'
);
select throws_ok(
  $$ insert into public.cook_logs (recipe_id, rating, changes) values ('salmon', 3, repeat('x', 2001)) $$,
  '23514', null, 'changes over 2,000 characters are refused'
);
select throws_ok(
  $$ insert into public.cook_logs (recipe_id, rating, notes) values ('salmon', 3, repeat('x', 2001)) $$,
  '23514', null, 'notes over 2,000 characters are refused'
);
select throws_ok($$ insert into public.cook_logs (recipe_id, rating) values ('salmon', 6) $$, '23514', null, 'rating above 5 is refused');
select throws_ok($$ insert into public.cook_logs (recipe_id, rating) values ('salmon', 0) $$, '23514', null, 'rating below 1 is refused');

select throws_ok($$ insert into public.cook_logs (recipe_id, rating) values ('Bad Id!', 3) $$, '23514', null, 'a recipe_id that is not an id is refused');
select throws_ok($$ insert into public.cook_logs (recipe_id, rating) values (repeat('a', 61), 3) $$, '23514', null, 'a recipe_id over 60 characters is refused');

select * from finish();
rollback;
