-- A new recipe is one draft. create_recipe_draft writes the recipe and its version 1 in one
-- transaction, and both tables count drafts: before 0033 a new recipe spent 2 of the account's
-- 10 a day, so a cook was stopped after 5 recipes (2026-12-13).
begin;
create extension if not exists pgtap with schema extensions;

select plan(4);

insert into auth.users (id, instance_id, aud, role, email) values
  ('d0000000-0000-4000-8000-0000000000d0', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-once@example.test');
insert into auth.sessions (id, user_id) values ('d5000000-0000-4000-8000-0000000000d0', 'd0000000-0000-4000-8000-0000000000d0');
insert into public.profiles (user_id, handle) values ('d0000000-0000-4000-8000-0000000000d0', 'pgtap_once');

create temp table saved_cap on commit drop as select value from private.settings where key = 'limit_draft_per_day';
create function pg_temp.drafts() returns bigint language sql as $$
  select count(*) from private.write_ledger l
  where l.kind = 'draft' and l.user_id = 'd0000000-0000-4000-8000-0000000000d0' and l.at >= private.since_midnight()
$$;
select set_config('request.jwt.claims', '{"sub":"d0000000-0000-4000-8000-0000000000d0","role":"authenticated","session_id":"d5000000-0000-4000-8000-0000000000d0"}', true);

set local role authenticated;
select public.create_recipe_draft('Once soup', '{}', '{"title": "Once soup", "base_servings": 2, "main": "leek", "level": "easy", "total_minutes": 20, "ingredients": [], "steps": []}');
reset role;
select is(pg_temp.drafts(), 1::bigint, 'a new recipe counts as one draft, not one per table it writes');

-- One draft left today: the next recipe still fits.
update private.settings set value = (pg_temp.drafts() + 1)::text where key = 'limit_draft_per_day';
set local role authenticated;
select lives_ok(
  $$ select public.create_recipe_draft('Once stew', '{}', '{"title": "Once stew", "base_servings": 2, "main": "beef", "level": "easy", "total_minutes": 90, "ingredients": [], "steps": []}') $$,
  'the last draft of the day is a whole recipe'
);
select throws_ok(
  $$ select public.create_recipe_draft('Once more', '{}', '{"title": "Once more", "base_servings": 2, "main": "egg", "level": "easy", "total_minutes": 5, "ingredients": [], "steps": []}') $$,
  'PT429', 'You''ve reached today''s limit for your account. Try again tomorrow. You''re at level 0; 3 more 👍 on your recipes reach level 1.',
  'a recipe past the cap is still refused'
);
reset role;

-- Hostile: a version added to a recipe the cook made earlier is a draft of its own.
update private.settings set value = '1000' where key = 'limit_draft_per_day';
insert into public.recipes (id, title, author_id, created_at)
  values ('draft-pgtap-older', 'Older', 'd0000000-0000-4000-8000-0000000000d0', now() - interval '1 hour');
select pg_temp.drafts() as before \gset
set local role authenticated;
insert into public.recipe_versions (recipe_id, version, body)
  values ('draft-pgtap-older', 1, '{"title": "Older", "base_servings": 2, "main": "egg", "level": "easy", "total_minutes": 5, "ingredients": [], "steps": []}');
reset role;
select is(pg_temp.drafts(), (:before + 1)::bigint, 'a version of an earlier recipe still counts as a draft');
update private.settings s set value = saved.value from saved_cap saved where s.key = 'limit_draft_per_day';

select * from finish();
rollback;
