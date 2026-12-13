-- Rate limits in the database: the same limits and words for the Worker and for a call straight at
-- PostgREST. Limits come from private.settings.
begin;
create extension if not exists pgtap with schema extensions;

select plan(16);

insert into auth.users (id, instance_id, aud, role, email) values
  ('d1000000-0000-4000-8000-00000000000d', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-d1@example.test');
insert into auth.sessions (id, user_id) values
  ('d6000000-0000-4000-8000-00000000000d', 'd1000000-0000-4000-8000-00000000000d');
insert into public.profiles (user_id, handle) values
  ('d1000000-0000-4000-8000-00000000000d', 'pgtap_d1');

select is(
  (select count(*)::int from private.settings where key like 'limit_%'), 22, 'the limits live in private.settings'
);
-- The 2026-12-08 cook sessions are gone, and so is their limit.
select is(
  (select count(*)::int from private.settings where key = 'limit_cook_session_per_hour'), 0, 'no cook session limit is left'
);
select throws_ok(
  $$ insert into private.write_ledger (user_id, kind) values ('d1000000-0000-4000-8000-00000000000d', 'cook_session') $$,
  '23514', null, 'the ledger takes no cook session write'
);
-- The 2026-12-08 cook logs, their edits and suggestions are gone too, and so are their limits.
select is(
  (select count(*)::int from private.settings
   where key in ('limit_cook_log_per_hour', 'limit_suggestion_per_hour', 'limit_log_edit_per_day')),
  0, 'no cook log, log edit or suggestion limit is left'
);
select throws_ok(
  $$ insert into private.write_ledger (user_id, kind) values ('d1000000-0000-4000-8000-00000000000d', 'cook_log') $$,
  '23514', null, 'the ledger takes no cook log write'
);
select throws_ok(
  $$ insert into private.write_ledger (user_id, kind) values ('d1000000-0000-4000-8000-00000000000d', 'log_edit') $$,
  '23514', null, 'the ledger takes no log edit'
);
select throws_ok(
  $$ insert into private.write_ledger (user_id, kind) values ('d1000000-0000-4000-8000-00000000000d', 'suggestion') $$,
  '23514', null, 'the ledger takes no suggestion'
);

update private.settings set value = '1' where key = 'limit_handle_per_day';
set local role authenticated;
set local request.jwt.claims to '{"sub":"d1000000-0000-4000-8000-00000000000d","role":"authenticated","session_id":"d6000000-0000-4000-8000-00000000000d"}';
select lives_ok($$ update public.profiles set handle = 'pgtap_d1_new' $$, 'one handle change a day');
select throws_ok(
  $$ update public.profiles set handle = 'pgtap_d1_again' $$,
  'PT429', 'You''ve reached today''s limit for your account. Try again tomorrow.',
  'a second handle change of the day is refused'
);
set local role service_role;
set local request.jwt.claims to '{"role":"service_role"}';
select lives_ok(
  $$ update public.profiles set handle = 'pgtap_d1_owner' where user_id = 'd1000000-0000-4000-8000-00000000000d' $$,
  'the service role''s change is not a cook''s edit'
);
reset role;

-- A limit that is not set refuses the write; it is never skipped.
delete from private.settings where key = 'limit_handle_per_day';
set local role authenticated;
set local request.jwt.claims to '{"sub":"d1000000-0000-4000-8000-00000000000d","role":"authenticated","session_id":"d6000000-0000-4000-8000-00000000000d"}';
select throws_ok(
  $$ update public.profiles set handle = 'pgtap_d1_unset' $$,
  'PT500', 'The rate limit limit_handle_per_day is not set in private.settings.',
  'a missing limit refuses the write'
);
reset role;

select is(
  (select count(*)::int from private.write_ledger where user_id = 'd1000000-0000-4000-8000-00000000000d' and kind = 'handle'),
  1, 'the ledger holds the cook''s one handle change'
);

-- The pool of anonymous reads (0026): a batch is counted, and the answer turns false past the setting.
delete from private.anonymous_reads;
select is(public.count_anonymous_reads(50), true, 'a batch within the day''s pool is counted');
update private.settings set value = '60' where key = 'limit_anonymous_reads_daily';
select is(public.count_anonymous_reads(10), true, 'the pool still holds at its limit');
select is(public.count_anonymous_reads(1), false, 'past the limit the pool answers false');
set local role anon;
select throws_ok($$ select public.count_anonymous_reads(1) $$, '42501', null, 'only the service role counts the pool');
reset role;

select * from finish();
rollback;
