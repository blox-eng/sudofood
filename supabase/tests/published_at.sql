-- A version carries the moment it was published (0039): stamped once, by the database, and never
-- written by an API role.
begin;
create extension if not exists pgtap with schema extensions;

select plan(7);

insert into auth.users (id, instance_id, aud, role, email) values
  ('a0000000-0000-4000-8000-00000000000a', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-pubat-a@example.test');
insert into auth.sessions (id, user_id) values ('a5000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-00000000000a');
insert into public.profiles (user_id, handle) values ('a0000000-0000-4000-8000-00000000000a', 'pgtap_pubat_a');
insert into public.recipes (id, title, author_id) values ('pgtap-pubat', 'Pgtap pubat', 'a0000000-0000-4000-8000-00000000000a');
insert into public.recipe_versions (recipe_id, version, body) values
  ('pgtap-pubat', 1, '{"title": "Pgtap pubat", "base_servings": 2, "main": "egg", "level": "easy", "total_minutes": 5, "ingredients": [], "steps": []}');

select is((select published_at from public.recipe_versions where recipe_id = 'pgtap-pubat' and version = 1), null,
  'a draft has no publish time');

create function pg_temp.publish(v integer) returns text language sql as $$
  select private.publish_version(r.id, v,
    private.content_sha256(jsonb_build_object('title', r.title, 'attachment_ids', r.attachment_ids, 'body', x.body)), r.id)
  from public.recipes r join public.recipe_versions x on x.recipe_id = r.id and x.version = v where r.id = 'pgtap-pubat'
$$;

select pg_temp.publish(1);
select isnt((select published_at from public.recipe_versions where recipe_id = 'pgtap-pubat' and version = 1), null,
  'a published version has its publish time');
select cmp_ok((select published_at from public.recipe_versions where recipe_id = 'pgtap-pubat' and version = 1), '<=', clock_timestamp(),
  'the publish time is not in the future');

create temp table first_stamp as select published_at from public.recipe_versions where recipe_id = 'pgtap-pubat' and version = 1;
grant select on first_stamp to authenticated;
insert into public.recipe_versions (recipe_id, version, body) values
  ('pgtap-pubat', 2, '{"title": "Pgtap pubat", "base_servings": 2, "main": "egg", "level": "easy", "total_minutes": 6, "ingredients": [], "steps": []}');
select pg_sleep(0.01);
select pg_temp.publish(2);
select is((select published_at from public.recipe_versions where recipe_id = 'pgtap-pubat' and version = 1), (select published_at from first_stamp),
  'publishing another version leaves the first one''s time');
select cmp_ok((select published_at from public.recipe_versions where recipe_id = 'pgtap-pubat' and version = 2), '>',
  (select published_at from first_stamp), 'the second version has its own, later, time');

insert into public.recipe_versions (recipe_id, version, body) values
  ('pgtap-pubat', 3, '{"title": "Pgtap pubat", "base_servings": 2, "main": "egg", "level": "easy", "total_minutes": 7, "ingredients": [], "steps": []}');
set local role authenticated;
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';
select throws_ok($$ update public.recipe_versions set published_at = now() where recipe_id = 'pgtap-pubat' and version = 3 $$,
  '42501', 'permission denied for table recipe_versions', 'an author cannot write the publish time of a draft');
select throws_ok($$ insert into public.recipe_versions (recipe_id, version, body, published_at) values ('pgtap-pubat', 4, '{}', now()) $$,
  '42501', 'permission denied for table recipe_versions', 'nor insert one');

select * from finish();
rollback;
