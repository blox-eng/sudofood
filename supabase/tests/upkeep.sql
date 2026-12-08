-- The daily upkeep: only the service role (the Worker's cron) runs it, and it names only orphans.
begin;
create extension if not exists pgtap with schema extensions;

select plan(5);

set local role anon;
select throws_ok($$ select * from public.upkeep(1) $$, '42501', null, 'anon cannot run the upkeep');
set local role authenticated;
select throws_ok($$ select * from public.upkeep(1) $$, '42501', null, 'a cook cannot run the upkeep');
reset role;

insert into auth.users (id, instance_id, aud, role, email) values
  ('e0000000-0000-4000-8000-00000000000e', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-e@example.test');
insert into public.profiles (user_id, handle) values ('e0000000-0000-4000-8000-00000000000e', 'pgtap-upkeep');
update private.settings set value = '1000000'
  where key in ('limit_cook_log_per_hour', 'limit_account_writes_per_day', 'limit_public_writes_per_day');
insert into storage.objects (bucket_id, name, created_at) values
  ('photos', 'pgtap-orphan.jpg', now() - interval '2 days'),
  ('photos', 'pgtap-kept.jpg', now() - interval '2 days');
insert into public.cook_logs (user_id, recipe_id, rating, photo_key, deleted_at) values
  ('e0000000-0000-4000-8000-00000000000e', 'doner', 2, 'pgtap-kept.jpg', now());

set local role service_role;
select ok(
  (select array_agg(photo_key) from public.upkeep(1000)) @> array['pgtap-orphan.jpg'],
  'the upkeep names a day-old photo that no log points at'
);
select ok(
  not coalesce((select array_agg(photo_key) from public.upkeep(1000)) @> array['pgtap-kept.jpg'], false),
  'and never one that a log points at, even a deleted log'
);
select throws_ok($$ select * from public.upkeep(0) $$, '22023', null, 'it refuses an unbounded run');
reset role;

select * from finish();
rollback;
