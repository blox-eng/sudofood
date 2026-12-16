-- A recipe page's two reads (0038): the done cooks' photos, and the recipe's family. The tables are
-- emptied first, inside the transaction, so the seed's rows do not count.
begin;
create extension if not exists pgtap with schema extensions;

select plan(41);

set local client_min_messages = warning;
truncate auth.users, public.recipes, public.cooks, public.attachments cascade;

insert into auth.users (id, instance_id, aud, role, email) values
  ('a0000000-0000-4000-8000-00000000000a', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-reads-a@example.test');
insert into public.profiles (user_id, handle) values ('a0000000-0000-4000-8000-00000000000a', 'pgtap_reads_a');
insert into public.attachments (id, user_id, status)
  select ('a1000000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid, 'a0000000-0000-4000-8000-00000000000a', 'uploaded'
  from generate_series(1, 12) n;

-- Recipes: carbonara (cooks), other (another recipe's cook); porchetta with variations below.
insert into public.recipes (id, title) values
  ('carbonara', 'Pgtap carbonara'), ('other', 'Pgtap other'), ('porchetta', 'Pgtap porchetta'),
  ('alpha', 'Pgtap alpha'), ('bravo', 'Pgtap bravo'), ('charlie', 'Pgtap charlie'), ('delta', 'Pgtap delta'), ('echo', 'Pgtap echo');
insert into public.recipe_versions (recipe_id, version, status, body)
  select r, 1, 'published', ('{"title": "' || t || '", "base_servings": 2, "main": "pasta", "level": "easy",
    "total_minutes": 20, "ingredients": [], "steps": []}')::jsonb
  from (values ('carbonara', 'Carbonara'), ('other', 'Other'), ('porchetta', 'Porchetta'), ('alpha', 'Alpha'),
    ('bravo', 'Secret rejected title'), ('charlie', 'Charlie'), ('delta', 'Delta'), ('echo', 'Echo')) v (r, t);

-- porchetta > alpha > delta > echo; porchetta > bravo (rejected) > charlie
update public.recipes set based_on_uuid = (select uuid from public.recipes where id = 'porchetta') where id in ('alpha', 'bravo');
update public.recipes set based_on_uuid = (select uuid from public.recipes where id = 'bravo') where id = 'charlie';
update public.recipes set based_on_uuid = (select uuid from public.recipes where id = 'alpha') where id = 'delta';
update public.recipes set based_on_uuid = (select uuid from public.recipes where id = 'delta') where id = 'echo';
update public.recipes set status = 'rejected' where id = 'bravo';

-- Cooks of carbonara. 1 is older than 2. 3 is hidden, 4 cooking, 5 abandoned; 6 cooked another recipe.
insert into public.cooks (id, user_id, handle, recipe_id, version, servings, body, status, hidden, attachment_ids, updated_at) values
  ('c1000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-00000000000a', 'pgtap_reads_a', 'carbonara', 1, 2,
    '{"steps": [{"label": "Boil"}, {"label": "Toss"}]}', 'done', false, array['a1000000-0000-4000-8000-000000000001']::uuid[], now() - interval '2 days'),
  ('c1000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-00000000000a', 'pgtap_reads_a', 'carbonara', 1, 2,
    '{"steps": [{"label": "Boil"}, {"label": "Toss"}]}', 'done', false, array['a1000000-0000-4000-8000-000000000002']::uuid[], now() - interval '1 day'),
  ('c1000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-00000000000a', 'pgtap_reads_a', 'carbonara', 1, 2,
    '{"steps": [{"label": "Boil"}, {"label": "Toss"}]}', 'done', true, array['a1000000-0000-4000-8000-000000000003']::uuid[], now()),
  ('c1000000-0000-4000-8000-000000000004', 'a0000000-0000-4000-8000-00000000000a', 'pgtap_reads_a', 'carbonara', 1, 2,
    '{"steps": [{"label": "Boil"}, {"label": "Toss"}]}', 'cooking', false, array['a1000000-0000-4000-8000-000000000004']::uuid[], now()),
  ('c1000000-0000-4000-8000-000000000005', 'a0000000-0000-4000-8000-00000000000a', 'pgtap_reads_a', 'carbonara', 1, 2,
    '{"steps": [{"label": "Boil"}, {"label": "Toss"}]}', 'abandoned', false, array['a1000000-0000-4000-8000-000000000005']::uuid[], now()),
  ('c1000000-0000-4000-8000-000000000006', 'a0000000-0000-4000-8000-00000000000a', 'pgtap_reads_a', 'other', 1, 2,
    '{"steps": [{"label": "Boil"}, {"label": "Toss"}]}', 'done', false, array['a1000000-0000-4000-8000-000000000006']::uuid[], now());
-- Ratings of alpha: 4 counts; 2 is hidden and 5 is still cooking, so neither does.
insert into public.cooks (id, user_id, handle, recipe_id, version, servings, body, status, hidden, rating) values
  ('c1000000-0000-4000-8000-000000000021', 'a0000000-0000-4000-8000-00000000000a', 'pgtap_reads_a', 'alpha', 1, 2, '{"steps": []}', 'done', false, 4),
  ('c1000000-0000-4000-8000-000000000022', 'a0000000-0000-4000-8000-00000000000a', 'pgtap_reads_a', 'alpha', 1, 2, '{"steps": []}', 'done', true, 2),
  ('c1000000-0000-4000-8000-000000000023', 'a0000000-0000-4000-8000-00000000000a', 'pgtap_reads_a', 'alpha', 1, 2, '{"steps": []}', 'cooking', false, 5);
insert into public.observations (cook_id, id, step, note, attachment_ids) values
  ('c1000000-0000-4000-8000-000000000002', 'o1', 2, 'a private note', array['a1000000-0000-4000-8000-000000000007']::uuid[]),
  ('c1000000-0000-4000-8000-000000000003', 'o1', 1, null, array['a1000000-0000-4000-8000-000000000008']::uuid[]),
  ('c1000000-0000-4000-8000-000000000004', 'o1', 1, null, array['a1000000-0000-4000-8000-000000000009']::uuid[]),
  ('c1000000-0000-4000-8000-000000000005', 'o1', 1, null, array['a1000000-0000-4000-8000-000000000010']::uuid[]),
  ('c1000000-0000-4000-8000-000000000006', 'o1', 1, null, array['a1000000-0000-4000-8000-000000000011']::uuid[]);

-- A trigger stamps updated_at with the transaction's time, so the times are set with triggers off.
set local session_replication_role = replica;
update public.cooks set updated_at = case id
  when 'c1000000-0000-4000-8000-000000000001' then now() - interval '2 days'
  when 'c1000000-0000-4000-8000-000000000002' then now() - interval '1 day' else updated_at end;
set local session_replication_role = origin;
set local role anon;

select is(
  (select jsonb_agg(jsonb_build_object('a', e ->> 'attachment_id', 's', e ->> 'step_label')) from jsonb_array_elements(public.recipe_cook_photos('carbonara', 12)) e),
  jsonb_build_array(
    jsonb_build_object('a', 'a1000000-0000-4000-8000-000000000002', 's', null),
    jsonb_build_object('a', 'a1000000-0000-4000-8000-000000000007', 's', 'Toss'),
    jsonb_build_object('a', 'a1000000-0000-4000-8000-000000000001', 's', null)),
  'newest finished cook first: its own photo (no step label), then its observation photo labelled by the cook''s step, then the older cook''s photo');
select is(jsonb_array_length(public.recipe_cook_photos('carbonara', 12)), 3, 'hidden, cooking, abandoned and other-recipe cooks add no photo');
select is(public.recipe_cook_photos('carbonara', 12)::text !~ '0000000(3|4|5|6|8|9)\M|a1000000-0000-4000-8000-0000000000(10|11)', true, 'none of their photo ids appear');
select is(jsonb_array_length(public.recipe_cook_photos('carbonara', 2)), 2, 'max caps the rows');
select is(public.recipe_cook_photos('pgtap-nothing', 12), '[]'::jsonb, 'an unknown recipe has no photos');
select is(
  (select array_agg(k order by k) from (select distinct jsonb_object_keys(e) k from jsonb_array_elements(public.recipe_cook_photos('carbonara', 12)) e) s),
  array['attachment_id', 'step_label'], 'a photo row holds only the file and its step label');
select ok(public.recipe_cook_photos('carbonara', 12)::text !~* 'pgtap_reads_a|private note|a0000000-0000-4000-8000-00000000000a',
  'no handle, note or user id in the output');

select is(
  (select jsonb_agg(jsonb_build_array(e ->> 'id', e ->> 'parent_id', e ->> 'parent_title', e ->> 'parent_published')) from jsonb_array_elements(public.recipe_family('porchetta')) e),
  jsonb_build_array(
    jsonb_build_array('alpha', 'porchetta', 'Porchetta', 'true'),
    jsonb_build_array('charlie', null, null, 'false'),
    jsonb_build_array('delta', 'alpha', 'Alpha', 'true'),
    jsonb_build_array('echo', 'delta', 'Delta', 'true')),
  'family of the mother: every published descendant ordered by depth then title; the child of a rejected variation lists with no parent title and parent_published false');
select is((select jsonb_agg(e ->> 'title') from jsonb_array_elements(public.recipe_family('porchetta')) e),
  '["Alpha", "Charlie", "Delta", "Echo"]'::jsonb, 'titles are the current published version''s');
select ok(public.recipe_family('porchetta')::text not like '%Secret rejected title%', 'the rejected variation''s title is nowhere in the output');
select ok(public.recipe_family('porchetta')::text !~* 'bravo|Secret rejected title', 'the rejected recipe''s id and title appear nowhere in the output');
select is((select jsonb_agg(jsonb_build_array(e ->> 'id', e ->> 'rating_count', e ->> 'rating_average') order by e ->> 'id') from jsonb_array_elements(public.recipe_family('porchetta')) e),
  jsonb_build_array(jsonb_build_array('alpha', '1', '4.0'), jsonb_build_array('charlie', '0', null), jsonb_build_array('delta', '0', null), jsonb_build_array('echo', '0', null)),
  'each row carries its rating count and average, counting done, non-hidden cooks only');
select ok(not exists (select 1 from jsonb_array_elements(public.recipe_family('porchetta')) e where e ->> 'id' = 'bravo'), 'the rejected variation is absent');
select is((select jsonb_agg(e ->> 'id') from jsonb_array_elements(public.recipe_family('alpha')) e), '["delta", "echo"]'::jsonb,
  'a variation''s family is its own descendants only');
select is(public.recipe_family('echo'), '[]'::jsonb, 'a recipe with nothing below it has an empty family');
select is(public.recipe_family('pgtap-nothing'), '[]'::jsonb, 'an unknown recipe has an empty family');
select is(public.recipe_mother('echo'),
  '{"id": "porchetta", "title": "Porchetta", "handle": null, "parent_id": "delta", "parent_title": "Delta", "parent_published": true}'::jsonb,
  'the mother of a deep variation is the top of the chain, with the recipe''s own parent');
select is(public.recipe_mother('charlie'),
  '{"id": "porchetta", "title": "Porchetta", "handle": null, "parent_id": null, "parent_title": null, "parent_published": false}'::jsonb,
  'the walk passes a rejected parent, which is named by neither id nor title');
select is(public.recipe_mother('porchetta'),
  '{"id": "porchetta", "title": "Porchetta", "handle": null, "parent_id": null, "parent_title": null, "parent_published": null}'::jsonb,
  'a mother is its own mother and has no parent');
select ok(public.recipe_mother('charlie')::text !~* 'bravo|Secret rejected title', 'the rejected recipe''s id and title appear nowhere in the mother');
select is(public.recipe_mother('bravo'), null, 'a rejected recipe has no mother to show');
select is(public.recipe_mother('pgtap-nothing'), null, 'an unknown recipe has none');
reset role;

select is((select prosecdef from pg_proc where oid = 'public.recipe_mother(text)'::regprocedure), true, 'the mother runs as its owner (security definer)');
select is((select proconfig from pg_proc where oid = 'public.recipe_mother(text)'::regprocedure), array['search_path=""'], 'mother: empty search_path');
select ok(has_function_privilege('anon', 'public.recipe_mother(text)', 'execute') and has_function_privilege('authenticated', 'public.recipe_mother(text)', 'execute')
  and not has_function_privilege('public', 'public.recipe_mother(text)', 'execute') and not has_function_privilege('service_role', 'public.recipe_mother(text)', 'execute'),
  'anon and authenticated can run it, public and service_role cannot');

select is((select prosecdef from pg_proc where oid = 'public.recipe_cook_photos(text, integer)'::regprocedure), false, 'cook photos run as the caller (security invoker)');
select is((select prosecdef from pg_proc where oid = 'public.recipe_family(text)'::regprocedure), true, 'the family runs as its owner (security definer): it returns published rows only');
select is((select proconfig from pg_proc where oid = 'public.recipe_cook_photos(text, integer)'::regprocedure), array['search_path=""'], 'cook photos: empty search_path');
select is((select proconfig from pg_proc where oid = 'public.recipe_family(text)'::regprocedure), array['search_path=""'], 'family: empty search_path');
select ok(has_function_privilege('anon', 'public.recipe_cook_photos(text, integer)', 'execute')
  and has_function_privilege('authenticated', 'public.recipe_cook_photos(text, integer)', 'execute')
  and has_function_privilege('anon', 'public.recipe_family(text)', 'execute')
  and has_function_privilege('authenticated', 'public.recipe_family(text)', 'execute'), 'anon and authenticated can run both');
select ok(not has_function_privilege('public', 'public.recipe_cook_photos(text, integer)', 'execute')
  and not has_function_privilege('public', 'public.recipe_family(text)', 'execute'), 'public cannot run either');
select ok(not has_function_privilege('service_role', 'public.recipe_cook_photos(text, integer)', 'execute')
  and not has_function_privilege('service_role', 'public.recipe_family(text)', 'execute'), 'service_role cannot run either');

-- 0047: the handle of a cook-written recipe, and nothing else about its author.
reset role;
insert into public.recipes (id, title, author_id, written_by_cook) values
  ('cw-mine', 'Pgtap cook mine', 'a0000000-0000-4000-8000-00000000000a', true),
  ('cw-lost', 'Pgtap cook lost', null, true),
  ('lib-owned', 'Pgtap library owned', 'a0000000-0000-4000-8000-00000000000a', false);
insert into public.recipe_versions (recipe_id, version, status, body)
  select r, 1, 'published', ('{"title": "' || r || '", "base_servings": 2, "main": "pasta", "level": "easy", "total_minutes": 20, "ingredients": [], "steps": []}')::jsonb
  from (values ('cw-mine'), ('cw-lost'), ('lib-owned')) v (r);
update public.recipes set based_on_uuid = (select uuid from public.recipes where id = 'echo') where id in ('cw-mine', 'cw-lost', 'lib-owned');
set local role anon;

select is((select jsonb_agg(jsonb_build_array(e ->> 'id', e ->> 'handle') order by e ->> 'id') from jsonb_array_elements(public.recipe_family('porchetta')) e where e ->> 'id' like any (array['cw-%', 'lib-%', 'alpha'])),
  jsonb_build_array(jsonb_build_array('alpha', null), jsonb_build_array('cw-lost', null), jsonb_build_array('cw-mine', 'pgtap_reads_a'), jsonb_build_array('lib-owned', null)),
  'family: a cook-written row carries its author''s handle; a library row, even one with an author, and a row whose author is gone carry null');
select is((select array_agg(k order by k) from (select distinct jsonb_object_keys(e) k from jsonb_array_elements(public.recipe_family('porchetta')) e) s),
  array['handle', 'id', 'parent_id', 'parent_published', 'parent_title', 'rating_average', 'rating_count', 'title'], 'a family row holds only these keys: no author_id, no email');
select ok(public.recipe_family('porchetta')::text !~* 'a0000000-0000-4000-8000-00000000000a|author|pgtap-reads-a@example.test', 'no author id or email in the family');
select is(public.recipe_mother('cw-mine') ->> 'handle', 'pgtap_reads_a', 'mother: a cook-written recipe carries its own handle');
select is(public.recipe_mother('cw-lost') ->> 'handle', null, 'mother: a cook-written recipe whose author is gone has a null handle');
select is(public.recipe_mother('lib-owned') ->> 'handle', null, 'mother: a library recipe has a null handle');
select ok(public.recipe_mother('porchetta') ? 'handle' and public.recipe_mother('porchetta') ->> 'handle' is null, 'mother: the key is there and null for the library mother');
select ok(public.recipe_mother('cw-mine')::text !~* 'a0000000-0000-4000-8000-00000000000a|author|pgtap-reads-a@example.test', 'no author id or email in the mother');
select is((select jsonb_agg(e ->> 'handle') from jsonb_array_elements(public.recipe_family('porchetta')) e where e ->> 'id' = 'cw-mine'), '["pgtap_reads_a"]'::jsonb, 'family: the handle is the author''s current profile handle');

select * from finish();
rollback;
