-- Hostile tests: one cook against another, strangers against everyone.
-- Each test runs in this transaction and is rolled back at the end.
begin;
create extension if not exists pgtap with schema extensions;

select plan(118);

-- Test-only: the signed-in cook's writes of one kind since a time, read from the ledger (the
-- function count_my_writes did this until migration 0011 dropped it; the database enforces limits).
create function pg_temp.my_writes(write_kind text, since timestamptz) returns integer
language sql stable security definer set search_path = '' as $$
  select count(*)::integer from private.write_ledger l where l.user_id = auth.uid() and l.kind = write_kind and l.at >= since
$$;
grant execute on function pg_temp.my_writes(text, timestamptz) to authenticated;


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

insert into public.cook_sessions (code, user_id, recipe_id, serves, state, step) values
  ('porchetta-aaaaaa', 'a0000000-0000-4000-8000-00000000000a', 'porchetta', 4, 'finished', 1),
  ('carbonara-bbbbbb', 'b0000000-0000-4000-8000-00000000000b', 'carbonara', 2, 'cooking', 1);

insert into public.cook_logs (id, user_id, recipe_id, rating, notes, hidden) values
  ('10000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-00000000000a', 'porchetta', 5, 'crisp skin', false),
  ('10000000-0000-4000-8000-00000000000b', 'b0000000-0000-4000-8000-00000000000b', 'carbonara', 4, 'silky', false),
  ('10000000-0000-4000-8000-0000000000bb', 'b0000000-0000-4000-8000-00000000000b', 'carbonara', 1, 'buy cheap pills', true);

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
select has_table('public', 'cook_sessions', 'cook_sessions exists');
select has_table('public', 'cook_logs', 'cook_logs exists');
select has_table('public', 'reports', 'reports exists');
select has_table('public', 'signin_failures', 'signin_failures exists');
select has_table('public', 'suggestions', 'suggestions exists');
select has_view('public', 'public_cook_logs', 'public_cook_logs exists');
select col_is_unique('public', 'cook_logs', array['user_id', 'client_ref'], 'a cook''s client_ref is unique');
select has_index('public', 'cook_logs', 'cook_logs_recipe_created_idx', array['recipe_id', 'created_at'], 'logs are indexed by recipe, newest first');
select is(
  (select count(*)::int from pg_tables where schemaname = 'public' and not rowsecurity),
  0,
  'every public table has row-level security on'
);

-- Which columns a cook may set: never ids, owners, dates, hidden or photo_key
create function probe.cols(rel regclass, priv text) returns setof text language sql as $$
  select attname::text from pg_attribute
  where attrelid = rel and attnum > 0 and not attisdropped
    and has_column_privilege('authenticated', rel, attnum, priv)
  order by 1
$$;
select results_eq($$ select probe.cols('public.cook_logs', 'INSERT') $$,
  $$ values ('changes'), ('client_ref'), ('notes'), ('rating'), ('recipe_id'), ('session_code') $$, 'cooks insert only these log columns');
select results_eq($$ select probe.cols('public.cook_logs', 'UPDATE') $$,
  $$ values ('changes'), ('deleted_at'), ('notes'), ('rating') $$, 'cooks update only these log columns');
select is_empty($$ select probe.cols('public.cook_sessions', 'INSERT') $$, 'cooks insert no session column: the Worker starts sessions');
select is_empty($$ select probe.cols('public.cook_sessions', 'UPDATE') $$, 'cooks update no session column: the Worker moves them');
select results_eq($$ select probe.cols('public.profiles', 'INSERT') $$, $$ values ('handle') $$, 'cooks insert only a handle');
select results_eq($$ select probe.cols('public.profiles', 'UPDATE') $$, $$ values ('handle') $$, 'cooks update only a handle');
select ok(not has_table_privilege('authenticated', 'public.cook_logs', 'DELETE'), 'cooks never hard-delete logs');
select ok(not has_table_privilege('authenticated', 'public.cook_sessions', 'DELETE'), 'cooks never delete sessions');
select ok(not has_table_privilege('authenticated', 'public.profiles', 'DELETE'), 'cooks never delete profiles');

-- Cook A against cook B's sessions
set local role authenticated;
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';

