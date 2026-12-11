-- The owner lookup and the activity record: an empty address is nobody's, no API role reaches the
-- record, the record holds only the columns the owner reads, and an account writes at most its daily
-- cap of rows.
begin;
create extension if not exists pgtap with schema extensions;

select plan(13);

insert into auth.users (id, instance_id, aud, role, email) values
  ('f0000000-0000-4000-8000-00000000000f', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-owner@example.test'),
  ('f0000000-0000-4000-8000-0000000000f0', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '');

select is(private.owner_id('PGTAP-Owner@example.test'), 'f0000000-0000-4000-8000-00000000000f'::uuid, 'the owner is found by address, ignoring ASCII case');
select is(private.owner_id(''), null, 'an empty address is nobody''s, though an account has an empty email');
select is(private.owner_id(null), null, 'a null address is nobody''s');

select columns_are('private', 'mcp_activity', array['id', 'user_id', 'tool', 'at', 'outcome', 'code', 'ms', 'era', 'client'], 'the record holds no argument, token or email column');

select public.record_mcp_activity('f0000000-0000-4000-8000-00000000000f', 'put_cook', 'ok', null, 12, 'modern', repeat('c', 64));
select throws_ok(
  $$ select public.record_mcp_activity('f0000000-0000-4000-8000-00000000000f', 'put_cook', 'ok', null, 12, 'modern', repeat('c', 65)) $$,
  '23514', null, 'a client name past 64 characters is refused'
);
select throws_ok(
  $$ select public.record_mcp_activity('f0000000-0000-4000-8000-00000000000f', 'put_cook', 'fine', null, 12, 'modern', null) $$,
  '23514', null, 'an outcome the record does not know is refused'
);

select is(private.setting('limit_mcp_activity_per_day'), 2000, 'an account writes at most 2,000 activity rows a day');

-- An account one row under a cap of 3 writes one more, and past the cap no row, without an error.
update private.settings set value = '3' where key = 'limit_mcp_activity_per_day';
select public.record_mcp_activity('f0000000-0000-4000-8000-00000000000f', 'me', 'ok', null, 1, 'modern', null);
select is((select count(*)::int from private.mcp_activity where user_id = 'f0000000-0000-4000-8000-00000000000f'), 2, 'the account has two rows today');
select lives_ok(
  $$ select public.record_mcp_activity('f0000000-0000-4000-8000-00000000000f', 'me', 'ok', null, 1, 'modern', null) from generate_series(1, 5) $$,
  'a call past the cap still answers'
);
select is((select count(*)::int from private.mcp_activity where user_id = 'f0000000-0000-4000-8000-00000000000f'), 3, 'the rows stop at the cap');

select is((select relrowsecurity from pg_class where oid = 'private.mcp_activity'::regclass), true, 'row-level security is on, with no policy');

set local role authenticated;
select throws_ok($$ select * from private.mcp_activity $$, '42501', null, 'a signed-in role cannot read the record');
select throws_ok($$ select * from public.admin_activity $$, '42501', null, 'a signed-in role cannot read the owner''s view');
reset role;

select * from finish();
rollback;
