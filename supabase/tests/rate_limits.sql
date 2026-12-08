-- Rate limits in the database: the same limits and words for the Worker and for a call straight at
-- PostgREST. Limits come from private.settings.
begin;
create extension if not exists pgtap with schema extensions;

select plan(38);

insert into auth.users (id, instance_id, aud, role, email) values
  ('d0000000-0000-4000-8000-00000000000d', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-d@example.test'),
  ('d1000000-0000-4000-8000-00000000000d', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-d1@example.test'),
  ('d2000000-0000-4000-8000-00000000000d', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-d2@example.test');
insert into auth.sessions (id, user_id) values
  ('d5000000-0000-4000-8000-00000000000d', 'd0000000-0000-4000-8000-00000000000d'),
  ('d6000000-0000-4000-8000-00000000000d', 'd1000000-0000-4000-8000-00000000000d'),
  ('d7000000-0000-4000-8000-00000000000d', 'd2000000-0000-4000-8000-00000000000d');
insert into public.profiles (user_id, handle) values
  ('d0000000-0000-4000-8000-00000000000d', 'pgtap_d'),
  ('d1000000-0000-4000-8000-00000000000d', 'pgtap_d1'),
  ('d2000000-0000-4000-8000-00000000000d', 'pgtap_d2');

-- The hourly limits a hosted project starts with; the daily pools stay out of the way until their tests.
update private.settings set value = '10' where key = 'limit_cook_log_per_hour';
update private.settings set value = '10' where key = 'limit_cook_session_per_hour';
update private.settings set value = '3' where key = 'limit_suggestion_per_hour';
update private.settings set value = '1000000'
  where key in ('limit_account_writes_per_day', 'limit_photo_per_day', 'limit_reports_per_day', 'limit_public_writes_per_day');
select is(
  (select count(*)::int from private.settings where key like 'limit_%'), 9, 'the limits live in private.settings'
);

-- D's first log of the hour was 15 minutes ago, so a slot opens in 45 minutes.
insert into public.cook_logs (user_id, recipe_id, rating, client_ref, created_at) values
  ('d0000000-0000-4000-8000-00000000000d', 'salmon', 4, 'first', now() - interval '15 minutes');
-- A log from 2 hours ago is outside the window.
insert into public.cook_logs (user_id, recipe_id, rating, created_at) values
  ('d0000000-0000-4000-8000-00000000000d', 'salmon', 4, now() - interval '2 hours');

set local role authenticated;
set local request.jwt.claims to '{"sub":"d0000000-0000-4000-8000-00000000000d","role":"authenticated","session_id":"d5000000-0000-4000-8000-00000000000d"}';
select lives_ok(
  $$ insert into public.cook_logs (recipe_id, rating) select 'salmon', 5 from generate_series(1, 9) $$,
  'a cook logs up to the limit in an hour'
);
select throws_ok(
  $$ insert into public.cook_logs (recipe_id, rating) values ('salmon', 5) $$,
  'PT429', 'You''ve sent 10 cook logs in the last hour. Try again in 45 minutes.',
  'one log over the limit is refused in plain words, with the wait from the oldest log in the window'
);
select throws_ok(
  $$ insert into public.cook_logs (recipe_id, rating, client_ref) values ('salmon', 5, 'first') $$,
  '23505', null, 'the same client_ref again is the first log, not a limit'
);

set local request.jwt.claims to '{"sub":"d1000000-0000-4000-8000-00000000000d","role":"authenticated","session_id":"d6000000-0000-4000-8000-00000000000d"}';
select lives_ok(
  $$ insert into public.cook_logs (recipe_id, rating) values ('salmon', 5) $$,
  'another cook keeps their own allowance'
);

set local request.jwt.claims to '{"sub":"d0000000-0000-4000-8000-00000000000d","role":"authenticated","session_id":"d5000000-0000-4000-8000-00000000000d"}';
select throws_ok(
  $$ insert into public.suggestions (issue_number) select n from generate_series(1, 4) n $$,
  'PT429', 'You''ve sent 3 suggestions in the last hour. Try again in 60 minutes.',
  'one bulk insert over the limit is refused too'
);
select lives_ok(
  $$ insert into public.suggestions (issue_number) select n from generate_series(1, 3) n $$,
  'three suggestions in an hour'
);
select throws_ok(
  $$ insert into public.suggestions (issue_number) values (4) $$,
  'PT429', 'You''ve sent 3 suggestions in the last hour. Try again in 60 minutes.',
  'a fourth suggestion in the hour is refused'
);
reset role;

-- Cook sessions are written by the Worker through the service role, for the cook the token names.
set local role service_role;
select lives_ok(
  $$ insert into public.cook_sessions (code, user_id, recipe_id, serves, state, step)
     select 'salmon-d' || substr('abcdefghij', n, 1) || 'dddd', 'd0000000-0000-4000-8000-00000000000d', 'salmon', 2, 'cooking', 1
     from generate_series(1, 10) n $$,
  'ten cooks started in an hour'
);
select throws_ok(
  $$ insert into public.cook_sessions (code, user_id, recipe_id, serves, state, step)
     values ('salmon-dkdddd', 'd0000000-0000-4000-8000-00000000000d', 'salmon', 2, 'cooking', 1) $$,
  'PT429', 'You''ve started 10 cooks in the last hour. Try again in 60 minutes.',
  'the eleventh cook in an hour is refused, even through the service role'
);
reset role;

-- One cook below the limit sees "1 cook log" and "1 minute" spelled right.
update private.settings set value = '1' where key = 'limit_cook_log_per_hour';
-- D1's other log of the hour is taken out of the ledger, so one log 59.5 minutes old is in the window.
delete from private.write_ledger where user_id = 'd1000000-0000-4000-8000-00000000000d' and at > now() - interval '59 minutes';
insert into public.cook_logs (user_id, recipe_id, rating, created_at) values
  ('d1000000-0000-4000-8000-00000000000d', 'doner', 4, now() - interval '59 minutes 30 seconds');
set local role authenticated;
set local request.jwt.claims to '{"sub":"d1000000-0000-4000-8000-00000000000d","role":"authenticated","session_id":"d6000000-0000-4000-8000-00000000000d"}';
select throws_ok(
  $$ insert into public.cook_logs (recipe_id, rating) values ('doner', 5) $$,
  'PT429', 'You''ve sent 1 cook log in the last hour. Try again in 1 minute.',
  'singular words for one log and one minute'
);
reset role;

-- The cook's own share of the day: logs, suggestions and photos together.
update private.settings set value = '1000' where key = 'limit_cook_log_per_hour';
update private.settings set value = '3' where key = 'limit_account_writes_per_day';
set local role authenticated;
set local request.jwt.claims to '{"sub":"d2000000-0000-4000-8000-00000000000d","role":"authenticated","session_id":"d7000000-0000-4000-8000-00000000000d"}';
select lives_ok(
  $$ insert into public.cook_logs (recipe_id, rating, client_ref) values ('salmon', 5, 'kept'), ('salmon', 5, null), ('salmon', 5, null) $$,
  'three writes in a day'
);
select throws_ok(
  $$ insert into public.cook_logs (recipe_id, rating) values ('salmon', 5) $$,
  'PT429', 'You''ve reached today''s limit for your account. Try again tomorrow.',
  'a fourth write of the day is refused with the account''s words'
);
select throws_ok(
  $$ insert into public.suggestions (issue_number) values (1) $$,
  'PT429', 'You''ve reached today''s limit for your account. Try again tomorrow.',
  'the share covers suggestions too'
);
select throws_ok(
  $$ insert into public.cook_logs (recipe_id, rating, client_ref) values ('salmon', 4, 'kept') $$,
  '23505', null, 'a client_ref sent again on a full day is the first log, not a limit'
);
reset role;
set local role service_role;
select lives_ok(
  $$ insert into public.cook_sessions (code, user_id, recipe_id, serves, state, step)
     values ('salmon-dzdddd', 'd2000000-0000-4000-8000-00000000000d', 'salmon', 2, 'cooking', 1) $$,
  'starting a cook does not count against the day''s share'
);
reset role;

-- Photos: the cook's own photos of the day, and the day's uploads for everyone (UPLOADS_PER_DAY).
update private.settings set value = '1000' where key = 'limit_account_writes_per_day';
update private.settings set value = '1' where key = 'limit_photo_per_day';
set local role service_role;
create temp table d2_logs as select id from public.cook_logs where user_id = 'd2000000-0000-4000-8000-00000000000d' order by id limit 2;
select is(
  (select row(code, message)::text from public.upload_refusal((select id from d2_logs order by id limit 1), 1000000)), '(,)',
  'a photo may be added while the cook and the day have room'
);
update public.cook_logs set photo_key = 'd2d2d2.jpg' where id = (select id from d2_logs order by id limit 1);
select throws_ok(
  $$ update public.cook_logs set photo_key = 'd3d3d3.jpg' where id = (select id from d2_logs order by id desc limit 1) $$,
  'PT429', 'You''ve reached today''s limit for your account. Try again tomorrow.',
  'a second photo of the day past the cook''s photo share is refused'
);
select is(
  (select message from public.upload_refusal((select id from d2_logs order by id desc limit 1), 1000000)),
  'You''ve reached today''s limit for your account. Try again tomorrow.',
  'the Worker learns it before storing the photo'
);
select is(
  (select row(code, message)::text from public.upload_refusal((select id from d2_logs order by id desc limit 1), 0)),
  '(PT503,"sudo.food is taking a breather. Try again tomorrow.")',
  'past UPLOADS_PER_DAY, no one adds a photo'
);
reset role;
update private.settings set value = '1000000' where key = 'limit_photo_per_day';

-- One cook cannot reach the cap for everyone: their share ends first, and others write on.
update private.settings set value = '3' where key = 'limit_account_writes_per_day';
update private.settings set value = (public.count_public_writes_today() + 4)::text where key = 'limit_public_writes_per_day';
delete from private.write_ledger where user_id = 'd2000000-0000-4000-8000-00000000000d';
set local role authenticated;
set local request.jwt.claims to '{"sub":"d2000000-0000-4000-8000-00000000000d","role":"authenticated","session_id":"d7000000-0000-4000-8000-00000000000d"}';
select throws_ok(
  $$ insert into public.cook_logs (recipe_id, rating) select 'doner', 5 from generate_series(1, 4) $$,
  'PT429', 'You''ve reached today''s limit for your account. Try again tomorrow.',
  'a cook''s flood stops at their own share'
);
select lives_ok($$ insert into public.cook_logs (recipe_id, rating) values ('doner', 5) $$, 'the cook writes within the share');
set local request.jwt.claims to '{"sub":"d1000000-0000-4000-8000-00000000000d","role":"authenticated","session_id":"d6000000-0000-4000-8000-00000000000d"}';
select lives_ok($$ insert into public.cook_logs (recipe_id, rating) values ('doner', 5) $$, 'another cook still logs');
reset role;

-- The cap for everyone: a trip-wire for logs, suggestions and photos, never for starting a cook.
update private.settings set value = '1000000' where key = 'limit_account_writes_per_day';
update private.settings set value = public.count_public_writes_today()::text where key = 'limit_public_writes_per_day';
set local role authenticated;
set local request.jwt.claims to '{"sub":"d1000000-0000-4000-8000-00000000000d","role":"authenticated","session_id":"d6000000-0000-4000-8000-00000000000d"}';
select throws_ok(
  $$ insert into public.suggestions (issue_number) values (9) $$,
  'PT503', 'sudo.food is taking a breather. Try again tomorrow.',
  'a write past the cap for everyone is refused'
);
reset role;
set local role service_role;
select lives_ok(
  $$ insert into public.cook_sessions (code, user_id, recipe_id, serves, state, step)
     values ('salmon-dydddd', 'd1000000-0000-4000-8000-00000000000d', 'salmon', 2, 'cooking', 1) $$,
  'a cook still starts past that cap'
);
reset role;
update private.settings set value = '1000000' where key = 'limit_public_writes_per_day';

-- Reports have a pool of their own: a flood of them never stops cooking.
set local role service_role;
insert into public.reports (log_id, reason)
  select id, 'flood' from public.cook_logs where user_id = 'd0000000-0000-4000-8000-00000000000d' limit 1;
reset role;
update private.settings set value = (select count(*) from private.write_ledger where kind = 'report' and at >= private.since_midnight())::text
  where key = 'limit_reports_per_day';
set local role service_role;
select throws_ok(
  $$ insert into public.reports (log_id, reason) select id, 'spam' from public.cook_logs where user_id = 'd0000000-0000-4000-8000-00000000000d' limit 1 $$,
  'PT503', 'sudo.food is taking a breather. Try again tomorrow.',
  'a report past the day''s reports is refused'
);
reset role;
set local role authenticated;
set local request.jwt.claims to '{"sub":"d1000000-0000-4000-8000-00000000000d","role":"authenticated","session_id":"d6000000-0000-4000-8000-00000000000d"}';
select lives_ok($$ insert into public.cook_logs (recipe_id, rating) values ('doner', 4) $$, 'a report flood does not stop logging');
reset role;

-- A soft-deleted log still counts against the cook's share of the day.
update private.settings set value = '1000000' where key = 'limit_reports_per_day';
delete from private.write_ledger where user_id = 'd1000000-0000-4000-8000-00000000000d';
update private.settings set value = '2' where key = 'limit_account_writes_per_day';
update private.settings set value = '2' where key = 'limit_log_edit_per_day';
set local role authenticated;
set local request.jwt.claims to '{"sub":"d1000000-0000-4000-8000-00000000000d","role":"authenticated","session_id":"d6000000-0000-4000-8000-00000000000d"}';
insert into public.cook_logs (recipe_id, rating, client_ref) values ('doner', 4, 'gone');
update public.cook_logs set deleted_at = now() where client_ref = 'gone';
select lives_ok($$ insert into public.cook_logs (recipe_id, rating, client_ref) values ('doner', 4, 'kept2') $$, 'a second log of the day');
select throws_ok(
  $$ insert into public.cook_logs (recipe_id, rating) values ('doner', 4) $$,
  'PT429', 'You''ve reached today''s limit for your account. Try again tomorrow.',
  'the deleted log still counts, so a third is refused'
);

-- Edits have pools of their own: a cook's log edits and handle changes of the day.
select lives_ok(
  $$ update public.cook_logs set notes = 'edited' where client_ref = 'kept2' $$,
  'a log edit within the day''s edits'
);
select throws_ok(
  $$ update public.cook_logs set rating = 1 where client_ref = 'kept2' $$,
  'PT429', 'You''ve reached today''s limit for your account. Try again tomorrow.',
  'a log edit past the day''s edits is refused (the soft delete was one)'
);
reset role;
set local role service_role;
select lives_ok(
  $$ update public.cook_logs set hidden = true where user_id = 'd1000000-0000-4000-8000-00000000000d' and client_ref = 'gone' $$,
  'the owner''s moderation is not a cook''s edit'
);
reset role;
update private.settings set value = '1' where key = 'limit_handle_per_day';
set local role authenticated;
set local request.jwt.claims to '{"sub":"d1000000-0000-4000-8000-00000000000d","role":"authenticated","session_id":"d6000000-0000-4000-8000-00000000000d"}';
select lives_ok($$ update public.profiles set handle = 'pgtap_d1_new' $$, 'one handle change a day');
select throws_ok(
  $$ update public.profiles set handle = 'pgtap_d1_again' $$,
  'PT429', 'You''ve reached today''s limit for your account. Try again tomorrow.',
  'a second handle change of the day is refused'
);
reset role;

-- A limit that is not set refuses the write; it is never skipped.
delete from private.settings where key = 'limit_cook_session_per_hour';
set local role service_role;
select throws_ok(
  $$ insert into public.cook_sessions (code, user_id, recipe_id, serves, state, step)
     values ('salmon-dxdddd', 'd1000000-0000-4000-8000-00000000000d', 'salmon', 2, 'cooking', 1) $$,
  'PT500', 'The rate limit limit_cook_session_per_hour is not set in private.settings.',
  'a missing limit refuses the write'
);
reset role;

select ok(has_function_privilege('service_role', 'public.upload_refusal(uuid, integer)', 'EXECUTE'), 'the service role checks uploads');
select ok(not has_function_privilege('authenticated', 'public.upload_refusal(uuid, integer)', 'EXECUTE'), 'a cook cannot');
select ok(not has_function_privilege('anon', 'public.upload_refusal(uuid, integer)', 'EXECUTE'), 'anon cannot');

select * from finish();
rollback;