select results_eq($$ select code from public.cook_sessions $$, $$ values ('porchetta-aaaaaa') $$, 'A sees only A''s sessions');
select throws_ok($$ update public.cook_sessions set step = 9 where code = 'carbonara-bbbbbb' $$, '42501', null, 'A cannot update B''s session');
select throws_ok($$ delete from public.cook_sessions where code = 'carbonara-bbbbbb' $$, '42501', null, 'A cannot delete B''s session');
select throws_ok(
  $$ insert into public.cook_sessions (code, user_id, recipe_id, serves, state, step) values ('salmon-cccccc', 'b0000000-0000-4000-8000-00000000000b', 'salmon', 2, 'cooking', 1) $$,
  '42501', null, 'A cannot start a session as B'
);
select throws_ok(
  $$ insert into public.cook_sessions (code, recipe_id, serves, state, step) values ('salmon-dddddd', 'salmon', 2, 'cooking', 1) $$,
  '42501', null, 'A cannot start a session of A''s own straight at the database'
);

reset role;
-- As the Worker does, through the service role.
insert into public.cook_sessions (code, user_id, recipe_id, serves, state, step) values
  ('salmon-dddddd', 'a0000000-0000-4000-8000-00000000000a', 'salmon', 2, 'cooking', 1);
select is((select step from public.cook_sessions where code = 'carbonara-bbbbbb'), 1, 'B''s session step is unchanged');
select is((select count(*)::int from public.cook_sessions where code = 'carbonara-bbbbbb'), 1, 'B''s session still exists');
select is((select user_id from public.cook_sessions where code = 'salmon-dddddd'), 'a0000000-0000-4000-8000-00000000000a'::uuid, 'the Worker''s session belongs to the cook it names');

-- Cook A against cook B's logs
set local role authenticated;
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';

select lives_ok($$ update public.cook_logs set notes = 'pwned' where id = '10000000-0000-4000-8000-00000000000b' $$, 'A''s update of B''s log runs');
select lives_ok($$ update public.cook_logs set deleted_at = now() where id = '10000000-0000-4000-8000-00000000000b' $$, 'A''s soft delete of B''s log runs');
select throws_ok($$ delete from public.cook_logs where id = '10000000-0000-4000-8000-00000000000b' $$, '42501', null, 'A cannot delete B''s log');
select throws_ok(
  $$ insert into public.cook_logs (user_id, recipe_id, rating) values ('b0000000-0000-4000-8000-00000000000b', 'carbonara', 1) $$,
  '42501', null, 'A cannot log a cook as B'
);
select throws_ok(
  $$ insert into public.cook_logs (session_code, recipe_id, rating) values ('carbonara-bbbbbb', 'carbonara', 1) $$,
  '42501', null, 'A cannot attach a log to B''s session'
);
select throws_ok(
  $$ insert into public.cook_logs (recipe_id, rating, hidden) values ('porchetta', 5, true) $$,
  '42501', null, 'a cook cannot set hidden'
);
select throws_ok(
  $$ update public.cook_logs set hidden = true where id = '10000000-0000-4000-8000-00000000000a' $$,
  '42501', null, 'a cook cannot hide or unhide a log'
);
select throws_ok(
  $$ update public.cook_logs set user_id = 'b0000000-0000-4000-8000-00000000000b' where id = '10000000-0000-4000-8000-00000000000a' $$,
  '42501', null, 'a cook cannot hand a log to someone else'
);
select lives_ok(
  $$ insert into public.cook_logs (session_code, recipe_id, rating, notes, client_ref) values ('porchetta-aaaaaa', 'porchetta', 4, 'again', 'ref-1') $$,
  'A logs a cook of A''s own'
);
select throws_ok(
  $$ insert into public.cook_logs (recipe_id, rating, client_ref) values ('porchetta', 4, 'ref-1') $$,
  '23505', null, 'the same client_ref twice is refused'
);
select throws_ok($$ insert into public.cook_logs (recipe_id, rating) values ('porchetta', 6) $$, '23514', null, 'rating above 5 is refused');
select throws_ok($$ insert into public.cook_logs (recipe_id, rating) values ('porchetta', 0) $$, '23514', null, 'rating below 1 is refused');
select throws_ok(
  $$ insert into public.cook_logs (recipe_id, rating, notes) values ('porchetta', 3, repeat('x', 2001)) $$,
  '23514', null, 'notes over 2,000 characters are refused'
);
select is_empty($$ select 1 from public.cook_logs where id = '10000000-0000-4000-8000-0000000000bb' $$, 'A cannot read B''s hidden log');
select is_empty($$ select 1 from public.cook_logs where user_id = 'b0000000-0000-4000-8000-00000000000b' $$, 'A cannot read B''s log rows directly');

