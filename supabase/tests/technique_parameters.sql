-- A technique parameter holds a known unit and a usual range with min at most max (0050), so a
-- direct write cannot get past the API's check.
begin;
create extension if not exists pgtap with schema extensions;

select plan(4);

select throws_ok(
  $$ insert into public.techniques (id, name, principle, parameters)
     values ('pgtap-range', 'Pgtap range', 'x', '{"t": {"description": "x", "unit": "h", "min": 5, "max": 2}}') $$,
  '23514', null, 'a parameter with min above max is refused'
);
select throws_ok(
  $$ insert into public.techniques (id, name, principle, parameters)
     values ('pgtap-unit', 'Pgtap unit', 'x', '{"t": {"description": "x", "unit": "furlongs"}}') $$,
  '23514', null, 'a parameter with an unknown unit is refused'
);
select lives_ok(
  $$ insert into public.techniques (id, name, principle, parameters)
     values ('pgtap-ok', 'Pgtap ok', 'x', '{"t": {"description": "x", "unit": "h", "min": 2, "max": 5}}') $$,
  'a parameter with a known unit and min below max is stored'
);
select is(
  (select count(*) from public.techniques where not private.parameters_ok(parameters)), 0::bigint,
  'every technique stored passes'
);

select * from finish();
rollback;
