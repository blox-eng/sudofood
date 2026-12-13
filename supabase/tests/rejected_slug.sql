-- A rejected recipe that was never published gives up its slug. A starter-library draft is born with
-- its slug as its id, so a rejection left the slug held and publish_version answered PT409 for any
-- other draft (smash-burger, 2026-12-11).
begin;
create extension if not exists pgtap with schema extensions;

select plan(5);

create function pg_temp.sha(recipe text) returns text language sql as $$
  select encode(sha256(convert_to(jsonb_build_object('title', r.title, 'attachment_ids', r.attachment_ids, 'body', rv.body)::text, 'UTF8')), 'hex')
  from public.recipes r join public.recipe_versions rv on rv.recipe_id = r.id
  where r.id = recipe and rv.version = 1
$$;

-- Fixtures, as the table owner.
insert into public.recipes (id, title) values
  ('pgtap-held', 'Pgtap held'),
  ('draft-0a000000-0000-4000-8000-0000000000a1', 'Pgtap other'),
  ('draft-0a000000-0000-4000-8000-0000000000a2', 'Pgtap another'),
  ('draft-0a000000-0000-4000-8000-0000000000a3', 'Pgtap cook draft'),
  ('pgtap-kept', 'Pgtap kept');
insert into public.recipe_versions (recipe_id, version, status, body)
select r.id, 1, case when r.id = 'pgtap-kept' then 'published' else 'draft' end,
  jsonb_build_object('title', r.title, 'base_servings', 2, 'main', 'egg', 'level', 'easy', 'total_minutes', 5, 'ingredients', '[]'::jsonb, 'steps', '[]'::jsonb)
from public.recipes r where r.id in ('pgtap-held', 'pgtap-kept') or r.id like 'draft-0a000000-%';
insert into public.recipe_versions (recipe_id, version, body)
  select 'pgtap-kept', 2, body from public.recipe_versions where recipe_id = 'pgtap-kept' and version = 1;

select uuid as held_uuid from public.recipes where id = 'pgtap-held' \gset
select pg_temp.sha('draft-0a000000-0000-4000-8000-0000000000a1') as sha_other \gset
select pg_temp.sha('draft-0a000000-0000-4000-8000-0000000000a2') as sha_another \gset

-- Reject the way the API does.
set local role service_role;
update public.recipe_versions set status = 'rejected' where recipe_id = 'pgtap-held' and version = 1 and status = 'draft';
update public.recipes set status = 'rejected' where id = 'pgtap-held' and status = 'draft';

select lives_ok(
  format($$ select private.publish_version('draft-0a000000-0000-4000-8000-0000000000a1', 1, %L, 'pgtap-held') $$, :'sha_other'),
  'a slug held only by a rejected, never-published draft is free'
);
reset role;
select results_eq(
  format($$ select status, id ~ '^draft-' from public.recipes where uuid = %L $$, :'held_uuid'),
  $$ values ('rejected'::text, true) $$,
  'the rejected draft keeps its uuid under a draft id'
);

-- A published recipe's newer draft is rejected: the recipe row stays published and keeps its slug.
set local role service_role;
update public.recipe_versions set status = 'rejected' where recipe_id = 'pgtap-kept' and version = 2 and status = 'draft';
update public.recipes set status = 'rejected' where id = 'pgtap-kept' and status = 'draft';
select throws_ok(
  format($$ select private.publish_version('draft-0a000000-0000-4000-8000-0000000000a2', 1, %L, 'pgtap-kept') $$, :'sha_another'),
  'PT409', 'The slug pgtap-kept is in use.',
  'a published recipe keeps its slug after its newer draft is rejected'
);

update public.recipe_versions set status = 'rejected' where recipe_id = 'draft-0a000000-0000-4000-8000-0000000000a3' and version = 1 and status = 'draft';
update public.recipes set status = 'rejected' where id = 'draft-0a000000-0000-4000-8000-0000000000a3' and status = 'draft';
reset role;
select is(
  (select id from public.recipes where title = 'Pgtap cook draft'),
  'draft-0a000000-0000-4000-8000-0000000000a3',
  'a rejected cook draft keeps its id'
);
select is((select status from public.recipes where id = 'pgtap-kept'), 'published', 'the published recipe stays published');

select * from finish();
rollback;