reset role;
select is((select notes from public.cook_logs where id = '10000000-0000-4000-8000-00000000000b'), 'silky', 'B''s log notes are unchanged');
select is((select count(*)::int from public.cook_logs where id = '10000000-0000-4000-8000-00000000000b' and deleted_at is null), 1, 'B''s log still exists, not deleted');

-- Hidden logs: not even their own cook reads them
set local role authenticated;
set local request.jwt.claims to '{"sub":"b0000000-0000-4000-8000-00000000000b","role":"authenticated","session_id":"b5000000-0000-4000-8000-00000000000b"}';
select is_empty($$ select 1 from public.cook_logs where hidden $$, 'B cannot read B''s own hidden log');
select is_empty($$ select 1 from public.public_cook_logs where id = '10000000-0000-4000-8000-0000000000bb' $$, 'the public view leaves hidden logs out for B');

-- Anyone reads visible logs, with the handle
set local role anon;
set local request.jwt.claims to '{"role":"anon"}';
select results_eq(
  $$ select handle, recipe_id from public.public_cook_logs where id in ('10000000-0000-4000-8000-00000000000a', '10000000-0000-4000-8000-00000000000b', '10000000-0000-4000-8000-0000000000bb') order by handle $$,
  $$ values ('pgtap_a', 'porchetta'), ('pgtap_b', 'carbonara') $$,
  'anon reads visible logs with handles, and no hidden one'
);
select columns_are('public', 'public_cook_logs',
  array['id', 'handle', 'recipe_id', 'rating', 'notes', 'changes', 'photo_key', 'created_at'],
  'the public view carries no user id, client_ref, session or hidden flag');
select throws_ok($$ select 1 from public.cook_logs $$, '42501', null, 'anon cannot read the log table itself');
select throws_ok($$ select 1 from public.cook_sessions $$, '42501', null, 'anon cannot read sessions');
select throws_ok($$ select 1 from public.profiles $$, '42501', null, 'anon cannot read profiles');
select throws_ok($$ select 1 from public.reports $$, '42501', null, 'anon cannot read reports');
select throws_ok($$ select 1 from public.signin_failures $$, '42501', null, 'anon cannot read sign-in failures');

-- An insert with no authenticated user fails
select throws_ok($$ insert into public.cook_logs (recipe_id, rating) values ('porchetta', 5) $$, '42501', null, 'anon cannot log a cook');
select throws_ok($$ insert into public.reports (log_id, reason) values ('10000000-0000-4000-8000-00000000000a', 'spam') $$, '42501', null, 'anon cannot write a report directly');
set local role authenticated;
set local request.jwt.claims to '{"role":"authenticated"}';
select throws_ok($$ insert into public.cook_logs (recipe_id, rating) values ('porchetta', 5) $$, null, null, 'an authenticated role with no user cannot log a cook');
select throws_ok(
  $$ insert into public.cook_sessions (code, recipe_id, serves, state, step) values ('salmon-eeeeee', 'salmon', 2, 'cooking', 1) $$,
  null, null, 'an authenticated role with no user cannot start a session'
);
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

-- Moderation: a reported or hidden log is out of its cook's hands
insert into public.reports (log_id, reason) values ('10000000-0000-4000-8000-00000000000a', 'rude');
insert into public.cook_logs (id, user_id, recipe_id, rating, notes) values
  ('10000000-0000-4000-8000-0000000000a2', 'a0000000-0000-4000-8000-00000000000a', 'salmon', 2, 'too salty');
