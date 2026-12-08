-- Sign-in hardening: a revoked session reads and writes nothing, an assistant's token carries no
-- email, and code attempts are counted one at a time by the service role only.
begin;
create extension if not exists pgtap with schema extensions;

select plan(17);

insert into auth.users (id, instance_id, aud, role, email) values
  ('e0000000-0000-4000-8000-00000000000e', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-e@example.test');
insert into auth.sessions (id, user_id) values ('e5000000-0000-4000-8000-00000000000e', 'e0000000-0000-4000-8000-00000000000e');
insert into public.profiles (user_id, handle) values ('e0000000-0000-4000-8000-00000000000e', 'pgtap_e');
insert into public.cook_sessions (code, user_id, recipe_id, serves, state, step) values
  ('porchetta-eeeeee', 'e0000000-0000-4000-8000-00000000000e', 'porchetta', 4, 'cooking', 1);

-- A live session reads and writes the cook's own rows.
set local role authenticated;
set local request.jwt.claims to '{"sub":"e0000000-0000-4000-8000-00000000000e","role":"authenticated","session_id":"e5000000-0000-4000-8000-00000000000e"}';
select results_eq($$ select handle from public.profiles $$, $$ values ('pgtap_e') $$, 'a live session reads its profile');
select results_eq($$ select code from public.cook_sessions $$, $$ values ('porchetta-eeeeee') $$, 'a live session reads its cook sessions');

-- A token whose session was revoked (or names none) gets nothing, though it is still signed and unexpired.
set local request.jwt.claims to '{"sub":"e0000000-0000-4000-8000-00000000000e","role":"authenticated","session_id":"e5000000-0000-4000-8000-0000000000ff"}';
select is_empty($$ select handle from public.profiles $$, 'a revoked session reads no profile');
select is_empty($$ select code from public.cook_sessions $$, 'a revoked session reads no cook sessions');
select lives_ok($$ update public.profiles set handle = 'pwned_e' $$, 'a revoked session''s rename runs');
select throws_ok(
  $$ insert into public.cook_sessions (code, recipe_id, serves, state, step) values ('salmon-eeeeee', 'salmon', 2, 'cooking', 1) $$,
  '42501', null, 'a revoked session cannot start a cook session'
);
set local request.jwt.claims to '{"sub":"e0000000-0000-4000-8000-00000000000e","role":"authenticated"}';
select is_empty($$ select handle from public.profiles $$, 'a token with no session reads no profile');
set local request.jwt.claims to '{"sub":"e0000000-0000-4000-8000-00000000000e","role":"authenticated","session_id":"not-a-uuid"}';
select is_empty($$ select handle from public.profiles $$, 'a malformed session id reads no profile');
reset role;
select is((select handle from public.profiles where user_id = 'e0000000-0000-4000-8000-00000000000e'), 'pgtap_e', 'the rename changed nothing');

-- The access-token hook: an assistant's token loses the email and phone; a first-party one keeps them.
select is(
  private.custom_access_token_hook(jsonb_build_object('client_id', 'c1', 'claims', jsonb_build_object(
    'sub', 'e0000000-0000-4000-8000-00000000000e', 'aud', 'authenticated', 'email', 'pgtap-cook-e@example.test',
    'phone', '+15550100', 'user_metadata', jsonb_build_object('email', 'pgtap-cook-e@example.test', 'email_verified', true))))
    -> 'claims' ->> 'email', '', 'an assistant''s token has an empty email');
select is(
  private.custom_access_token_hook(jsonb_build_object('client_id', 'c1', 'claims', jsonb_build_object(
    'sub', 'e0000000-0000-4000-8000-00000000000e', 'email', 'pgtap-cook-e@example.test', 'phone', '+15550100',
    'user_metadata', jsonb_build_object('email', 'pgtap-cook-e@example.test', 'email_verified', true))))
    -> 'claims' ->> 'phone', '', 'an assistant''s token has an empty phone');
select ok(
  not (private.custom_access_token_hook(jsonb_build_object('client_id', 'c1', 'claims', jsonb_build_object(
    'sub', 'e0000000-0000-4000-8000-00000000000e', 'email', 'pgtap-cook-e@example.test',
    'user_metadata', jsonb_build_object('email', 'pgtap-cook-e@example.test', 'email_verified', true))))
    -> 'claims' -> 'user_metadata') ? 'email', 'an assistant''s token has no email in user_metadata');
select is(
  private.custom_access_token_hook(jsonb_build_object('claims', jsonb_build_object(
    'sub', 'e0000000-0000-4000-8000-00000000000e', 'aud', 'authenticated', 'email', 'pgtap-cook-e@example.test')))
    -> 'claims' ->> 'email', 'pgtap-cook-e@example.test', 'a first-party token keeps the email');

-- Code attempts: counted per HMAC in a 15-minute window, by the service role only.
select is(public.count_signin_attempt('pgtap-key'), 1, 'the first attempt counts 1');
select is(public.count_signin_attempt('pgtap-key'), 2, 'the second attempt counts 2');
select ok(not has_function_privilege('anon', 'public.count_signin_attempt(text)', 'EXECUTE'), 'anon cannot count attempts');
select ok(not has_function_privilege('authenticated', 'public.count_signin_attempt(text)', 'EXECUTE'), 'a cook cannot count attempts');

select * from finish();
rollback;
