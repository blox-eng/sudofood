-- The daily backstops: a pool for everyone per kind of write, each a settings row, so no flood runs
-- the project past the Supabase Free plan; a daily cap per account on files; and a ceiling on the
-- bytes stored. A test lowers a setting to what today already holds, so the next write is one past.
begin;
create extension if not exists pgtap with schema extensions;

select plan(25);

insert into auth.users (id, instance_id, aud, role, email) values
  ('e0000000-0000-4000-8000-00000000000e', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-pools-e@example.test'),
  ('f0000000-0000-4000-8000-00000000000f', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-pools-f@example.test');
insert into auth.sessions (id, user_id) values
  ('e5000000-0000-4000-8000-00000000000e', 'e0000000-0000-4000-8000-00000000000e'),
  ('f5000000-0000-4000-8000-00000000000f', 'f0000000-0000-4000-8000-00000000000f');
insert into public.profiles (user_id, handle) values
  ('e0000000-0000-4000-8000-00000000000e', 'pgtap_pools_e'),
  ('f0000000-0000-4000-8000-00000000000f', 'pgtap_pools_f');
insert into public.recipes (id, title) values ('pgtap-pools', 'Pgtap pools');
insert into public.recipe_versions (recipe_id, version, status, body) values
  ('pgtap-pools', 1, 'published', '{"title": "Pgtap pools", "base_servings": 2, "main": "salmon", "level": "easy",
    "total_minutes": 20, "ingredients": [], "steps": []}');
insert into public.cooks (id, user_id, recipe_id, version, servings, body, status) values
  ('ce000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-00000000000e', 'pgtap-pools', 1, 2, '{"steps": [{"technique": "sear"}, {"technique": "sear"}]}', 'cooking'),
  ('ce000000-0000-4000-8000-000000000002', 'e0000000-0000-4000-8000-00000000000e', 'pgtap-pools', 1, 2, '{"steps": [{"technique": "sear"}, {"technique": "sear"}]}', 'done'),
  ('ce000000-0000-4000-8000-000000000003', 'e0000000-0000-4000-8000-00000000000e', 'pgtap-pools', 1, 2, '{"steps": [{"technique": "sear"}, {"technique": "sear"}]}', 'done');

-- The old pools counted only 2026-12-08 writes that no longer exist, so they are gone.
select is(
  (select count(*)::int from private.settings
   where key in ('limit_public_writes_per_day', 'limit_account_writes_per_day', 'limit_photo_per_day')),
  0, 'no pool of the 2026-12-08 writes is left'
);
select hasnt_function('public', 'count_public_writes_today', 'the count of 2026-12-08 writes is gone');
select throws_ok(
  $$ insert into private.write_ledger (user_id, kind) values ('e0000000-0000-4000-8000-00000000000e', 'photo') $$,
  '23514', null, 'the ledger takes no 2026-12-08 photo'
);
select is(
  (select count(*)::int from private.settings where key in ('limit_cooks_per_day', 'limit_observations_per_day',
     'limit_attachments_per_day', 'limit_drafts_per_day', 'limit_signed_in_reports_per_day', 'limit_reports_per_day',
     'limit_attachment_per_day', 'limit_storage_bytes')),
  8, 'each daily backstop is a settings row'
);

-- Each pool full: the next write of its kind, from any account, is refused for everyone.
create temp table saved_settings on commit drop as select key, value from private.settings;
create function pg_temp.restore(pool text) returns void language sql as $$
  update private.settings s set value = saved.value from saved_settings saved where s.key = pool and saved.key = pool
$$;
create function pg_temp.fill(pool text, write_kind text) returns void language sql as $$
  update private.settings set value = (select count(*) from private.write_ledger l
      where l.kind = write_kind and l.user_id is not null and l.at >= private.since_midnight())::text
    where key = pool
$$;

select pg_temp.fill('limit_cooks_per_day', 'cook');
set local role service_role;
set local request.jwt.claims to '{"role":"service_role"}';
select throws_ok(
  $$ insert into public.cooks (id, user_id, recipe_id, version, servings, body)
     values (gen_random_uuid(), 'f0000000-0000-4000-8000-00000000000f', 'pgtap-pools', 1, 2, '{"steps": [{"technique": "sear"}, {"technique": "sear"}]}') $$,
  'PT503', 'sudo.food is taking a breather. Try again tomorrow.',
  'a cook past the day''s pool of cooks is refused'
);
reset role;
select pg_temp.restore('limit_cooks_per_day');

select pg_temp.fill('limit_observations_per_day', 'observation');
set local role authenticated;
set local request.jwt.claims to '{"sub":"e0000000-0000-4000-8000-00000000000e","role":"authenticated","session_id":"e5000000-0000-4000-8000-00000000000e"}';
select throws_ok(
  $$ insert into public.observations (cook_id, id, step, answer) values ('ce000000-0000-4000-8000-000000000001', 'obs-1', 1, 'yes') $$,
  'PT503', 'sudo.food is taking a breather. Try again tomorrow.',
  'an observation past the day''s pool of observations is refused'
);
reset role;
select pg_temp.restore('limit_observations_per_day');
set local role authenticated;
set local request.jwt.claims to '{"sub":"e0000000-0000-4000-8000-00000000000e","role":"authenticated","session_id":"e5000000-0000-4000-8000-00000000000e"}';
select lives_ok(
  $$ insert into public.observations (cook_id, id, step, answer) values ('ce000000-0000-4000-8000-000000000001', 'obs-1', 1, 'yes') $$,
  'with room in the pool, the observation is taken'
);
reset role;

select pg_temp.fill('limit_attachments_per_day', 'attachment');
set local role authenticated;
set local request.jwt.claims to '{"sub":"e0000000-0000-4000-8000-00000000000e","role":"authenticated","session_id":"e5000000-0000-4000-8000-00000000000e"}';
select throws_ok(
  $$ insert into public.attachments (content_type) values ('image/jpeg') $$,
  'PT503', 'sudo.food is taking a breather. Try again tomorrow.',
  'a file past the day''s pool of files is refused'
);
reset role;
set local role service_role;
set local request.jwt.claims to '{"role":"service_role"}';
select lives_ok(
  $$ insert into public.attachments (user_id, status, content_type, bytes) values (null, 'uploaded', 'image/jpeg', 1000) $$,
  'the library''s own file, which belongs to no one, counts against no pool'
);
reset role;
select pg_temp.restore('limit_attachments_per_day');

select pg_temp.fill('limit_drafts_per_day', 'draft');
set local role authenticated;
set local request.jwt.claims to '{"sub":"e0000000-0000-4000-8000-00000000000e","role":"authenticated","session_id":"e5000000-0000-4000-8000-00000000000e"}';
select throws_ok(
  $$ insert into public.techniques (name, principle) values ('Pool draft', 'x') $$,
  'PT503', 'sudo.food is taking a breather. Try again tomorrow.',
  'a draft past the day''s pool of drafts is refused'
);
reset role;
select pg_temp.restore('limit_drafts_per_day');

select pg_temp.fill('limit_signed_in_reports_per_day', 'report');
set local role authenticated;
set local request.jwt.claims to '{"sub":"f0000000-0000-4000-8000-00000000000f","role":"authenticated","session_id":"f5000000-0000-4000-8000-00000000000f"}';
select throws_ok(
  $$ insert into public.reports (cook_id, reason) values ('ce000000-0000-4000-8000-000000000002', 'spam') $$,
  'PT503', 'sudo.food is taking a breather. Try again tomorrow.',
  'a signed-in report past the day''s pool of signed-in reports is refused'
);
reset role;
set local role service_role;
set local request.jwt.claims to '{"role":"service_role"}';
select lives_ok(
  $$ insert into public.reports (cook_id, reason) values ('ce000000-0000-4000-8000-000000000002', 'spam') $$,
  'the web form keeps its own pool'
);
reset role;
select pg_temp.restore('limit_signed_in_reports_per_day');
set local role authenticated;
set local request.jwt.claims to '{"sub":"f0000000-0000-4000-8000-00000000000f","role":"authenticated","session_id":"f5000000-0000-4000-8000-00000000000f"}';
select lives_ok(
  $$ insert into public.reports (cook_id, reason) values ('ce000000-0000-4000-8000-000000000003', 'spam') $$,
  'with room in the pool, the signed-in report is taken'
);
reset role;

-- An account's files for the day: past the cap, the next is refused for that account alone.
set local role authenticated;
set local request.jwt.claims to '{"sub":"e0000000-0000-4000-8000-00000000000e","role":"authenticated","session_id":"e5000000-0000-4000-8000-00000000000e"}';
select lives_ok($$ insert into public.attachments (content_type) values ('image/jpeg') $$, 'E adds a file');
reset role;
update private.settings set value = (select count(*) from private.write_ledger l
    where l.kind = 'attachment' and l.user_id = 'e0000000-0000-4000-8000-00000000000e' and l.at >= private.since_midnight())::text
  where key = 'limit_attachment_per_day';
set local role authenticated;
set local request.jwt.claims to '{"sub":"e0000000-0000-4000-8000-00000000000e","role":"authenticated","session_id":"e5000000-0000-4000-8000-00000000000e"}';
select throws_ok(
  $$ insert into public.attachments (content_type) values ('image/jpeg') $$,
  'PT429', 'You''ve reached today''s limit for your account. Try again tomorrow.',
  'a file past the account''s daily cap is refused'
);
set local request.jwt.claims to '{"sub":"f0000000-0000-4000-8000-00000000000f","role":"authenticated","session_id":"f5000000-0000-4000-8000-00000000000f"}';
select lives_ok($$ insert into public.attachments (content_type) values ('image/jpeg') $$, 'another account still adds a file');
reset role;
select pg_temp.restore('limit_attachment_per_day');
select is(
  (select value from private.settings where key = 'limit_attachment_per_hour'), '30', 'the hourly cap on files stays'
);

-- The storage ceiling: once the stored files and the uploads on their way are over it, no one
-- prepares another upload. An upload on its way counts the bytes it declared, or the bucket's 5 MiB.
set local role authenticated;
set local request.jwt.claims to '{"sub":"f0000000-0000-4000-8000-00000000000f","role":"authenticated","session_id":"f5000000-0000-4000-8000-00000000000f"}';
select throws_ok(
  $$ insert into public.attachments (content_type, bytes) values ('image/jpeg', 5242881) $$,
  '23514', null, 'no upload declares more than the bucket''s 5 MiB'
);
reset role;
create function pg_temp.held() returns bigint language sql as $$
  select coalesce(sum(case when status = 'uploaded' then bytes else coalesce(bytes, 5242880) end), 0) from public.attachments
$$;
update private.settings set value = (pg_temp.held() - 1)::text
  where key = 'limit_storage_bytes';
set local role authenticated;
set local request.jwt.claims to '{"sub":"f0000000-0000-4000-8000-00000000000f","role":"authenticated","session_id":"f5000000-0000-4000-8000-00000000000f"}';
select throws_ok(
  $$ insert into public.attachments (content_type) values ('image/jpeg') $$,
  'PT507', 'sudo.food has no room for more photos right now. Try again in a few days.',
  'a file past the storage ceiling is refused'
);
reset role;
update private.settings set value = (pg_temp.held() + 1000)::text
  where key = 'limit_storage_bytes';
set local role authenticated;
set local request.jwt.claims to '{"sub":"f0000000-0000-4000-8000-00000000000f","role":"authenticated","session_id":"f5000000-0000-4000-8000-00000000000f"}';
select lives_ok($$ insert into public.attachments (content_type, bytes) values ('image/jpeg', 1001) $$, 'under the ceiling, a file is taken');
select throws_ok(
  $$ insert into public.attachments (content_type, bytes) values ('image/jpeg', 1) $$,
  'PT507', 'sudo.food has no room for more photos right now. Try again in a few days.',
  'the bytes a pending upload declared count toward the ceiling'
);
reset role;
update public.attachments set status = 'confirming' where user_id = 'f0000000-0000-4000-8000-00000000000f' and bytes = 1001;
update private.settings set value = (pg_temp.held() - 1)::text
  where key = 'limit_storage_bytes';
set local role authenticated;
set local request.jwt.claims to '{"sub":"f0000000-0000-4000-8000-00000000000f","role":"authenticated","session_id":"f5000000-0000-4000-8000-00000000000f"}';
select throws_ok(
  $$ insert into public.attachments (content_type, bytes) values ('image/jpeg', 1) $$,
  'PT507', 'sudo.food has no room for more photos right now. Try again in a few days.',
  'a confirming upload counts its declared bytes too'
);
reset role;
update private.settings set value = (pg_temp.held() + 1000)::text
  where key = 'limit_storage_bytes';
set local role authenticated;
set local request.jwt.claims to '{"sub":"f0000000-0000-4000-8000-00000000000f","role":"authenticated","session_id":"f5000000-0000-4000-8000-00000000000f"}';
select lives_ok($$ insert into public.attachments (content_type) values ('image/jpeg') $$, 'a file that declares no size is taken');
select throws_ok(
  $$ insert into public.attachments (content_type, bytes) values ('image/jpeg', 1) $$,
  'PT507', 'sudo.food has no room for more photos right now. Try again in a few days.',
  'a pending upload that declared no size counts as the bucket''s 5 MiB'
);
reset role;

-- A pool that is not set refuses the write; it is never skipped.
delete from private.settings where key = 'limit_cooks_per_day';
set local role service_role;
set local request.jwt.claims to '{"role":"service_role"}';
select throws_ok(
  $$ insert into public.cooks (id, user_id, recipe_id, version, servings, body)
     values (gen_random_uuid(), 'f0000000-0000-4000-8000-00000000000f', 'pgtap-pools', 1, 2, '{"steps": [{"technique": "sear"}, {"technique": "sear"}]}') $$,
  'PT500', 'The rate limit limit_cooks_per_day is not set in private.settings.',
  'a missing pool refuses the write'
);
reset role;
select * from finish();
rollback;