set local role authenticated;
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';
select lives_ok($$ update public.cook_logs set notes = 'nothing to see' where id = '10000000-0000-4000-8000-00000000000a' $$, 'A''s edit of A''s reported log runs');
select lives_ok($$ update public.cook_logs set deleted_at = now() where id = '10000000-0000-4000-8000-00000000000a' $$, 'A''s soft delete of A''s reported log runs');
select throws_ok($$ delete from public.cook_logs where id = '10000000-0000-4000-8000-00000000000a' $$, '42501', null, 'A cannot hard-delete A''s reported log');
select lives_ok($$ update public.cook_logs set deleted_at = now() where id = '10000000-0000-4000-8000-0000000000a2' $$, 'A soft-deletes an unreported log of A''s own');
select lives_ok($$ update public.cook_logs set deleted_at = null, notes = 'back' where id = '10000000-0000-4000-8000-0000000000a2' $$, 'A''s undelete runs');
select throws_ok($$ delete from public.cook_sessions where code = 'porchetta-aaaaaa' $$, '42501', null, 'A cannot delete A''s own session');
set local request.jwt.claims to '{"sub":"b0000000-0000-4000-8000-00000000000b","role":"authenticated","session_id":"b5000000-0000-4000-8000-00000000000b"}';
select lives_ok($$ update public.cook_logs set notes = 'innocent', deleted_at = now() where id = '10000000-0000-4000-8000-0000000000bb' $$, 'B''s edit of B''s hidden log runs');
reset role;
select is((select notes from public.cook_logs where id = '10000000-0000-4000-8000-00000000000a'), 'crisp skin', 'a reported log cannot be edited by its cook');
select is((select deleted_at from public.cook_logs where id = '10000000-0000-4000-8000-00000000000a'), null, 'a reported log cannot be deleted by its cook');
select isnt((select deleted_at from public.cook_logs where id = '10000000-0000-4000-8000-0000000000a2'), null, 'a soft-deleted log stays deleted');
select is((select notes from public.cook_logs where id = '10000000-0000-4000-8000-0000000000a2'), 'too salty', 'a soft-deleted log cannot be edited');
select is((select notes from public.cook_logs where id = '10000000-0000-4000-8000-0000000000bb'), 'buy cheap pills', 'a hidden log cannot be edited or deleted by its cook');
select is_empty($$ select 1 from public.public_cook_logs where id = '10000000-0000-4000-8000-0000000000a2' $$, 'a soft-deleted log leaves the public view');
select ok(
  (select confdeltype from pg_constraint where conrelid = 'public.reports'::regclass and contype = 'f') not in ('c', 'n', 'd'),
  'deleting a log never deletes or unlinks its reports'
);
set local role service_role;
select throws_ok($$ delete from public.cook_logs where id = '10000000-0000-4000-8000-00000000000a' $$, '23503', null, 'a reported log cannot be deleted while its reports exist');
reset role;

-- Suggestions are keyed per cook, so one cook cannot block another's issue number. The Worker
-- records them (supabase/tests/suggestions.sql); a cook records none, as themselves or as another.
insert into public.suggestions (user_id, issue_number) values ('a0000000-0000-4000-8000-00000000000a', 101);
set local role service_role;
select lives_ok(
  $$ insert into public.suggestions (user_id, issue_number) values ('b0000000-0000-4000-8000-00000000000b', 101) $$,
  'B''s issue 101 is recorded although A has a row for it'
);
set local role authenticated;
set local request.jwt.claims to '{"sub":"b0000000-0000-4000-8000-00000000000b","role":"authenticated","session_id":"b5000000-0000-4000-8000-00000000000b"}';
select throws_ok(
  $$ insert into public.suggestions (user_id, issue_number) values ('a0000000-0000-4000-8000-00000000000a', 103) $$,
  '42501', null, 'B cannot record a suggestion as A'
);
-- A's claim, which the count below sees (probe.leaks above, calling every function A may, claimed one too).
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';
select pg_temp.my_writes('suggestion', now() - interval '1 hour') as suggestions_before \gset
select public.claim_suggestion() as claimed \gset
reset role;
select col_is_pk('public', 'suggestions', array['user_id', 'issue_number'], 'suggestions are keyed by cook and issue');

