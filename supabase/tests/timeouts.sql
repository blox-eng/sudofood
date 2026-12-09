-- A list query from the API stops at 2 seconds; PostgREST applies the role's own statement_timeout.
begin;
create extension if not exists pgtap with schema extensions;

select plan(2);

select is(
  (select option_value from pg_db_role_setting, pg_options_to_table(setconfig)
    where setrole = 'anon'::regrole and setdatabase = 0 and option_name = 'statement_timeout'),
  '2s', 'anon stops at 2 seconds');
select is(
  (select option_value from pg_db_role_setting, pg_options_to_table(setconfig)
    where setrole = 'authenticated'::regrole and setdatabase = 0 and option_name = 'statement_timeout'),
  '2s', 'a signed-in cook stops at 2 seconds');

select * from finish();
rollback;
