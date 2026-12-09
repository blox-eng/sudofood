-- The daily upkeep: only the service role (the Worker's cron) runs it, and it names only orphans.
-- The attach guard: a log takes only a photo younger than the orphan age, so the sweep never races an attach.
begin;
create extension if not exists pgtap with schema extensions;

select plan(7);

set local role anon;
select throws_ok($$ select * from public.upkeep(1) $$, '42501', null, 'anon cannot run the upkeep');
set local role authenticated;
select throws_ok($$ select * from public.upkeep(1) $$, '42501', null, 'a cook cannot run the upkeep');
reset role;

insert into auth.users (id, instance_id, aud, role, email) values
  ('e0000000-0000-4000-8000-00000000000e', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-e@example.test');
insert into public.profiles (user_id, handle) values ('e0000000-0000-4000-8000-00000000000e', 'pgtap-upkeep');
update private.settings set value = '1000000'
  where key in ('limit_cook_log_per_hour', 'limit_account_writes_per_day', 'limit_public_writes_per_day', 'limit_photo_per_day');
insert into storage.objects (bucket_id, name, created_at) values
  ('photos', 'pgtap-orphan.jpg', now() - interval '2 days'),
  ('photos', 'pgtap-kept.jpg', now() - interval '2 days'),
  ('photos', 'pgtap-fresh.jpg', now() - interval '1 minute');
insert into public.cook_logs (user_id, recipe_id, rating, photo_key, deleted_at) values
  ('e0000000-0000-4000-8000-00000000000e', 'doner', 2, 'pgtap-kept.jpg', now());
insert into public.cook_logs (id, user_id, recipe_id, rating) values
  ('e1000000-0000-4000-8000-00000000000e', 'e0000000-0000-4000-8000-00000000000e', 'doner', 4);

select throws_ok(
  $$ update public.cook_logs set photo_key = 'pgtap-orphan.jpg' where id = 'e1000000-0000-4000-8000-00000000000e' $$,
  '55000', 'That photo was stored too long ago to attach.',
  'a log cannot take a photo stored over a day ago'
);
select lives_ok(
  $$ update public.cook_logs set photo_key = 'pgtap-fresh.jpg' where id = 'e1000000-0000-4000-8000-00000000000e' $$,
  'and takes a photo stored a minute ago'
);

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
