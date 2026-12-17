-- The owner's grants and the levels set each account's caps: limitless skips the account's own caps,
-- the pool pass also skips the pools for everyone, a level multiplies the caps, and the storage
-- ceiling binds everyone.
begin;
create extension if not exists pgtap with schema extensions;

select plan(42);

insert into auth.users (id, instance_id, aud, role, email) values
  ('a2000000-0000-4000-8000-0000000000a2', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-grants-a@example.test'),
  ('b2000000-0000-4000-8000-0000000000b2', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-grants-b@example.test'),
  ('c2000000-0000-4000-8000-0000000000c2', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-grants-c@example.test'),
  ('e2000000-0000-4000-8000-0000000000e2', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-grants-e@example.test');
insert into public.profiles (user_id, handle) values
  ('a2000000-0000-4000-8000-0000000000a2', 'pgtap_grants_a'),
  ('b2000000-0000-4000-8000-0000000000b2', 'pgtap_grants_b'),
  ('c2000000-0000-4000-8000-0000000000c2', 'pgtap_grants_c'),
  ('e2000000-0000-4000-8000-0000000000e2', 'pgtap_grants_e');

create temp table saved_settings on commit drop as select key, value from private.settings;
create function pg_temp.set(name text, v integer) returns void language sql as $$
  update private.settings set value = v::text where key = name
$$;
create function pg_temp.restore(name text) returns void language sql as $$
  update private.settings s set value = saved.value from saved_settings saved where s.key = name and saved.key = name
$$;
-- n writes of a kind today by an account; hours_ago puts them before the last hour.
create function pg_temp.wrote(account uuid, write_kind text, n integer, hours_ago integer default 0) returns void language sql as $$
  insert into private.write_ledger (user_id, kind, at)
  select account, write_kind, greatest(private.since_midnight(), now() - make_interval(hours => hours_ago))
  from generate_series(1, n)
$$;
create function pg_temp.refusal(account uuid, write_kind text) returns text language sql as $$
  select coalesce((private.write_refusal(account, write_kind)).code, 'ok')
$$;
create function pg_temp.clear(account uuid) returns void language sql as $$
  delete from private.write_ledger where user_id = account
$$;

-- Hostile first: no API role reads or writes a grant.
select ok(not has_table_privilege('authenticated', 'private.grants', 'select'), 'a cook cannot read the grants');
select ok(not has_table_privilege('anon', 'private.grants', 'insert'), 'anon cannot grant');
select ok(not has_function_privilege('authenticated', 'public.admin_add_grant(uuid, text)', 'execute'), 'a cook cannot grant themselves');
select ok(not has_function_privilege('authenticated', 'public.admin_remove_grant(uuid, text)', 'execute'), 'a cook cannot remove a grant');
select ok(not has_function_privilege('anon', 'public.rate_exempt(uuid)', 'execute'), 'anon cannot ask who is exempt');
select ok(has_function_privilege('service_role', 'public.admin_add_grant(uuid, text)', 'execute'), 'the Worker''s owner tools can grant');
select ok(not has_function_privilege('authenticated', 'public.admin_account(uuid)', 'execute'), 'a cook cannot look up accounts');
select is(public.admin_account('c2000000-0000-4000-8000-0000000000c2') ->> 'handle', 'pgtap_grants_c', 'the owner sees the account''s handle before a grant');

-- Level 0: the caps as today, and the daily answer says how to climb.
select pg_temp.wrote('a2000000-0000-4000-8000-0000000000a2', 'draft', 10);
select is(pg_temp.refusal('a2000000-0000-4000-8000-0000000000a2', 'draft'), 'PT429', 'level 0: the 11th recipe today is refused');
select is((private.write_refusal('a2000000-0000-4000-8000-0000000000a2', 'draft')).message,
  'You''ve reached today''s limit for your account. Try again tomorrow. You''re at level 0; 3 more 👍 on your recipes reach level 1.',
  'the daily answer names the level and the 👍 to the next');

-- Level 1: A's recipe with a 👍 each from B and E is score 3.
insert into public.recipes (id, title, status, author_id) values ('pgtap-grants', 'Grants', 'published', 'a2000000-0000-4000-8000-0000000000a2');
insert into public.recipe_versions (recipe_id, version, status, body) values ('pgtap-grants', 1, 'published',
  '{"title": "Grants", "base_servings": 2, "main": "salmon", "level": "easy", "total_minutes": 20, "ingredients": [], "steps": []}');
insert into public.cooks (id, user_id, recipe_id, version, servings, body, status, vote) values
  ('c2000000-0000-4000-8000-000000000001', 'b2000000-0000-4000-8000-0000000000b2', 'pgtap-grants', 1, 2, '{"steps": []}', 'done', null),
  ('c2000000-0000-4000-8000-000000000002', 'e2000000-0000-4000-8000-0000000000e2', 'pgtap-grants', 1, 2, '{"steps": []}', 'done', null);
update public.cooks set vote = 'up' where id in ('c2000000-0000-4000-8000-000000000001', 'c2000000-0000-4000-8000-000000000002');
select is(private.score('a2000000-0000-4000-8000-0000000000a2'), 3, 'A is at score 3');
select is(pg_temp.refusal('a2000000-0000-4000-8000-0000000000a2', 'draft'), 'ok', 'level 1: the 11th recipe passes');
select pg_temp.wrote('a2000000-0000-4000-8000-0000000000a2', 'draft', 14);
select is(pg_temp.refusal('a2000000-0000-4000-8000-0000000000a2', 'draft'), 'ok', 'level 1: the 25th recipe passes');
select pg_temp.wrote('a2000000-0000-4000-8000-0000000000a2', 'draft', 1);
select is(pg_temp.refusal('a2000000-0000-4000-8000-0000000000a2', 'draft'), 'PT429', 'level 1: the 26th recipe is refused (10 × 2.5)');
select is((private.write_refusal('a2000000-0000-4000-8000-0000000000a2', 'draft')).message,
  'You''ve reached today''s limit for your account. Try again tomorrow. You''re at level 1; 7 more 👍 on your recipes reach level 2.',
  'the answer names level 1');

-- Level 1 cooks: 100 a day, 50 an hour.
select pg_temp.set('limit_cook_per_hour', 1000);
select pg_temp.wrote('a2000000-0000-4000-8000-0000000000a2', 'cook', 99);
select is(pg_temp.refusal('a2000000-0000-4000-8000-0000000000a2', 'cook'), 'ok', 'level 1: the 100th cook today passes (40 × 2.5)');
select pg_temp.wrote('a2000000-0000-4000-8000-0000000000a2', 'cook', 1);
select is(pg_temp.refusal('a2000000-0000-4000-8000-0000000000a2', 'cook'), 'PT429', 'level 1: the 101st cook today is refused');
select pg_temp.restore('limit_cook_per_hour');
select pg_temp.clear('a2000000-0000-4000-8000-0000000000a2');
select pg_temp.wrote('a2000000-0000-4000-8000-0000000000a2', 'cook', 49);
select is(pg_temp.refusal('a2000000-0000-4000-8000-0000000000a2', 'cook'), 'ok', 'level 1: the 50th cook this hour passes (20 × 2.5)');
select pg_temp.wrote('a2000000-0000-4000-8000-0000000000a2', 'cook', 1);
select is(pg_temp.refusal('a2000000-0000-4000-8000-0000000000a2', 'cook'), 'PT429', 'level 1: the 51st cook this hour is refused');

-- A level raises an account's daily cap at most to a quarter of the pool, and never lowers it.
-- The pools as they are live; the local seed makes them huge.
select pg_temp.set('limit_drafts_per_day', 200), pg_temp.set('limit_cooks_per_day', 2000),
  pg_temp.set('limit_observations_per_day', 20000), pg_temp.set('limit_attachments_per_day', 200);
select is(private.account_cap('draft', 1), 10, 'level 0: the cap as set');
select is(private.account_cap('draft', 2.5), 25, 'level 1: 10 × 2.5');
select is(private.account_cap('draft', 15), 50, 'level 3: a quarter of the 200 pool, not 150');
select is(private.account_cap('cook', 15), 500, 'level 3 cooks: a quarter of the 2000 pool, not 600');
select is(private.account_cap('attachment', 2.5), 50, 'files: 20 × 2.5 = 50 is already a quarter of the pool');
select is((select count(*)::int from unnest(array['draft', 'cook', 'observation', 'attachment']) k
  where private.account_cap(k, 15) >= private.setting('limit_' || k || 's_per_day')), 0, 'no level''s cap reaches its pool');
select pg_temp.clear('a2000000-0000-4000-8000-0000000000a2');
-- Other accounts' files today would fill the 200 pool first, on a stack the Vitest suite ran on today.
delete from private.write_ledger where kind = 'attachment' and user_id is distinct from 'a2000000-0000-4000-8000-0000000000a2';
select pg_temp.wrote('a2000000-0000-4000-8000-0000000000a2', 'attachment', 50);
select is((private.write_refusal('a2000000-0000-4000-8000-0000000000a2', 'attachment')).message,
  'You''ve reached today''s limit for your account. Try again tomorrow.', 'no level line where the next level raises nothing');
select pg_temp.restore('limit_drafts_per_day'), pg_temp.restore('limit_cooks_per_day'),
  pg_temp.restore('limit_observations_per_day'), pg_temp.restore('limit_attachments_per_day');

-- A cap is rounded down, and reports and handles do not scale.
select pg_temp.clear('a2000000-0000-4000-8000-0000000000a2');
select pg_temp.set('limit_draft_per_day', 5);
select pg_temp.wrote('a2000000-0000-4000-8000-0000000000a2', 'draft', 12);
select is(pg_temp.refusal('a2000000-0000-4000-8000-0000000000a2', 'draft'), 'PT429', 'a cap of 5 at level 1 is 12');
select pg_temp.restore('limit_draft_per_day');
select pg_temp.wrote('a2000000-0000-4000-8000-0000000000a2', 'report', 10);
select is(pg_temp.refusal('a2000000-0000-4000-8000-0000000000a2', 'report'), 'PT429', 'reports do not scale');
select is((private.write_refusal('a2000000-0000-4000-8000-0000000000a2', 'report')).message,
  'You''ve reached today''s limit for your account. Try again tomorrow.', 'a report''s answer has no level line');

-- Grants.
select is(public.admin_add_grant('d2000000-0000-4000-8000-0000000000d2', 'limitless'), 'no-account', 'no such account');
select is(public.admin_add_grant('c2000000-0000-4000-8000-0000000000c2', 'pool_pass'), 'needs-limitless', 'a pool pass needs limitless');
select is(public.admin_add_grant('c2000000-0000-4000-8000-0000000000c2', 'limitless'), 'ok', 'the owner makes C limitless');
select is(public.admin_add_grant('c2000000-0000-4000-8000-0000000000c2', 'limitless'), 'ok', 'granting twice is fine');
select is((select count(*)::int from private.grants where user_id = 'c2000000-0000-4000-8000-0000000000c2'), 1, 'and keeps one grant');
select ok(public.rate_exempt('c2000000-0000-4000-8000-0000000000c2'), 'C skips the per-minute limits');

select pg_temp.wrote('c2000000-0000-4000-8000-0000000000c2', 'draft', 30);
select pg_temp.wrote('c2000000-0000-4000-8000-0000000000c2', 'cook', 30);
select is(pg_temp.refusal('c2000000-0000-4000-8000-0000000000c2', 'draft') || pg_temp.refusal('c2000000-0000-4000-8000-0000000000c2', 'cook'),
  'okok', 'limitless: past the daily and hourly caps');
select pg_temp.set('limit_drafts_per_day', (select count(*)::int from private.write_ledger where kind = 'draft' and user_id is not null and at >= private.since_midnight()));
select is(pg_temp.refusal('c2000000-0000-4000-8000-0000000000c2', 'draft'), 'PT503', 'limitless still counts against the pool');
select is(public.admin_add_grant('c2000000-0000-4000-8000-0000000000c2', 'pool_pass'), 'ok', 'the owner gives C the pool pass');
select is(pg_temp.refusal('c2000000-0000-4000-8000-0000000000c2', 'draft'), 'ok', 'the pool pass skips the pool');
-- Limitless taken back while the pool pass was being given: the pass alone skips nothing.
delete from private.grants where user_id = 'c2000000-0000-4000-8000-0000000000c2' and kind = 'limitless';
select is(pg_temp.refusal('c2000000-0000-4000-8000-0000000000c2', 'draft'), 'PT503', 'a pool pass without limitless skips no pool');
insert into private.grants (user_id, kind) values ('c2000000-0000-4000-8000-0000000000c2', 'limitless');
select pg_temp.restore('limit_drafts_per_day');

select is(public.admin_remove_grant('c2000000-0000-4000-8000-0000000000c2', 'limitless'), 'ok', 'the owner takes limitless back');
select is((select count(*)::int from private.grants where user_id = 'c2000000-0000-4000-8000-0000000000c2'), 0, 'and the pool pass goes with it');

select * from finish();
rollback;
