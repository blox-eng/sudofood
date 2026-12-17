-- Two cooks of one recipe finished at the same moment both count (0048): the second waits for the
-- first's lock on the recipe, then counts what the first committed. Each finish runs in a connection
-- of its own (dblink), so its rows are committed, and removed at the end.
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select plan(1);

create function pg_temp.connect(name text) returns text language sql as $$
  select extensions.dblink_connect(name, format('host=%s port=%s dbname=%s user=postgres password=postgres',
    host(inet_server_addr()), inet_server_port(), current_database()))
$$;
select pg_temp.connect(c) from unnest(array['setup', 'first', 'second']) c;

create function pg_temp.clean() returns text language sql as $$
  select extensions.dblink_exec('setup', $q$
    delete from public.cooks where user_id = 'e4800000-0000-4000-8000-0000000000e4';
    delete from public.profiles where user_id = 'e4800000-0000-4000-8000-0000000000e4';
    delete from auth.users where id = 'e4800000-0000-4000-8000-0000000000e4'
  $q$)
$$;
select pg_temp.clean();
select extensions.dblink_exec('setup', $q$
  insert into auth.users (id, instance_id, aud, role, email) values
    ('e4800000-0000-4000-8000-0000000000e4', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-race@example.test');
  insert into public.profiles (user_id, handle) values ('e4800000-0000-4000-8000-0000000000e4', 'pgtap_race');
  insert into public.cooks (id, user_id, recipe_id, version, servings, body, status) values
    ('e4810000-0000-4000-8000-000000000001', 'e4800000-0000-4000-8000-0000000000e4', 'carbonara', 1, 2, '{"steps": [{"technique": "sear"}]}', 'cooking'),
    ('e4810000-0000-4000-8000-000000000002', 'e4800000-0000-4000-8000-0000000000e4', 'carbonara', 1, 2, '{"steps": [{"technique": "sear"}]}', 'cooking')
$q$);

-- The first finishes and keeps its transaction open; the second finishes while it is open.
select extensions.dblink_exec('first', 'begin');
select extensions.dblink_exec('first', $q$ update public.cooks set status = 'done' where id = 'e4810000-0000-4000-8000-000000000001' $q$);
select extensions.dblink_send_query('second', $q$ update public.cooks set status = 'done' where id = 'e4810000-0000-4000-8000-000000000002' $q$);
do $$
begin
  -- Until the second waits on a lock the first holds, or 5 s.
  for i in 1 .. 500 loop
    perform pg_stat_clear_snapshot();
    exit when exists (select 1 from pg_stat_activity a
      where a.wait_event_type = 'Lock' and a.query like '%e4810000-0000-4000-8000-000000000002%');
    perform pg_sleep(0.01);
  end loop;
end $$;
select extensions.dblink_exec('first', 'commit');
select * from extensions.dblink_get_result('second') x(status text);
select * from extensions.dblink_get_result('second') x(status text);

select is((select cooked from public.recipes where id = 'carbonara'),
  (select count(*)::integer from public.cooks where recipe_id = 'carbonara' and status = 'done' and not hidden),
  'two cooks finished at the same moment both count');

select pg_temp.clean();
select extensions.dblink_disconnect(c) from unnest(array['setup', 'first', 'second']) c;

select * from finish();
rollback;
