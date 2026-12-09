-- Suggestions: the Worker records one only after its GitHub issue opens. Before it opens the issue,
-- the cook claims one of their writes, which the limits check at once, so a cook past a limit never
-- reaches GitHub; a failed issue gives the claim back.
begin;
create extension if not exists pgtap with schema extensions;

select plan(16);

-- Test-only: the signed-in cook's writes of one kind since a time, read from the ledger (the
-- function count_my_writes did this until migration 0011 dropped it; the database enforces limits).
create function pg_temp.my_writes(write_kind text, since timestamptz) returns integer
language sql stable security definer set search_path = '' as $$
  select count(*)::integer from private.write_ledger l where l.user_id = auth.uid() and l.kind = write_kind and l.at >= since
$$;
grant execute on function pg_temp.my_writes(text, timestamptz) to authenticated;


insert into auth.users (id, instance_id, aud, role, email) values
  ('e0000000-0000-4000-8000-00000000000e', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-e@example.test');
insert into auth.sessions (id, user_id) values
  ('e5000000-0000-4000-8000-00000000000e', 'e0000000-0000-4000-8000-00000000000e');
update private.settings set value = '2' where key = 'limit_suggestion_per_hour';
update private.settings set value = '1000000'
  where key in ('limit_account_writes_per_day', 'limit_public_writes_per_day');

set local role authenticated;
set local request.jwt.claims to '{"sub":"e0000000-0000-4000-8000-00000000000e","role":"authenticated","session_id":"e5000000-0000-4000-8000-00000000000e"}';
select throws_ok(
  $$ insert into public.suggestions (issue_number) values (1) $$,
  '42501', null, 'a cook cannot record a suggestion straight at the database'
);
select throws_ok(
  $$ insert into public.suggestions (user_id, issue_number) values ('e0000000-0000-4000-8000-00000000000e', 1) $$,
  '42501', null, 'not even naming themselves'
);
select ok(not has_table_privilege('authenticated', 'public.suggestions', 'INSERT'), 'cooks hold no INSERT on suggestions');

select lives_ok($$ select public.claim_suggestion() $$, 'a cook claims a suggestion');
select is(
  pg_get_function_result('public.claim_suggestion()'::regprocedure), 'void',
  'a claim answers nothing, so no ledger id tells a cook how many writes the site makes'
);
select is(pg_temp.my_writes('suggestion', now() - interval '1 hour'), 1, 'the claim counts at once');
select lives_ok($$ select public.claim_suggestion() $$, 'a second claim in the hour');
select throws_ok(
  $$ select public.claim_suggestion() $$,
  'PT429', 'You''ve sent 2 suggestions in the last hour. Try again in 60 minutes.',
  'a claim past the limit is refused in the limit''s words'
);
select throws_ok($$ select public.release_suggestion('e0000000-0000-4000-8000-00000000000e') $$, '42501', null, 'a cook cannot give a claim back');

set local request.jwt.claims to '{"sub":"e0000000-0000-4000-8000-00000000000e","role":"authenticated","session_id":"e9000000-0000-4000-8000-00000000000e"}';
select throws_ok($$ select public.claim_suggestion() $$, '42501', null, 'a signed-out session cannot claim');
set local role anon;
select throws_ok($$ select public.claim_suggestion() $$, '42501', null, 'anon cannot claim');
reset role;

-- The Worker, after GitHub refused the issue: the claim is given back.
update private.settings set value = '3' where key = 'limit_suggestion_per_hour';
set local role authenticated;
set local request.jwt.claims to '{"sub":"e0000000-0000-4000-8000-00000000000e","role":"authenticated","session_id":"e5000000-0000-4000-8000-00000000000e"}';
select public.claim_suggestion() as claimed \gset
reset role;
-- A later write of another kind, which giving a claim back must leave alone.
insert into private.write_ledger (user_id, kind) values ('e0000000-0000-4000-8000-00000000000e', 'cook_log') returning id as other \gset
set local role service_role;
select lives_ok($$ select public.release_suggestion('e0000000-0000-4000-8000-00000000000e') $$, 'the service role gives the cook''s newest claim back');
reset role;
select is(
  (select count(*)::int from private.write_ledger where user_id = 'e0000000-0000-4000-8000-00000000000e' and kind = 'suggestion'),
  2, 'a given-back claim no longer counts'
);
select is(
  (select count(*)::int from private.write_ledger where id = :other), 1, 'giving back is for suggestion claims only'
);

-- The Worker, after the issue opened: the row is recorded, and the claim already counted it.
set local role service_role;
select lives_ok(
  $$ insert into public.suggestions (user_id, issue_number) values ('e0000000-0000-4000-8000-00000000000e', 7) $$,
  'the service role records the suggestion'
);
reset role;
select is(
  (select count(*)::int from private.write_ledger where user_id = 'e0000000-0000-4000-8000-00000000000e' and kind = 'suggestion'),
  2, 'recording the issue does not count the suggestion twice'
);

select * from finish();
rollback;