-- The write ledger: deleting rows never lowers a count
-- The write ledger: deleting rows never lowers a count
set local role service_role;
select public.count_public_writes_today() as public_before \gset
set local role authenticated;
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';
select pg_temp.my_writes('cook_log', now() - interval '1 hour') as logs_before \gset
select pg_temp.my_writes('cook_session', now() - interval '1 hour') as sessions_before \gset
insert into public.cook_logs (recipe_id, rating, client_ref) values ('doner', 3, 'bulk-1'), ('doner', 3, 'bulk-2'), ('doner', 3, 'bulk-3');
update public.cook_logs set deleted_at = now() where client_ref like 'bulk-%';
select is(pg_temp.my_writes('cook_log', now() - interval '1 hour'), :logs_before + 3, 'soft-deleted logs still count');
select throws_ok($$ select 1 from private.write_ledger $$, '42501', null, 'a cook cannot read the ledger');
select throws_ok($$ insert into private.write_ledger (user_id, kind) values (null, 'cook_log') $$, '42501', null, 'a cook cannot write the ledger');
select throws_ok($$ delete from private.write_ledger $$, '42501', null, 'a cook cannot delete from the ledger');
set local role anon;
select throws_ok($$ delete from private.write_ledger $$, '42501', null, 'anon cannot delete from the ledger');
reset role;
delete from public.cook_logs where client_ref like 'bulk-%' and user_id = 'a0000000-0000-4000-8000-00000000000a';
delete from public.cook_sessions where code = 'salmon-dddddd';
set local role authenticated;
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';
select is(pg_temp.my_writes('cook_log', now() - interval '1 hour'), :logs_before + 3, 'hard-deleted logs still count');
select is(pg_temp.my_writes('cook_session', now() - interval '1 hour'), :sessions_before, 'a deleted session still counts');
set local role service_role;
select is(public.count_public_writes_today(), :public_before + 3, 'deleted rows still count against the daily cap');
reset role;

-- Write counts for rate limits
insert into public.cook_logs (user_id, recipe_id, rating, created_at) values
  ('a0000000-0000-4000-8000-00000000000a', 'porchetta', 3, now() - interval '2 hours');

set local role authenticated;
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';
-- A: fixture, 'again', 'too salty' and three bulk logs in the last hour; the 2-hour-old one is outside.
select is(pg_temp.my_writes('cook_log', now() - interval '1 hour'), 6, 'the ledger counts A''s logs in the window');
select is(pg_temp.my_writes('cook_log', now() - interval '3 hours'), 7, 'count_my_writes widens with the window');
select is(pg_temp.my_writes('suggestion', now() - interval '1 hour'), :suggestions_before + 1, 'the ledger counts suggestions');
select is(pg_temp.my_writes('cook_session', now() - interval '1 hour'), 2, 'the ledger counts sessions');
select is_empty($$ select 1 from public.suggestions where user_id <> 'a0000000-0000-4000-8000-00000000000a' $$, 'A reads only A''s suggestions');
set local request.jwt.claims to '{"sub":"b0000000-0000-4000-8000-00000000000b","role":"authenticated","session_id":"b5000000-0000-4000-8000-00000000000b"}';
select is(pg_temp.my_writes('cook_log', now() - interval '1 hour'), 2, 'a hidden log still counts against its cook');
reset role;

select hasnt_function('public', 'count_my_writes', array['text', 'timestamp with time zone'], 'count_my_writes is gone: the database enforces write limits itself');
select ok(has_function_privilege('service_role', 'public.count_public_writes_today()', 'EXECUTE'), 'the service role counts public writes');
select ok(not has_function_privilege('authenticated', 'public.count_public_writes_today()', 'EXECUTE'), 'a cook cannot count public writes');
select ok(not has_function_privilege('anon', 'public.count_public_writes_today()', 'EXECUTE'), 'anon cannot count public writes');

set local role service_role;
create temp table before_count as select public.count_public_writes_today() as n;
insert into public.cook_logs (user_id, recipe_id, rating) values ('a0000000-0000-4000-8000-00000000000a', 'salmon', 4);
insert into public.cook_logs (user_id, recipe_id, rating, created_at) values ('a0000000-0000-4000-8000-00000000000a', 'salmon', 4, now() - interval '1 day');
insert into public.reports (log_id, reason) values ('10000000-0000-4000-8000-00000000000a', 'spam');
insert into public.cook_sessions (code, user_id, recipe_id, serves, state, step) values ('doner-ffffff', 'b0000000-0000-4000-8000-00000000000b', 'doner', 2, 'cooking', 1);
set local role authenticated;
set local request.jwt.claims to '{"sub":"b0000000-0000-4000-8000-00000000000b","role":"authenticated","session_id":"b5000000-0000-4000-8000-00000000000b"}';
select public.claim_suggestion() as claimed \gset
set local role service_role;
select is(public.count_public_writes_today() - (select n from before_count), 2, 'count_public_writes_today counts today''s logs and suggestions; reports and started cooks have pools of their own');
select is((select count(*)::int from public.cook_logs where id = '10000000-0000-4000-8000-0000000000bb' and hidden), 1, 'the service role reads hidden logs');
reset role;

select * from finish();
rollback;
