-- Hostile tests: one cook against another, strangers against everyone.
-- Each test runs in this transaction and is rolled back at the end.
begin;
create extension if not exists pgtap with schema extensions;

select plan(49);

-- Fixtures (as the table owner): three cooks, A and B with handles, C without.
insert into auth.users (id, instance_id, aud, role, email) values
  ('a0000000-0000-4000-8000-00000000000a', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-a@example.test'),
  ('b0000000-0000-4000-8000-00000000000b', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-b@example.test'),
  ('c0000000-0000-4000-8000-00000000000c', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-c@example.test');

-- Their live sessions; each claim below names one (migration 0003 refuses tokens without).
insert into auth.sessions (id, user_id) values
  ('a5000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-00000000000a'),
  ('b5000000-0000-4000-8000-00000000000b', 'b0000000-0000-4000-8000-00000000000b'),
  ('c5000000-0000-4000-8000-00000000000c', 'c0000000-0000-4000-8000-00000000000c');

insert into public.profiles (user_id, handle) values
  ('a0000000-0000-4000-8000-00000000000a', 'pgtap_a'),
  ('b0000000-0000-4000-8000-00000000000b', 'pgtap_b');

-- A probe that, run as a given role, names every relation or no-argument function
-- that role can read whose output contains the needle.
create schema probe;
create function probe.leaks(needle text) returns setof text
language plpgsql as $$
declare
  r record;
  hit boolean;
begin
  for r in
    select c.oid::regclass::text as name
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in ('public', 'graphql_public')
      and c.relkind in ('r', 'p', 'v', 'm', 'f')
      and has_table_privilege(c.oid, 'SELECT')
  loop
    execute format('select exists (select 1 from %s t where t::text ilike %L)', r.name, '%' || needle || '%') into hit;
    if hit then return next r.name; end if;
  end loop;
  for r in
    select p.oid::regproc::text as name
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'graphql_public')
      and p.prokind = 'f'
      and p.pronargs = p.pronargdefaults
      and p.prorettype not in ('trigger'::regtype, 'void'::regtype, 'event_trigger'::regtype)
      and has_function_privilege(p.oid, 'EXECUTE')
  loop
    execute format('select coalesce((select string_agg(t::text, %L) from %s() t), %L) ilike %L', ' ', r.name, '', '%' || needle || '%') into hit;
    if hit then return next r.name || '()'; end if;
  end loop;
end $$;
grant usage on schema probe to anon, authenticated;
grant execute on function probe.leaks(text) to anon, authenticated;

-- Shape
select has_table('public', 'profiles', 'profiles exists');
select has_table('public', 'signin_failures', 'signin_failures exists');
select is(
  (select count(*)::int from pg_tables where schemaname = 'public' and not rowsecurity),
  0,
  'every public table has row-level security on'
);

-- The old cook model is gone (migration 0012)
select hasnt_table('public', 'cook_sessions', 'cook_sessions is gone');
select hasnt_table('public', 'cook_logs', 'cook_logs is gone');
select hasnt_column('public', 'reports', 'log_id', 'the old reports of cook logs are gone');
select hasnt_table('public', 'suggestions', 'suggestions is gone');
select hasnt_view('public', 'public_cook_logs', 'public_cook_logs is gone');
select hasnt_function('public', 'claim_suggestion', 'claim_suggestion is gone');
select hasnt_function('public', 'upload_refusal', array['uuid', 'integer'], 'upload_refusal is gone');
select hasnt_function('public', 'moderation_queue', array['integer'], 'moderation_queue is gone');

-- Which columns a cook may set: only a handle
create function probe.cols(rel regclass, priv text) returns setof text language sql as $$
  select attname::text from pg_attribute
  where attrelid = rel and attnum > 0 and not attisdropped
    and has_column_privilege('authenticated', rel, attnum, priv)
  order by 1
$$;
select results_eq($$ select probe.cols('public.profiles', 'INSERT') $$, $$ values ('handle') $$, 'cooks insert only a handle');
select results_eq($$ select probe.cols('public.profiles', 'UPDATE') $$, $$ values ('handle') $$, 'cooks update only a handle');
select ok(not has_table_privilege('authenticated', 'public.profiles', 'DELETE'), 'cooks never delete profiles');

set local role anon;
set local request.jwt.claims to '{"role":"anon"}';
select throws_ok($$ select 1 from public.profiles $$, '42501', null, 'anon cannot read profiles');
select throws_ok($$ select 1 from public.signin_failures $$, '42501', null, 'anon cannot read sign-in failures');

-- An insert with no authenticated user fails
set local role authenticated;
set local request.jwt.claims to '{"role":"authenticated"}';
select throws_ok($$ insert into public.profiles (handle) values ('nobody') $$, null, null, 'an authenticated role with no user cannot take a handle');

-- No email anywhere anon or a cook can read
set local role anon;
set local request.jwt.claims to '{"role":"anon"}';
select is_empty($$ select * from probe.leaks('@example.test') $$, 'nothing anon can read returns an email');
set local role authenticated;
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';
select is_empty($$ select * from probe.leaks('@example.test') $$, 'nothing cook A can read returns an email, not even A''s own');
reset role;
select is_empty(
  $$ select c.table_name || '.' || c.column_name from information_schema.columns c
     where c.table_schema in ('public', 'graphql_public') and c.column_name ilike '%email%'
       and (has_table_privilege('anon', format('%I.%I', c.table_schema, c.table_name), 'SELECT')
         or has_table_privilege('authenticated', format('%I.%I', c.table_schema, c.table_name), 'SELECT')) $$,
  'no readable column is named like email'
);

-- Handles: 3 to 30 of [a-z0-9_-], unique whatever the case
set local role authenticated;
set local request.jwt.claims to '{"sub":"c0000000-0000-4000-8000-00000000000c","role":"authenticated","session_id":"c5000000-0000-4000-8000-00000000000c"}';
select throws_ok($$ insert into public.profiles (handle) values ('ab') $$, '23514', null, 'a 2-character handle is refused');
select throws_ok($$ insert into public.profiles (handle) values (repeat('a', 31)) $$, '23514', null, 'a 31-character handle is refused');
select throws_ok($$ insert into public.profiles (handle) values ('cook c') $$, '23514', null, 'a handle with a space is refused');
select throws_ok($$ insert into public.profiles (handle) values ('cook.c') $$, '23514', null, 'a handle with a dot is refused');
select throws_ok($$ insert into public.profiles (handle) values ('PGTAP_A') $$, null, null, 'a handle taken in another case is refused');
select throws_ok($$ insert into public.profiles (handle) values ('pgtap_a') $$, '23505', null, 'a taken handle is refused');
select throws_ok(
  $$ insert into public.profiles (user_id, handle) values ('b0000000-0000-4000-8000-00000000000b', 'pgtap-b2') $$,
  '42501', null, 'C cannot take a handle for B'
);
select lives_ok($$ insert into public.profiles (handle) values ('pgtap-c_3') $$, 'C takes a valid handle');
select lives_ok($$ update public.profiles set handle = 'stolen' where user_id = 'a0000000-0000-4000-8000-00000000000a' $$, 'C''s rename of A''s handle runs');
reset role;
select is((select handle from public.profiles where user_id = 'a0000000-0000-4000-8000-00000000000a'), 'pgtap_a', 'A''s handle is unchanged');

-- The access-token hook: OAuth clients get the configured resource as audience
insert into private.settings (key, value) values ('mcp_resource', 'https://resource.example.test/mcp')
  on conflict (key) do update set value = excluded.value;
select is(
  private.custom_access_token_hook(jsonb_build_object(
    'user_id', 'a0000000-0000-4000-8000-00000000000a',
    'authentication_method', 'oauth_provider/authorization_code',
    'claims', jsonb_build_object('aud', 'authenticated', 'role', 'authenticated', 'sub', 'a0000000-0000-4000-8000-00000000000a', 'client_id', 'client-1')
  )) -> 'claims' ->> 'aud',
  'https://resource.example.test/mcp',
  'an OAuth client''s token gets the configured resource as audience'
);
select is(
  private.custom_access_token_hook(jsonb_build_object(
    'user_id', 'a0000000-0000-4000-8000-00000000000a',
    'client_id', 'client-1',
    'claims', jsonb_build_object('aud', 'authenticated', 'role', 'authenticated', 'sub', 'a0000000-0000-4000-8000-00000000000a')
  )) -> 'claims' ->> 'aud',
  'https://resource.example.test/mcp',
  'a client_id beside the claims also counts as an OAuth client'
);
-- MCP on a host of its own (Task 20a): the resource is the bare origin, taken as it is set.
update private.settings set value = 'https://mcp.sudo.food' where key = 'mcp_resource';
select is(
  private.custom_access_token_hook(jsonb_build_object(
    'user_id', 'a0000000-0000-4000-8000-00000000000a',
    'client_id', 'client-1',
    'claims', jsonb_build_object('aud', 'authenticated', 'role', 'authenticated', 'sub', 'a0000000-0000-4000-8000-00000000000a')
  )) -> 'claims' ->> 'aud',
  'https://mcp.sudo.food',
  'an OAuth client''s token names the MCP host itself when MCP has its own host'
);
select is(
  private.custom_access_token_hook(jsonb_build_object(
    'user_id', 'a0000000-0000-4000-8000-00000000000a',
    'authentication_method', 'otp',
    'claims', jsonb_build_object('aud', 'authenticated', 'role', 'authenticated', 'sub', 'a0000000-0000-4000-8000-00000000000a')
  )) -> 'claims' ->> 'aud',
  'authenticated',
  'a first-party session keeps its audience'
);
delete from private.settings where key = 'mcp_resource';
select ok(
  private.custom_access_token_hook(jsonb_build_object(
    'user_id', 'a0000000-0000-4000-8000-00000000000a',
    'claims', jsonb_build_object('aud', 'authenticated', 'client_id', 'client-1')
  )) ? 'error',
  'with no resource configured, an OAuth token is refused, not issued with the default audience'
);
select ok(has_function_privilege('supabase_auth_admin', 'private.custom_access_token_hook(jsonb)', 'EXECUTE'), 'Supabase Auth runs the hook');
select ok(has_table_privilege('supabase_auth_admin', 'private.settings', 'SELECT'), 'Supabase Auth reads the settings');
select ok(not has_function_privilege('anon', 'private.custom_access_token_hook(jsonb)', 'EXECUTE'), 'anon cannot run the hook');
select ok(not has_function_privilege('authenticated', 'private.custom_access_token_hook(jsonb)', 'EXECUTE'), 'a cook cannot run the hook');

-- The write ledger: a cook or a stranger can neither read it nor change it
set local role authenticated;
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';
select throws_ok($$ select 1 from private.write_ledger $$, '42501', null, 'a cook cannot read the ledger');
select throws_ok($$ insert into private.write_ledger (user_id, kind) values (null, 'handle') $$, '42501', null, 'a cook cannot write the ledger');
select throws_ok($$ delete from private.write_ledger $$, '42501', null, 'a cook cannot delete from the ledger');
set local role anon;
select throws_ok($$ delete from private.write_ledger $$, '42501', null, 'anon cannot delete from the ledger');
reset role;

-- The upkeep is the cron's alone (the service role)
set local role anon;
set local request.jwt.claims to '{"role":"anon"}';
select throws_ok($$ select public.upkeep(40) $$, '42501', null, 'anon cannot run the upkeep');
set local role authenticated;
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';
select throws_ok($$ select public.upkeep(40) $$, '42501', null, 'a cook cannot run the upkeep');
reset role;

select hasnt_function('public', 'count_my_writes', array['text', 'timestamp with time zone'], 'count_my_writes is gone: the database enforces write limits itself');
select ok(has_function_privilege('service_role', 'public.count_public_writes_today()', 'EXECUTE'), 'the service role counts public writes');
select ok(not has_function_privilege('authenticated', 'public.count_public_writes_today()', 'EXECUTE'), 'a cook cannot count public writes');
select ok(not has_function_privilege('anon', 'public.count_public_writes_today()', 'EXECUTE'), 'anon cannot count public writes');

select * from finish();
rollback;
