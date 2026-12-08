-- Moderation: only the service role (the Worker, behind the owner's Access check) lists and deletes.
begin;
create extension if not exists pgtap with schema extensions;

select plan(8);

set local role anon;
select throws_ok($$ select * from public.moderation_queue(10) $$, '42501', null, 'anon cannot read the moderation queue');
select throws_ok($$ select * from public.delete_log(gen_random_uuid()) $$, '42501', null, 'anon cannot delete a log');
set local role authenticated;
select throws_ok($$ select * from public.moderation_queue(10) $$, '42501', null, 'a cook cannot read the moderation queue');
select throws_ok($$ select * from public.delete_log(gen_random_uuid()) $$, '42501', null, 'a cook cannot delete a log');
reset role;

insert into auth.users (id, instance_id, aud, role, email) values
  ('f0000000-0000-4000-8000-00000000000f', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-f@example.test');
insert into public.profiles (user_id, handle) values ('f0000000-0000-4000-8000-00000000000f', 'pgtap-moderated');
update private.settings set value = '1000000'
  where key in ('limit_cook_log_per_hour', 'limit_account_writes_per_day', 'limit_public_writes_per_day', 'limit_reports_per_day');
insert into public.cook_logs (id, user_id, recipe_id, rating, photo_key) values
  ('f1000000-0000-4000-8000-00000000000f', 'f0000000-0000-4000-8000-00000000000f', 'doner', 2, 'photo.jpg');
insert into public.reports (log_id, reason) values
  ('f1000000-0000-4000-8000-00000000000f', 'first'), ('f1000000-0000-4000-8000-00000000000f', 'second');

set local role service_role;
select is(
  (select array[report_count::text, reasons[1], reasons[2]] from public.moderation_queue(1000000) where id = 'f1000000-0000-4000-8000-00000000000f'),
  array['2', 'second', 'first'],
  'the queue counts a log''s reports and gives the newest reason first'
);
select is(
  (select array_agg(photo_key) from public.delete_log('f1000000-0000-4000-8000-00000000000f')),
  array['photo.jpg'],
  'delete answers the photo key to remove'
);
reset role;
select is((select count(*) from public.cook_logs where id = 'f1000000-0000-4000-8000-00000000000f'), 0::bigint, 'the log is gone');
select is((select count(*) from public.reports where log_id = 'f1000000-0000-4000-8000-00000000000f'), 0::bigint, 'and so are its reports');

select * from finish();
rollback;
