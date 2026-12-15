-- An account's own daily caps, a small share of each pool for everyone (0018), so a few accounts
-- cannot spend a pool for everyone: cooks 40, observations 600, files 20, drafts 10, reports 10. A
-- test lowers a cap to what the account sent today, so its next write is one past; another account
-- still writes.
begin;
create extension if not exists pgtap with schema extensions;

select plan(16);

insert into auth.users (id, instance_id, aud, role, email) values
  ('c0000000-0000-4000-8000-0000000000c0', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-caps-g@example.test'),
  ('c0000000-0000-4000-8000-0000000000c1', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-caps-h@example.test');
insert into auth.sessions (id, user_id) values
  ('c5000000-0000-4000-8000-0000000000c0', 'c0000000-0000-4000-8000-0000000000c0'),
  ('c5000000-0000-4000-8000-0000000000c1', 'c0000000-0000-4000-8000-0000000000c1');
insert into public.profiles (user_id, handle) values
  ('c0000000-0000-4000-8000-0000000000c0', 'pgtap_caps_g'),
  ('c0000000-0000-4000-8000-0000000000c1', 'pgtap_caps_h');
insert into public.recipes (id, title) values ('pgtap-caps', 'Pgtap caps');
insert into public.recipe_versions (recipe_id, version, status, body) values
  ('pgtap-caps', 1, 'published', '{"title": "Pgtap caps", "base_servings": 2, "main": "salmon", "level": "easy",
    "total_minutes": 20, "ingredients": [], "steps": []}');

select results_eq(
  $$ select key, value from private.settings
     where key in ('limit_cook_per_day', 'limit_observation_per_day', 'limit_attachment_per_day', 'limit_draft_per_day', 'limit_report_per_day')
     order by key $$,
  $$ values ('limit_attachment_per_day', '20'), ('limit_cook_per_day', '40'), ('limit_draft_per_day', '10'),
       ('limit_observation_per_day', '600'), ('limit_report_per_day', '10') $$,
  'each account cap is a settings row, a small share of its pool'
);

create temp table saved_settings on commit drop as select key, value from private.settings;
-- The cap set to what the account sent today.
create function pg_temp.spent(cap text, write_kind text, account uuid) returns void language sql as $$
  update private.settings set value = (select count(*) from private.write_ledger l
      where l.kind = write_kind and l.user_id = account and l.at >= private.since_midnight())::text
    where key = cap
$$;
create function pg_temp.restore(cap text) returns void language sql as $$
  update private.settings s set value = saved.value from saved_settings saved where s.key = cap and saved.key = cap
$$;
create function pg_temp.as_user(account text) returns void language sql as $$
  select set_config('request.jwt.claims', format('{"sub":"%s","role":"authenticated","session_id":"c5%s"}', account, substr(account, 3)), true)
$$;
create function pg_temp.start(id uuid, account uuid, status text default 'cooking') returns void language sql as $$
  insert into public.cooks (id, user_id, recipe_id, version, servings, body, status)
  values (id, account, 'pgtap-caps', 1, 2, '{"steps": [{"technique": "sear"}]}', status)
$$;

-- Cooks, started through the service key for the account. H has started none yet today.
select pg_temp.start('cc000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-0000000000c0');
select pg_temp.spent('limit_cook_per_day', 'cook', 'c0000000-0000-4000-8000-0000000000c0');
set local role service_role;
set local request.jwt.claims to '{"role":"service_role"}';
select throws_ok(
  $$ insert into public.cooks (id, user_id, recipe_id, version, servings, body)
     values (gen_random_uuid(), 'c0000000-0000-4000-8000-0000000000c0', 'pgtap-caps', 1, 2, '{"steps": [{"technique": "sear"}]}') $$,
  'PT429', 'You''ve reached today''s limit for your account. Try again tomorrow. You''re at level 0; 3 more 👍 on your recipes reach level 1.',
  'a cook past the account''s 40 a day is refused'
);
select lives_ok($$ insert into public.cooks (id, user_id, recipe_id, version, servings, body)
     values (gen_random_uuid(), 'c0000000-0000-4000-8000-0000000000c1', 'pgtap-caps', 1, 2, '{"steps": [{"technique": "sear"}]}') $$, 'another account still starts a cook');
reset role;
select pg_temp.restore('limit_cook_per_day');
select pg_temp.start('cc000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-0000000000c1', 'done');

-- Observations.
select pg_temp.as_user('c0000000-0000-4000-8000-0000000000c0');
set local role authenticated;
select lives_ok(
  $$ insert into public.observations (cook_id, id, step, answer) values ('cc000000-0000-4000-8000-000000000001', 'obs-1', 1, 'yes') $$,
  'G records an observation'
);
reset role;
select pg_temp.spent('limit_observation_per_day', 'observation', 'c0000000-0000-4000-8000-0000000000c0');
select pg_temp.as_user('c0000000-0000-4000-8000-0000000000c0');
set local role authenticated;
select throws_ok(
  $$ insert into public.observations (cook_id, id, step, answer) values ('cc000000-0000-4000-8000-000000000001', 'obs-2', 1, 'yes') $$,
  'PT429', 'You''ve reached today''s limit for your account. Try again tomorrow. You''re at level 0; 3 more 👍 on your recipes reach level 1.',
  'an observation past the account''s 600 a day is refused'
);
reset role;
select pg_temp.restore('limit_observation_per_day');

-- Files.
select pg_temp.as_user('c0000000-0000-4000-8000-0000000000c0');
set local role authenticated;
select lives_ok($$ insert into public.attachments (content_type) values ('image/jpeg') $$, 'G adds a file');
reset role;
select pg_temp.spent('limit_attachment_per_day', 'attachment', 'c0000000-0000-4000-8000-0000000000c0');
select pg_temp.as_user('c0000000-0000-4000-8000-0000000000c0');
set local role authenticated;
select throws_ok(
  $$ insert into public.attachments (content_type) values ('image/jpeg') $$,
  'PT429', 'You''ve reached today''s limit for your account. Try again tomorrow. You''re at level 0; 3 more 👍 on your recipes reach level 1.',
  'a file past the account''s 20 a day is refused'
);
reset role;
select pg_temp.as_user('c0000000-0000-4000-8000-0000000000c1');
set local role authenticated;
select lives_ok($$ insert into public.attachments (content_type) values ('image/jpeg') $$, 'another account still adds a file');
reset role;
select pg_temp.restore('limit_attachment_per_day');

-- Drafts.
select pg_temp.as_user('c0000000-0000-4000-8000-0000000000c0');
set local role authenticated;
select lives_ok($$ insert into public.techniques (name, principle) values ('Caps draft', 'x') $$, 'G writes a draft');
reset role;
select pg_temp.spent('limit_draft_per_day', 'draft', 'c0000000-0000-4000-8000-0000000000c0');
select pg_temp.as_user('c0000000-0000-4000-8000-0000000000c0');
set local role authenticated;
select throws_ok(
  $$ insert into public.techniques (name, principle) values ('Caps draft 2', 'x') $$,
  'PT429', 'You''ve reached today''s limit for your account. Try again tomorrow. You''re at level 0; 3 more 👍 on your recipes reach level 1.',
  'a draft past the account''s 10 a day is refused'
);
reset role;
select pg_temp.as_user('c0000000-0000-4000-8000-0000000000c1');
set local role authenticated;
select lives_ok($$ insert into public.techniques (name, principle) values ('Caps draft 3', 'x') $$, 'another account still writes a draft');
reset role;
select pg_temp.restore('limit_draft_per_day');

-- Signed-in reports, of H's done cook.
select pg_temp.start('cc000000-0000-4000-8000-000000000003', 'c0000000-0000-4000-8000-0000000000c1', 'done');
select pg_temp.as_user('c0000000-0000-4000-8000-0000000000c0');
set local role authenticated;
select lives_ok(
  $$ insert into public.reports (cook_id, reason) values ('cc000000-0000-4000-8000-000000000002', 'spam') $$,
  'G reports a cook'
);
reset role;
select pg_temp.spent('limit_report_per_day', 'report', 'c0000000-0000-4000-8000-0000000000c0');
select pg_temp.as_user('c0000000-0000-4000-8000-0000000000c0');
set local role authenticated;
select throws_ok(
  $$ insert into public.reports (cook_id, reason) values ('cc000000-0000-4000-8000-000000000003', 'spam') $$,
  'PT429', 'You''ve reached today''s limit for your account. Try again tomorrow.',
  'a signed-in report past the account''s 10 a day is refused'
);
reset role;
select pg_temp.restore('limit_report_per_day');

-- A cap that is not set refuses the write; it is never skipped.
delete from private.settings where key = 'limit_cook_per_day';
set local role service_role;
set local request.jwt.claims to '{"role":"service_role"}';
select throws_ok(
  $$ insert into public.cooks (id, user_id, recipe_id, version, servings, body)
     values (gen_random_uuid(), 'c0000000-0000-4000-8000-0000000000c1', 'pgtap-caps', 1, 2, '{"steps": [{"technique": "sear"}]}') $$,
  'PT500', 'The rate limit limit_cook_per_day is not set in private.settings.',
  'a missing cook cap refuses the start'
);
reset role;
delete from private.settings where key = 'limit_observation_per_day';
select pg_temp.as_user('c0000000-0000-4000-8000-0000000000c0');
set local role authenticated;
select throws_ok(
  $$ insert into public.observations (cook_id, id, step, answer) values ('cc000000-0000-4000-8000-000000000001', 'obs-3', 1, 'yes') $$,
  'PT500', 'The rate limit limit_observation_per_day is not set in private.settings.',
  'a missing observation cap refuses the observation'
);
reset role;
select is((select value from private.settings where key = 'limit_cook_per_hour'), '20', 'the hourly caps stay');

select * from finish();
rollback;
