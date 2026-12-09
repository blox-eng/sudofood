-- The catalog: recipes with versions, techniques and equipment. Anyone reads every row; an author
-- edits only their own drafts; only the service role publishes; a published version never changes.
begin;
create extension if not exists pgtap with schema extensions;

select plan(19);

insert into auth.users (id, instance_id, aud, role, email) values
  ('a0000000-0000-4000-8000-00000000000a', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-author-a@example.test'),
  ('b0000000-0000-4000-8000-00000000000b', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-author-b@example.test');
insert into auth.sessions (id, user_id) values
  ('a5000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-00000000000a'),
  ('b5000000-0000-4000-8000-00000000000b', 'b0000000-0000-4000-8000-00000000000b');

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
      jsonb_build_object('technique', 'emulsify', 'equipment_ids', jsonb_build_array('pan', 'pot'), 'ingredient_ids', jsonb_build_array('egg'), 'done_when', 'glossy')
    )
  )
$$;
grant usage on schema probe to anon, authenticated, service_role;
grant execute on function probe.body(text) to anon, authenticated, service_role;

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

-- Hostile: a published version never changes, not even for the service role.
set local role service_role;
select throws_ok(
  $$ update public.recipe_versions set body = probe.body('Changed') where recipe_id = 'pgtap-live' $$,
  null, 'published versions never change', 'the service role cannot change a published version''s body'
);
select throws_ok(
  $$ delete from public.recipe_versions where recipe_id = 'pgtap-live' $$,
  null, 'published versions never change', 'the service role cannot delete a published version'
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

-- Hostile: a draft is readable by its id, and never in the current recipes.
set local role anon;
set local request.jwt.claims to '{"role":"anon"}';
select results_eq(
  $$ select r.status, v.status from public.recipes r join public.recipe_versions v on v.recipe_id = r.id where r.id = 'pgtap-draft' $$,
  $$ values ('draft', 'draft') $$,
  'anon reads a draft by its id, marked draft'
);
select is_empty($$ select 1 from public.recipes_current where id = 'pgtap-draft' $$, 'the current recipes hold no draft');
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
  $$ values (25, 'easy', 'pasta', array['egg', 'pasta', 'wheat'], array['boil', 'emulsify'], array['pan', 'pot']) $$,
  'the generated columns hold the body''s values'
);
select ok(
  (select search @@ plainto_tsquery('english', 'carbonara yolks') from public.recipe_versions where recipe_id = 'pgtap-draft'),
  'the search column finds the title and the ingredient names'
);

-- Publishing is a service-role update of status; the recipe then shows its newest published version.
set local role service_role;
select lives_ok($$ update public.recipe_versions set status = 'published' where recipe_id = 'pgtap-draft' and version = 1 $$, 'the service role publishes the draft');
reset role;
set local role anon;
set local request.jwt.claims to '{"role":"anon"}';
select results_eq(
  $$ select id, status, current_version, version, title from public.recipes_current where id = 'pgtap-draft' $$,
  $$ values ('pgtap-draft', 'published', 1, 1, 'Pgtap carbonara') $$,
  'the published recipe shows in the current recipes'
);
reset role;

-- Techniques: the symptoms of every failure mode are one filterable list.
update public.techniques set failure_modes = '[{"id": "grey", "symptoms": ["grey", "steamed"]}, {"id": "burnt", "symptoms": ["bitter"]}]'
  where id = 'pgtap-sear';
select is((select symptoms from public.techniques where id = 'pgtap-sear'), array['grey', 'steamed', 'bitter'], 'a technique lists the symptoms of its failure modes');
select is((select name from public.techniques where id = 'pgtap-sear'), 'Sear', 'and B''s rename of A''s technique changed nothing');

select * from finish();
rollback;
