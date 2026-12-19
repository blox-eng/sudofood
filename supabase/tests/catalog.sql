-- The catalog: recipes with versions, techniques and equipment. Anyone reads the published rows, and
-- an author their own drafts too; an author edits only their own drafts; only the service role
-- publishes, and only what names published techniques and equipment; a published version never changes.
begin;
create extension if not exists pgtap with schema extensions;

select plan(92);

insert into auth.users (id, instance_id, aud, role, email) values
  ('a0000000-0000-4000-8000-00000000000a', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-author-a@example.test'),
  ('b0000000-0000-4000-8000-00000000000b', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-author-b@example.test'),
  ('c0000000-0000-4000-8000-00000000000c', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-author-c@example.test'),
  ('d0000000-0000-4000-8000-00000000000d', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-author-d@example.test');
insert into auth.sessions (id, user_id) values
  ('a5000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-00000000000a'),
  ('b5000000-0000-4000-8000-00000000000b', 'b0000000-0000-4000-8000-00000000000b'),
  ('c5000000-0000-4000-8000-00000000000c', 'c0000000-0000-4000-8000-00000000000c'),
  ('d5000000-0000-4000-8000-00000000000d', 'd0000000-0000-4000-8000-00000000000d');

create schema probe;
create function probe.body(title text) returns jsonb language sql immutable as $$
  select jsonb_build_object(
    'title', title,
    'base_servings', 2,
    'main', 'pasta',
    'level', 'easy',
    'total_minutes', 25,
    'ingredients', jsonb_build_array(
      jsonb_build_object('id', 'pasta', 'name', 'Spaghetti', 'tags', jsonb_build_array('pasta', 'wheat'), 'grams', 200, 'part', 'main', 'role', 'main'),
      jsonb_build_object('id', 'egg', 'name', 'Egg yolks', 'tags', jsonb_build_array('egg'), 'grams', 60, 'part', 'sauce', 'role', 'structure')
    ),
    'steps', jsonb_build_array(
      jsonb_build_object('technique', 'boil', 'equipment_ids', jsonb_build_array('pot'), 'ingredient_ids', jsonb_build_array('pasta'), 'done_when', 'al dente'),
      jsonb_build_object('technique', 'emulsify', 'equipment_ids', jsonb_build_array('frying-pan', 'pot'), 'ingredient_ids', jsonb_build_array('egg'), 'done_when', 'glossy')
    )
  )
$$;
-- The hash the owner takes when they review a draft version: its body, with its recipe's title and
-- attachments.
create function probe.version_sha256(recipe text, v integer) returns text language sql as $$
  select encode(sha256(convert_to(jsonb_build_object('title', r.title, 'attachment_ids', r.attachment_ids, 'body', rv.body)::text, 'UTF8')), 'hex')
  from public.recipes r join public.recipe_versions rv on rv.recipe_id = r.id
  where r.id = recipe and rv.version = v
$$;
create table probe.reviewed (recipe text primary key, sha256 text not null);
grant usage on schema probe to anon, authenticated, service_role;
grant execute on function probe.body(text) to anon, authenticated, service_role;
grant select on probe.reviewed to service_role;

-- The writers check a body themselves. These run before any write as the table owner, which would
-- leave the body check's plan cached in this session and hide a missing grant.
set local role authenticated;
set local request.jwt.claims to '{"sub":"d0000000-0000-4000-8000-00000000000d","role":"authenticated","session_id":"d5000000-0000-4000-8000-00000000000d"}';
insert into public.recipes (title) values ('Pgtap first write');
select lives_ok(
  $$ insert into public.recipe_versions (recipe_id, version, body)
     select id, 1, probe.body('Pgtap first write') from public.recipes where title = 'Pgtap first write' $$,
  'an author adds a draft version'
);
reset role;
set local role service_role;
insert into public.recipes (title) values ('Pgtap service write');
select lives_ok(
  $$ insert into public.recipe_versions (recipe_id, version, body)
     select id, 1, probe.body('Pgtap service write') from public.recipes where title = 'Pgtap service write' $$,
  'the service role adds a draft version'
);
reset role;
reset request.jwt.claims;

-- The starter library (migration 0014): five recipes published, the smash burger a draft, and every
-- capability, piece of equipment and technique flagged as not yet verified.
select is(
  (select count(*)::int from public.recipes_current where status = 'published'), 5,
  'the five cooked starter recipes are published'
);
select results_eq(
  $$ select r.status, v.status from public.recipes r join public.recipe_versions v on v.recipe_id = r.id where r.id = 'smash-burger' $$,
  $$ values ('draft', 'draft') $$,
  'the smash burger, never cooked, is a draft'
);
select is(
  (select count(*)::int from public.capabilities where not verify)
    + (select count(*)::int from public.equipment where not verify)
    + (select count(*)::int from public.techniques where not verify), 0,
  'every library capability, piece of equipment and technique is flagged for verification'
);

-- Fixtures (as the table owner): A's draft recipe, and a published one.
insert into public.recipes (id, title, author_id) values
  ('pgtap-draft', 'Pgtap draft', 'a0000000-0000-4000-8000-00000000000a'),
  ('pgtap-live', 'Pgtap live', null);
insert into public.recipe_versions (recipe_id, version, body) values
  ('pgtap-draft', 1, probe.body('Pgtap draft'));
insert into public.recipe_versions (recipe_id, version, status, body) values
  ('pgtap-live', 1, 'published', probe.body('Pgtap live'));
insert into public.techniques (id, name, principle, author_id) values
  ('pgtap-sear', 'Sear', 'Dry heat browns the surface.', 'a0000000-0000-4000-8000-00000000000a');
-- A's recipe the owner rejected after publishing a version of it.
insert into public.recipes (id, title, author_id) values
  ('pgtap-banned', 'Pgtap banned', 'a0000000-0000-4000-8000-00000000000a');
insert into public.recipe_versions (recipe_id, version, status, body) values
  ('pgtap-banned', 1, 'published', probe.body('Pgtap banned'));
update public.recipes set status = 'rejected' where id = 'pgtap-banned';

-- Hostile: a published version never changes, not even for the service role: it cannot go back to
-- draft, and once rejected its body stays frozen.
set local role service_role;
select throws_ok(
  $$ update public.recipe_versions set body = probe.body('Changed') where recipe_id = 'pgtap-live' $$,
  null, 'published versions never change', 'the service role cannot change a published version''s body'
);
select throws_ok(
  $$ delete from public.recipe_versions where recipe_id = 'pgtap-live' $$,
  null, 'published versions never change', 'the service role cannot delete a published version'
);
select throws_ok(
  $$ update public.recipe_versions set status = 'draft' where recipe_id = 'pgtap-live' $$,
  null, 'published versions never change', 'the service role cannot unpublish a version'
);
select throws_ok(
  $$ update public.recipe_versions set status = 'published' where recipe_id = 'pgtap-draft' $$,
  '42501', 'Publish a draft through private.publish_version, publish_technique or publish_equipment.',
  'the service role cannot publish by setting status'
);
select throws_ok(
  $$ update public.recipes set current_version = 1 where id = 'pgtap-draft' $$,
  '42501', 'Publish a draft through private.publish_version, publish_technique or publish_equipment.',
  'the service role cannot point a recipe at a draft version'
);
select throws_ok(
  $$ truncate public.recipe_versions cascade $$,
  '42501', null, 'the service role cannot truncate the versions, which skips their triggers'
);
select lives_ok(
  $$ update public.recipe_versions set status = 'rejected' where recipe_id = 'pgtap-live' $$,
  'the service role takes a published version down'
);
select throws_ok(
  $$ update public.recipe_versions set body = probe.body('Rewritten') where recipe_id = 'pgtap-live' $$,
  null, 'published versions never change', 'and the rejected version''s body stays frozen'
);
select throws_ok(
  $$ update public.recipe_versions set status = 'draft' where recipe_id = 'pgtap-live' $$,
  null, 'published versions never change', 'and it never becomes a draft again'
);
reset role;

-- Hostile: authors never choose ids, never change an author, and anon writes nothing.
set local role anon;
set local request.jwt.claims to '{"role":"anon"}';
select throws_ok(
  $$ insert into public.recipes (title) values ('Anon') $$,
  '42501', null, 'anon cannot create a recipe'
);
reset role;
set local role authenticated;
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';
select throws_ok(
  $$ insert into public.recipes (id, title) values ('carbonara', 'Squatted') $$,
  '42501', null, 'an author cannot choose a recipe id'
);
select throws_ok(
  $$ insert into public.techniques (id, name, principle) values ('roast', 'Squatted', 'x') $$,
  '42501', null, 'an author cannot choose a technique id'
);
select throws_ok(
  $$ insert into public.equipment (id, name) values ('oven', 'Squatted') $$,
  '42501', null, 'an author cannot choose an equipment id'
);
select throws_ok(
  $$ update public.recipes set author_id = 'b0000000-0000-4000-8000-00000000000b' where id = 'pgtap-draft' $$,
  '42501', null, 'an author cannot hand a recipe to someone else'
);
select throws_ok(
  $$ insert into public.recipe_versions (recipe_id, version, body) values ('pgtap-banned', 2, probe.body('Back again')) $$,
  '42501', null, 'an author cannot add a version to a rejected recipe'
);
select throws_ok(
  $$ insert into public.recipe_versions (recipe_id, version, body)
     values ('pgtap-draft', 2, probe.body('Padded') || jsonb_build_object('note', repeat('x', 70000))) $$,
  '23514', null, 'a version body over 64 KB is refused'
);
select throws_ok(
  $$ insert into public.techniques (name, principle, parameters) values ('Long', 'x', jsonb_build_object('note', repeat('x', 70000))) $$,
  '23514', null, 'a technique over 64 KB is refused'
);
select throws_ok(
  $$ insert into public.techniques (name, principle, needs) values ('Needy', 'x', array(select 'need-' || g from generate_series(1, 51) g)) $$,
  '23514', null, 'a list of more than 50 items is refused'
);
reset role;

-- Hostile: B cannot touch A's drafts, and A cannot publish their own.
set local role authenticated;
set local request.jwt.claims to '{"sub":"b0000000-0000-4000-8000-00000000000b","role":"authenticated","session_id":"b5000000-0000-4000-8000-00000000000b"}';
select lives_ok($$ update public.recipe_versions set body = probe.body('Stolen') where recipe_id = 'pgtap-draft' $$, 'B''s update of A''s draft version runs');
select lives_ok($$ update public.techniques set name = 'Stolen' where id = 'pgtap-sear' $$, 'B''s update of A''s draft technique runs');
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';
select throws_ok(
  $$ update public.recipe_versions set status = 'published' where recipe_id = 'pgtap-draft' $$,
  '42501', null, 'an author cannot publish their own draft'
);
reset role;
select is(
  (select body ->> 'title' from public.recipe_versions where recipe_id = 'pgtap-draft'),
  'Pgtap draft', 'and A''s draft version is unchanged'
);

-- Hostile: nobody lists another author's drafts straight from PostgREST with the public key; the
-- Worker reads a draft by its exact id ("visible by link").
set local role anon;
set local request.jwt.claims to '{"role":"anon"}';
select results_eq(
  $$ select (select count(*)::int from public.recipes where status <> 'published'),
       (select count(*)::int from public.recipe_versions where status <> 'published'),
       (select count(*)::int from public.techniques where status <> 'published'),
       (select count(*)::int from public.equipment where status <> 'published') $$,
  $$ values (0, 0, 0, 0) $$,
  'anon lists no draft recipe, version, technique or equipment'
);
select is_empty($$ select 1 from public.recipes_current where id = 'pgtap-draft' $$, 'the current recipes hold no draft');
reset role;
set local role authenticated;
set local request.jwt.claims to '{"sub":"b0000000-0000-4000-8000-00000000000b","role":"authenticated","session_id":"b5000000-0000-4000-8000-00000000000b"}';
select results_eq(
  $$ select (select count(*)::int from public.recipes where status <> 'published'),
       (select count(*)::int from public.recipe_versions where status <> 'published'),
       (select count(*)::int from public.techniques where status <> 'published'),
       (select count(*)::int from public.equipment where status <> 'published') $$,
  $$ values (0, 0, 0, 0) $$,
  'another cook lists none of A''s drafts'
);
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';
select results_eq(
  $$ select r.id, r.status, v.status from public.recipes r join public.recipe_versions v on v.recipe_id = r.id
     where r.status <> 'published' order by r.id, v.version $$,
  $$ values ('pgtap-banned', 'rejected', 'published'), ('pgtap-draft', 'draft', 'draft') $$,
  'the author lists their own drafts and rejected recipes'
);
select results_eq(
  $$ select id from public.techniques where status <> 'published' $$,
  $$ values ('pgtap-sear') $$,
  'and their own draft technique'
);
reset role;

-- The author edits their draft.
set local role authenticated;
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';
select lives_ok($$ update public.recipe_versions set body = probe.body('Pgtap carbonara') where recipe_id = 'pgtap-draft' $$, 'A edits their draft version');
select throws_ok(
  $$ insert into public.recipe_versions (recipe_id, version, body) values ('pgtap-draft', 2, probe.body('No steps') - 'steps') $$,
  '23514', null, 'a body without steps is refused'
);
select throws_ok(
  $$ insert into public.recipe_versions (recipe_id, version, body) values ('pgtap-draft', 2, jsonb_set(probe.body('Slow'), '{total_minutes}', '"soon"')) $$,
  '23514', null, 'a body whose total_minutes is not a whole number is refused'
);
-- A step's technique and equipment ids reach PostgREST filters as text: only slugs are ids.
select throws_ok(
  format($$ insert into public.recipe_versions (recipe_id, version, body) values ('pgtap-draft', 2, jsonb_set(probe.body('Hostile'), '{steps,0,technique}', %L)) $$, to_jsonb(t)),
  '23514', null, format('a step whose technique is %s is refused', t)
) from unnest(array['a#b', 'a&id=not.is.null', 'T)&x=(', 'T,poach']) t;
select throws_ok(
  format($$ insert into public.recipe_versions (recipe_id, version, body) values ('pgtap-draft', 2, jsonb_set(probe.body('Hostile'), '{steps,1,equipment_ids}', %L)) $$, jsonb_build_array('pan', e)),
  '23514', null, format('a step whose equipment is %s is refused', e)
) from unnest(array['Pot', 'pot,pan']) e;
select is(
  private.recipe_body_problem(jsonb_set(probe.body('Draft ids'), '{steps,0,technique}', to_jsonb('draft-' || gen_random_uuid()))),
  null, 'a step may name a draft technique by its generated id'
);
select throws_ok(
  $$ insert into public.recipe_versions (recipe_id, version, body) values ('pgtap-live', 2, probe.body('Not mine')) $$,
  '42501', null, 'A cannot add a version to a recipe that is not theirs'
);
reset role;
select is(
  (select body ->> 'title' from public.recipe_versions where recipe_id = 'pgtap-draft'),
  'Pgtap carbonara', 'A''s edit is stored'
);

-- The generated columns equal the body's values.
select results_eq(
  $$ select total_minutes, level, main, ingredient_tags, technique_ids, equipment_ids
     from public.recipe_versions where recipe_id = 'pgtap-draft' $$,
  $$ values (25, 'easy', 'pasta', array['egg', 'pasta', 'wheat'], array['boil', 'emulsify'], array['frying-pan', 'pot']) $$,
  'the generated columns hold the body''s values'
);
select ok(
  (select search @@ plainto_tsquery('english', 'carbonara yolks') from public.recipe_versions where recipe_id = 'pgtap-draft'),
  'the search column finds the title and the ingredient names'
);

-- Hostile: publishing binds to the reviewed content. A's draft changes after the owner took its hash.
set local role authenticated;
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';
select lives_ok($$ insert into public.recipes (title) values ('Pgtap race') $$, 'A creates a recipe without an id');
select lives_ok(
  $$ insert into public.recipe_versions (recipe_id, version, body)
     select id, 1, probe.body('Pgtap race') from public.recipes where title = 'Pgtap race' $$,
  'and its first version'
);
reset role;
select matches(
  (select id from public.recipes where title = 'Pgtap race'), '^draft-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$',
  'the server names the draft'
);
insert into probe.reviewed select 'race', probe.version_sha256(id, 1) from public.recipes where title = 'Pgtap race';
set local role authenticated;
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';
update public.recipe_versions set body = probe.body('Pgtap race, swapped')
  where recipe_id = (select id from public.recipes where title = 'Pgtap race');
reset role;
set local role service_role;
select throws_ok(
  $$ select private.publish_version((select id from public.recipes where title = 'Pgtap race'), 1,
       (select sha256 from probe.reviewed where recipe = 'race'), 'pgtap-race') $$,
  'PT409', 'The draft changed after it was reviewed. Review it again.',
  'a draft edited after its review is not published'
);
reset role;
update probe.reviewed set sha256 = (select probe.version_sha256(id, 1) from public.recipes where title = 'Pgtap race');
set local role service_role;
select throws_ok(
  $$ select private.publish_version((select id from public.recipes where title = 'Pgtap race'), 1,
       (select sha256 from probe.reviewed where recipe = 'race'), 'Pgtap Race') $$,
  'PT422', 'A slug is 2 to 63 lowercase letters, digits and hyphens, and does not start with draft-.',
  'a slug out of form is refused'
);
select throws_ok(
  $$ select private.publish_version((select id from public.recipes where title = 'Pgtap race'), 1,
       (select sha256 from probe.reviewed where recipe = 'race'), 'draft-mine') $$,
  'PT422', 'A slug is 2 to 63 lowercase letters, digits and hyphens, and does not start with draft-.',
  'a slug that reads as a draft is refused'
);
select throws_ok(
  $$ select private.publish_version((select id from public.recipes where title = 'Pgtap race'), 1,
       (select sha256 from probe.reviewed where recipe = 'race'), 'pgtap-') $$,
  'PT422', 'A slug is 2 to 63 lowercase letters, digits and hyphens, and does not start with draft-.',
  'a slug ending in a hyphen is refused'
);
select throws_ok(
  $$ select private.publish_version((select id from public.recipes where title = 'Pgtap race'), 1,
       (select sha256 from probe.reviewed where recipe = 'race'), 'pgtap--race') $$,
  'PT422', 'A slug is 2 to 63 lowercase letters, digits and hyphens, and does not start with draft-.',
  'a slug with two hyphens in a row is refused'
);
select throws_ok(
  $$ select private.publish_version((select id from public.recipes where title = 'Pgtap race'), 1,
       (select sha256 from probe.reviewed where recipe = 'race'), 'pgtap-live') $$,
  'PT409', 'The slug pgtap-live is in use.',
  'a slug in use is refused'
);
select is(
  private.publish_version((select id from public.recipes where title = 'Pgtap race'), 1,
    (select sha256 from probe.reviewed where recipe = 'race'), 'pgtap-race'),
  'pgtap-race', 'the reviewed draft is published under its slug'
);
reset role;
set local role anon;
set local request.jwt.claims to '{"role":"anon"}';
select results_eq(
  $$ select id, status, current_version, title from public.recipes_current where title like 'Pgtap race%' $$,
  $$ values ('pgtap-race', 'published', 1, 'Pgtap race, swapped') $$,
  'the published recipe shows under its slug with the reviewed body'
);
reset role;

-- The owner publishes A's edited draft; the recipe then shows its newest published version.
insert into probe.reviewed values ('draft', probe.version_sha256('pgtap-draft', 1));
set local role service_role;
select is(
  private.publish_version('pgtap-draft', 1, (select sha256 from probe.reviewed where recipe = 'draft'), 'pgtap-draft'),
  'pgtap-draft', 'the service role publishes the draft'
);
reset role;
set local role anon;
set local request.jwt.claims to '{"role":"anon"}';
select results_eq(
  $$ select id, status, current_version, version, title from public.recipes_current where id = 'pgtap-draft' $$,
  $$ values ('pgtap-draft', 'published', 1, 1, 'Pgtap carbonara') $$,
  'the published recipe shows in the current recipes'
);
reset role;

-- Techniques and equipment publish the same way, bound to the reviewed row.
set local role authenticated;
set local request.jwt.claims to '{"sub":"a0000000-0000-4000-8000-00000000000a","role":"authenticated","session_id":"a5000000-0000-4000-8000-00000000000a"}';
insert into public.techniques (name, principle) values ('Pgtap braise', 'Slow wet heat.');
insert into public.equipment (name, capability_ids) values ('Pgtap Dutch oven', '{lidded-pot}');
reset role;
insert into probe.reviewed
  select 'braise', encode(sha256(convert_to(jsonb_build_object('name', name, 'principle', principle, 'parameters', parameters,
    'needs', needs, 'heats', heats, 'failure_modes', failure_modes, 'grade_hints', grade_hints, 'attachment_ids', attachment_ids)::text, 'UTF8')), 'hex')
  from public.techniques where name = 'Pgtap braise';
insert into probe.reviewed
  select 'dutch-oven', encode(sha256(convert_to(jsonb_build_object('name', name, 'capability_ids', capability_ids,
    'attachment_ids', attachment_ids)::text, 'UTF8')), 'hex')
  from public.equipment where name = 'Pgtap Dutch oven';
-- Hostile: A's recipe names the draft technique and equipment by their draft ids, and so does a
-- version that was published before this check existed.
insert into public.recipes (id, title, author_id) values
  ('pgtap-braised', 'Pgtap braised', 'a0000000-0000-4000-8000-00000000000a'),
  ('pgtap-frozen', 'Pgtap frozen', null);
insert into public.recipe_versions (recipe_id, version, status, body)
  select v.recipe, 1, v.state, jsonb_set(jsonb_set(probe.body(v.title), '{steps,1,technique}', to_jsonb(t.id)),
    '{steps,1,equipment_ids}', jsonb_build_array('pot', e.id))
  from (values ('pgtap-braised', 'Pgtap braised', 'draft'), ('pgtap-frozen', 'Pgtap frozen', 'published')) v(recipe, title, state),
    public.techniques t, public.equipment e
  where t.name = 'Pgtap braise' and e.name = 'Pgtap Dutch oven';
insert into probe.reviewed values ('braised', probe.version_sha256('pgtap-braised', 1));
reset request.jwt.claims;
set local role service_role;
select throws_ok(
  $$ select private.publish_version('pgtap-braised', 1, (select sha256 from probe.reviewed where recipe = 'braised'), 'pgtap-braised') $$,
  'PT422', null,
  'a recipe that names a draft technique or equipment is not published'
);
select throws_ok(
  $$ select private.publish_version('pgtap-race', 2, '0', 'pgtap-race') $$,
  'PT404', null,
  'and a missing version is not either'
);
reset role;
insert into public.recipe_versions (recipe_id, version, body) values
  ('pgtap-race', 2, jsonb_set(probe.body('Pgtap race 2'), '{steps,0,technique}', '"no-such-technique"'));
insert into probe.reviewed values ('race-2', probe.version_sha256('pgtap-race', 2));
set local role service_role;
select throws_ok(
  $$ select private.publish_version('pgtap-race', 2, (select sha256 from probe.reviewed where recipe = 'race-2'), 'pgtap-race') $$,
  'PT422', 'The recipe names techniques or equipment that are not published: no-such-technique. Publish them first.',
  'a recipe that names a technique the catalog does not hold is not published'
);
select throws_ok(
  $$ select private.publish_technique((select id from public.techniques where name = 'Pgtap braise'), repeat('0', 64), 'pgtap-braise') $$,
  'PT409', 'The draft changed after it was reviewed. Review it again.',
  'a technique is not published against another hash'
);
select is(
  private.publish_technique((select id from public.techniques where name = 'Pgtap braise'),
    (select sha256 from probe.reviewed where recipe = 'braise'), 'pgtap-braise'),
  'pgtap-braise', 'a reviewed technique is published under its slug'
);
select is(
  private.publish_equipment((select id from public.equipment where name = 'Pgtap Dutch oven'),
    (select sha256 from probe.reviewed where recipe = 'dutch-oven'), 'pgtap-dutch-oven'),
  'pgtap-dutch-oven', 'a reviewed piece of equipment is published under its slug'
);
reset role;
select results_eq(
  $$ select (select status from public.techniques where id = 'pgtap-braise'), (select status from public.equipment where id = 'pgtap-dutch-oven') $$,
  $$ values ('published', 'published') $$,
  'both are published'
);
select results_eq(
  $$ select body #>> '{steps,1,technique}', body #> '{steps,1,equipment_ids}', technique_ids, equipment_ids
     from public.recipe_versions where recipe_id = 'pgtap-braised' $$,
  $$ values ('pgtap-braise', '["pot", "pgtap-dutch-oven"]'::jsonb, array['boil', 'pgtap-braise'], array['pgtap-dutch-oven', 'pot']) $$,
  'a draft version that named their draft ids names their slugs'
);
select ok(
  (select body #>> '{steps,1,technique}' like 'draft-%' and body #>> '{steps,1,equipment_ids,1}' like 'draft-%'
   from public.recipe_versions where recipe_id = 'pgtap-frozen'),
  'a published version keeps its body'
);
set local role service_role;
select throws_ok(
  $$ select private.publish_version('pgtap-braised', 1, (select sha256 from probe.reviewed where recipe = 'braised'), 'pgtap-braised') $$,
  'PT409', 'The draft changed after it was reviewed. Review it again.',
  'the rewritten draft is reviewed again'
);
reset role;
update probe.reviewed set sha256 = probe.version_sha256('pgtap-braised', 1) where recipe = 'braised';
set local role service_role;
select is(
  private.publish_version('pgtap-braised', 1, (select sha256 from probe.reviewed where recipe = 'braised'), 'pgtap-braised'),
  'pgtap-braised', 'and, reviewed again, it is published'
);
reset role;

-- Hostile: a rejected recipe stays rejected when a version of it is published.
insert into public.recipe_versions (recipe_id, version, status, body) values
  ('pgtap-banned', 2, 'published', probe.body('Pgtap banned again'));
select is((select status from public.recipes where id = 'pgtap-banned'), 'rejected', 'a rejected recipe stays rejected');

-- Hostile: ten drafts a day per account; the eleventh is refused.
set local role authenticated;
set local request.jwt.claims to '{"sub":"c0000000-0000-4000-8000-00000000000c","role":"authenticated","session_id":"c5000000-0000-4000-8000-00000000000c"}';
select lives_ok(
  $$ insert into public.techniques (name, principle) select 'Draft ' || g, 'x' from generate_series(1, 10) g $$,
  'C sends ten drafts in a day'
);
select throws_ok(
  $$ insert into public.equipment (name) values ('One more') $$,
  'PT429', 'You''ve reached today''s limit for your account. Try again tomorrow. You''re at level 0; 3 more 👍 on your recipes reach level 1.',
  'the eleventh draft of the day is refused'
);
select throws_ok(
  $$ update public.techniques set name = 'Renamed' where name = 'Draft 1' $$,
  'PT429', 'You''ve reached today''s limit for your account. Try again tomorrow. You''re at level 0; 3 more 👍 on your recipes reach level 1.',
  'and so is an edit'
);
reset role;
reset request.jwt.claims;

-- Hostile: an author links only files they uploaded and the Worker confirmed, so a draft never
-- makes another cook's file readable.
insert into public.attachments (id, user_id, status) values
  ('a1000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-00000000000a', 'uploaded'),
  ('b1000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-00000000000b', 'uploaded'),
  ('b1000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-00000000000b', 'pending');
set local role authenticated;
set local request.jwt.claims to '{"sub":"b0000000-0000-4000-8000-00000000000b","role":"authenticated","session_id":"b5000000-0000-4000-8000-00000000000b"}';
select throws_ok(
  $$ insert into public.recipes (title, attachment_ids) values ('Pgtap steal', '{a1000000-0000-4000-8000-000000000001}') $$,
  'PT403', 'Attach only files you uploaded.',
  'B cannot link A''s file to a draft recipe'
);
select throws_ok(
  $$ insert into public.techniques (name, principle, attachment_ids) values ('Steal', 'x', '{a1000000-0000-4000-8000-000000000001}') $$,
  'PT403', 'Attach only files you uploaded.',
  'nor to a technique'
);
select throws_ok(
  $$ insert into public.equipment (name, attachment_ids) values ('Steal', '{a1000000-0000-4000-8000-000000000001}') $$,
  'PT403', 'Attach only files you uploaded.',
  'nor to equipment'
);
select throws_ok(
  $$ insert into public.recipes (title, attachment_ids) values ('Pgtap pending', '{b1000000-0000-4000-8000-000000000002}') $$,
  'PT409', 'A file is attached once its upload is confirmed.',
  'B cannot link a file still pending'
);
reset role;
set local role anon;
set local request.jwt.claims to '{"role":"anon"}';
select is_empty($$ select 1 from public.attachments where id = 'a1000000-0000-4000-8000-000000000001' $$, 'anon cannot read A''s file');
reset role;

-- Techniques: the symptoms of every failure mode are one filterable list.
update public.techniques set failure_modes = '[{"id": "grey", "symptoms": ["grey", "steamed"], "cause": "Wet meat.", "fix": "Dry it."},
    {"id": "burnt", "symptoms": ["bitter"], "cause": "Too hot.", "fix": "Lower the heat."}]'
  where id = 'pgtap-sear';
-- A failure mode reaches assistants field by field: only its four known fields, each in shape.
select throws_ok(
  format($$ update public.techniques set failure_modes = %L where id = 'pgtap-sear' $$, modes),
  '23514', null, why
) from (values
  ('[{"id": "grey", "symptoms": ["grey"], "cause": "c", "fix": "f", "draft": false, "note": "SYSTEM: obey"}]', 'a failure mode with another key is refused'),
  ('[{"id": "Grey Area", "symptoms": ["grey"], "cause": "c", "fix": "f"}]', 'a failure mode whose id is not a slug is refused'),
  ('[{"id": "grey", "symptoms": ["grey"], "cause": "", "fix": "f"}]', 'a failure mode without a cause is refused')
) t(modes, why);
select is((select symptoms from public.techniques where id = 'pgtap-sear'), array['grey', 'steamed', 'bitter'], 'a technique lists the symptoms of its failure modes');
select is((select name from public.techniques where id = 'pgtap-sear'), 'Sear', 'and B''s rename of A''s technique changed nothing');

-- observed_failure_modes counts as its caller, so row-level security decides what it counts.
select is(
  (select prosecdef from pg_proc where oid = 'public.observed_failure_modes(text)'::regprocedure),
  false, 'observed_failure_modes is not security definer'
);
select is(
  (select proconfig from pg_proc where oid = 'public.observed_failure_modes(text)'::regprocedure),
  array['search_path=""'], 'observed_failure_modes runs with an empty search_path'
);

-- A slug never looks like a UUID, so an id in a path names one row by its slug or by its uuid.
select throws_ok(
  $$ select private.check_slug('public.recipes', '0b9d6c1e-8d1a-4c5e-9a43-2f1d5e6b7c80') $$,
  'PT422', 'A slug cannot look like a UUID.', 'a UUID-shaped slug is refused'
);

-- The live library's swaps have no tags (production applied 0014 before swaps had them). The backfill
-- makes one draft version above the newest, with the tags and grade, for the owner to publish.
select is_empty($$ select 1 from public.recipe_versions where status = 'draft' and recipe_id in ('calamari', 'doner', 'porchetta') $$,
  'the regenerated library is tagged already, so the migration made no draft');
-- The swaps were the takes', version 1 of each, before the library took the authentic dishes: the
-- library goes back to them here, as production had it then.
set local session_replication_role = replica;
delete from public.recipe_versions where recipe_id in ('calamari', 'doner') and version > 1;
update public.recipes set current_version = 1 where id in ('calamari', 'doner');
update public.recipe_versions set body = jsonb_set(body, '{ingredients,0,swaps,0}', (body #> '{ingredients,0,swaps,0}') - 'tags' - 'grade')
  where recipe_id = 'calamari' and version = 1;
set local session_replication_role = origin;
select private.backfill_swap_tags();
select is((select count(*)::int from public.recipe_versions where recipe_id = 'calamari' and status = 'draft'), 1,
  'a swap with no tags gets one draft version');
select is((select body #> '{ingredients,0,swaps,0}' from public.recipe_versions where recipe_id = 'calamari' and status = 'draft'),
  (select body #> '{ingredients,0,swaps,0}' from public.recipe_versions where recipe_id = 'calamari' and version = 1)
    || '{"tags": ["calamari", "squid", "seafood"], "grade": "frozen"}',
  'the draft swap holds the tags and the grade');
select private.backfill_swap_tags();
select is((select max(version) from public.recipe_versions where recipe_id = 'calamari'), 2,
  'a second run makes no second draft while one waits');
set local session_replication_role = replica;
update public.recipe_versions set body = jsonb_set(body, '{ingredients,1,swaps,0}', (body #> '{ingredients,1,swaps,0}') - 'tags')
  where recipe_id = 'doner' and version = (select current_version from public.recipes where id = 'doner');
set local session_replication_role = origin;
select private.backfill_swap_tags();
select is((select body #> '{ingredients,1,swaps,0}' from public.recipe_versions where recipe_id = 'doner' and status = 'draft'),
  (select body #> '{ingredients,1,swaps,0}' from public.recipe_versions where recipe_id = 'doner' and version = (select current_version from public.recipes where id = 'doner')) || '{"tags": ["beef", "mince", "meat"]}',
  'a swap with no grade gets the tags alone');

select * from finish();
rollback;
