-- An Open Food Facts code is one row of public.links, and a holder keeps the row's id (#12).
begin;
create extension if not exists pgtap with schema extensions;

select plan(18);

-- The table holds codes only: no product name, picture or nutrition.
select columns_are('public', 'links', array['id', 'source', 'code_kind', 'code', 'created_at'], 'links holds a code and no product data');

-- A code has one form per kind, so a stray string never becomes a link.
select throws_ok($$ insert into public.links (source, code_kind, code) values ('openfoodfacts', 'category', 'EN:Eggs') $$,
  '23514', null, 'a category code with capitals is refused');
select throws_ok($$ insert into public.links (source, code_kind, code) values ('openfoodfacts', 'product', '12ab') $$,
  '23514', null, 'a barcode with letters is refused');
select throws_ok($$ insert into public.links (source, code_kind, code) values ('elsewhere', 'category', 'en:eggs') $$,
  '23514', null, 'a source other than Open Food Facts is refused');
select lives_ok($$ insert into public.links (source, code_kind, code) values ('openfoodfacts', 'product', '9990000000017') $$,
  'a barcode of 13 digits is a product code');

-- link_ids_for gives one row per code and kind, made once and found after.
select is(public.link_ids_for(array['en:eggs'], 'category'), public.link_ids_for(array['en:eggs'], 'category'),
  'the same code twice gives the same id');
select isnt((public.link_ids_for(array['en:free-range'], 'label'))[1], (public.link_ids_for(array['en:free-range'], 'category'))[1],
  'one code as a label and as a category is two rows');
do $$ begin perform public.link_ids_for(array['5449000000996'], 'category'); end $$;
select is((select code_kind from public.links where code = '5449000000996'), 'product',
  'a code of digits is stored as a product, whatever kind was asked');
select is(array_length(public.link_ids_for(array['en:pork', 'en:beef'], 'category'), 1), 2, 'the ids come one per code');

-- A cook makes at most limit_link_per_day new rows a day, and everyone together limit_links_per_day.
-- A code already held costs nothing, and a refused call makes no row.
insert into auth.users (id, instance_id, aud, role, email) values
  ('a0000000-0000-4000-8000-00000000000a', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-cook-a@example.test');
update private.settings set value = '2' where key = 'limit_link_per_day';
select lives_ok($$ select public.link_ids_for(array['en:cap-one', 'en:cap-two'], 'category', 'a0000000-0000-4000-8000-00000000000a') $$,
  'a cook makes new links up to the cap');
select lives_ok($$ select public.link_ids_for(array['en:cap-one', 'en:eggs'], 'category', 'a0000000-0000-4000-8000-00000000000a') $$,
  'codes already held cost nothing');
select throws_ok($$ select public.link_ids_for(array['en:cap-three'], 'category', 'a0000000-0000-4000-8000-00000000000a') $$,
  'PT429', 'You''ve added 2 new Open Food Facts codes today. Try again tomorrow.', 'one new link past the cap is refused');
select is_empty($$ select 1 from public.links where code = 'en:cap-three' $$, 'and the refused call made no row');
update private.settings set value = '200' where key = 'limit_link_per_day';
update private.settings set value = '2' where key = 'limit_links_per_day';
select throws_ok($$ select public.link_ids_for(array['en:cap-four'], 'category', 'a0000000-0000-4000-8000-00000000000a') $$,
  'PT503', 'sudo.food is taking a breather. Try again tomorrow.', 'past everyone''s cap for the day, no cook makes a link');

-- Only the Worker makes rows; anyone reads them.
set local role authenticated;
set local request.jwt.claims to '{"role":"authenticated"}';
select throws_ok($$ insert into public.links (source, code_kind, code) values ('openfoodfacts', 'category', 'en:x') $$,
  '42501', null, 'a cook cannot insert a link');
select throws_ok($$ select public.link_ids_for(array['en:x'], 'category') $$, '42501', null, 'a cook cannot call link_ids_for');
set local role anon;
set local request.jwt.claims to '{"role":"anon"}';
select isnt_empty($$ select 1 from public.links where code = 'en:eggs' $$, 'anyone reads the links');
select throws_ok($$ delete from public.links $$, '42501', null, 'anyone else cannot delete a link');
reset role;

select * from finish();
rollback;
