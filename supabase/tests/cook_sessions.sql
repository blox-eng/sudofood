-- Cook sessions are written by the Worker alone (service role). The database keeps the same limits
-- as the API, stamps every write, never revives an idle session, and a code's suffix names one cook.
begin;
create extension if not exists pgtap with schema extensions;

select plan(17);

insert into auth.users (id, instance_id, aud, role, email) values
  ('f0000000-0000-4000-8000-00000000000f', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-f@example.test'),
  ('f1000000-0000-4000-8000-00000000000f', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-g@example.test');
insert into auth.sessions (id, user_id) values
  ('f5000000-0000-4000-8000-00000000000f', 'f0000000-0000-4000-8000-00000000000f'),
  ('f6000000-0000-4000-8000-00000000000f', 'f1000000-0000-4000-8000-00000000000f');

set local role service_role;
select throws_ok(
  $$ insert into public.cook_sessions (code, user_id, recipe_id, serves, state, step) values ('salmon-qqqqq2', 'f0000000-0000-4000-8000-00000000000f', 'salmon', 0, 'cooking', 1) $$,
  '23514', null, 'serves 0 is refused'
);
select throws_ok(
  $$ insert into public.cook_sessions (code, user_id, recipe_id, serves, state, step) values ('salmon-qqqqq3', 'f0000000-0000-4000-8000-00000000000f', 'salmon', 101, 'cooking', 1) $$,
  '23514', null, 'serves 101 is refused'
);
select throws_ok(
  $$ insert into public.cook_sessions (code, user_id, recipe_id, serves, state, step) values ('salmon-qqqq1q', 'f0000000-0000-4000-8000-00000000000f', 'salmon', 2, 'cooking', 1) $$,
  '23514', null, 'a code outside a–z2–7 is refused'
);
select throws_ok(
  $$ insert into public.cook_sessions (code, user_id, recipe_id, serves, state, step) values ('salmon-qqqqq4', 'f0000000-0000-4000-8000-00000000000f', 'salmon', 2, 'expired', 1) $$,
  '23514', null, 'expired is never stored'
);
select throws_ok(
  $$ insert into public.cook_sessions (code, user_id, recipe_id, serves, state, step) values ('salmon-qqqqq5', 'f0000000-0000-4000-8000-00000000000f', 'salmon', 2, 'waiting', 1) $$,
  '23514', null, 'waiting needs wait_until'
);
select lives_ok(
  $$ insert into public.cook_sessions (code, user_id, recipe_id, serves, state, step, last_activity)
     values ('salmon-qqqqqq', 'f0000000-0000-4000-8000-00000000000f', 'salmon', 2, 'cooking', 1, now() - interval '30 days') $$,
  'the Worker starts a cook'
);
select is((select last_activity from public.cook_sessions where code = 'salmon-qqqqqq'), now(), 'an insert is stamped now, whatever it says');
select throws_ok(
  $$ insert into public.cook_sessions (code, user_id, recipe_id, serves, state, step) values ('carbonara-qqqqqq', 'f1000000-0000-4000-8000-00000000000f', 'carbonara', 2, 'cooking', 1) $$,
  '23505', null, 'the same suffix is refused under another recipe and another cook'
);
select lives_ok($$ update public.cook_sessions set asking = true, last_activity = now() - interval '30 days' where code = 'salmon-qqqqqq' $$, 'the Worker opens a question');
select is((select last_activity from public.cook_sessions where code = 'salmon-qqqqqq'), now(), 'an update is stamped now, whatever it says');
reset role;

-- An idle session stays dead: nothing moves it again, not even the service role.
set local session_replication_role = replica;
update public.cook_sessions set last_activity = now() - interval '8 days' where code = 'salmon-qqqqqq';
set local session_replication_role = origin;
set local role service_role;
select throws_ok(
  $$ update public.cook_sessions set step = 2 where code = 'salmon-qqqqqq' $$,
  'P0001', 'This cook session expired.', 'a session idle for 8 days cannot be revived'
);
reset role;
select is((select step from public.cook_sessions where code = 'salmon-qqqqqq'), 1, 'the idle session is unchanged');

-- Cooks read their own sessions and write none, straight at the database.
set local role authenticated;
set local request.jwt.claims to '{"sub":"f0000000-0000-4000-8000-00000000000f","role":"authenticated","session_id":"f5000000-0000-4000-8000-00000000000f"}';
select results_eq($$ select code from public.cook_sessions $$, $$ values ('salmon-qqqqqq') $$, 'F reads F''s session');
select throws_ok(
  $$ insert into public.cook_sessions (code, recipe_id, serves, state, step) values ('salmon-qqqqq6', 'salmon', 2, 'cooking', 1) $$,
  '42501', null, 'F cannot start a session straight at the database'
);
select throws_ok($$ update public.cook_sessions set step = 5 $$, '42501', null, 'F cannot skip steps straight at the database');
select throws_ok($$ update public.cook_sessions set last_activity = now() $$, '42501', null, 'F cannot revive a session straight at the database');
reset role;
select is((select count(*)::int from private.write_ledger where user_id = 'f0000000-0000-4000-8000-00000000000f' and kind = 'cook_session'), 1, 'the Worker''s insert is in the write ledger');

select * from finish();
rollback;
