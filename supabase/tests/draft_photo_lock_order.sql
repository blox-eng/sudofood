-- A draft renamed and given a photo at the same moment both succeed (0058). The rename is the Worker's
-- PATCH of the draft row: Postgres locks the row, then enforce_draft_limit takes the author's write-limit
-- lock. Here the rename holds the row and waits until add_own_recipe_photos waits for it, so a photo add
-- that took the write-limit lock first deadlocks every time. Each side runs in a connection of its own
-- (dblink), so its rows are committed, and removed at the end.
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select plan(3);

create function pg_temp.connect(name text) returns text language sql as $$
  select extensions.dblink_connect(name, format('host=%s port=%s dbname=%s user=postgres password=postgres',
    host(inet_server_addr()), inet_server_port(), current_database()))
$$;
select pg_temp.connect(c) from unnest(array['setup', 'rename', 'add']) c;

create function pg_temp.clean() returns text language sql as $$
  select extensions.dblink_exec('setup', $q$
    delete from public.recipe_versions where recipe_id = 'draft-pgtap-lock-order';
    delete from public.recipes where id = 'draft-pgtap-lock-order';
    delete from public.attachments where user_id = 'a5800000-0000-4000-8000-0000000000a5';
    delete from private.write_ledger where user_id = 'a5800000-0000-4000-8000-0000000000a5';
    delete from public.profiles where user_id = 'a5800000-0000-4000-8000-0000000000a5';
    delete from auth.sessions where user_id = 'a5800000-0000-4000-8000-0000000000a5';
    delete from auth.users where id = 'a5800000-0000-4000-8000-0000000000a5'
  $q$)
$$;
select pg_temp.clean();
select extensions.dblink_exec('setup', $q$
  insert into auth.users (id, instance_id, aud, role, email) values
    ('a5800000-0000-4000-8000-0000000000a5', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pgtap-lock-order@example.test');
  insert into auth.sessions (id, user_id) values ('a5850000-0000-4000-8000-0000000000a5', 'a5800000-0000-4000-8000-0000000000a5');
  insert into public.profiles (user_id, handle) values ('a5800000-0000-4000-8000-0000000000a5', 'pgtap_lock_order');
  insert into public.attachments (id, user_id, status) values
    ('a5800000-0000-4000-8000-000000000001', 'a5800000-0000-4000-8000-0000000000a5', 'uploaded');
  insert into public.recipes (id, title, author_id) values ('draft-pgtap-lock-order', 'draft', 'a5800000-0000-4000-8000-0000000000a5');
  insert into public.recipe_versions (recipe_id, version, body) values ('draft-pgtap-lock-order', 1, jsonb_build_object(
    'title', 'draft', 'base_servings', 2, 'main', 'salmon', 'level', 'easy', 'total_minutes', 70,
    'ingredients', '[]'::jsonb, 'steps', '[]'::jsonb))
$q$);

select extensions.dblink_exec(c, $q$
  begin;
  set local role authenticated;
  set local request.jwt.claims = '{"sub": "a5800000-0000-4000-8000-0000000000a5", "role": "authenticated", "session_id": "a5850000-0000-4000-8000-0000000000a5"}'
$q$) from unnest(array['rename', 'add']) c;

-- The rename has the row; the add starts while it does.
select extensions.dblink_exec('rename', $q$
  do $d$ begin perform 1 from public.recipes where id = 'draft-pgtap-lock-order' for no key update; end $d$
$q$);
select extensions.dblink_send_query('add',
  $q$ select public.add_own_recipe_photos('draft-pgtap-lock-order', '{}', '{a5800000-0000-4000-8000-000000000001}') $q$);
do $$
begin
  -- Until the add waits on a lock the rename holds, or 5 s.
  for i in 1 .. 500 loop
    perform pg_stat_clear_snapshot();
    exit when exists (select 1 from pg_stat_activity a
      where a.wait_event_type = 'Lock' and a.query like '%add_own_recipe_photos(''draft-pgtap-lock-order''%');
    perform pg_sleep(0.01);
  end loop;
end $$;

-- The rename's update now takes the write-limit lock in its trigger.
create temp table renamed as
  select extensions.dblink_exec('rename', $q$ update public.recipes set title = 'renamed' where id = 'draft-pgtap-lock-order' $q$, false) as status,
    extensions.dblink_error_message('rename') as error;
select extensions.dblink_exec('rename', 'commit', false);
create temp table added as select x.ids::text from extensions.dblink_get_result('add', false) x(ids uuid[]);
insert into added select extensions.dblink_error_message('add') where not exists (select 1 from added);
select * from extensions.dblink_get_result('add', false) x(ids uuid[]);
select extensions.dblink_exec('add', 'commit', false);

select is((select status || ' ' || error from renamed), 'UPDATE 1 OK', 'add-photo: a draft renamed and given a photo at once: the rename succeeds');
select is((select ids from added), '{a5800000-0000-4000-8000-000000000001}',
  'add-photo: a draft renamed and given a photo at once: the photo is added');
select is((select title || ' ' || attachment_ids::text from public.recipes where id = 'draft-pgtap-lock-order'),
  'renamed {a5800000-0000-4000-8000-000000000001}', 'add-photo: a draft renamed and given a photo at once both succeed');

select pg_temp.clean();
select extensions.dblink_disconnect(c) from unnest(array['setup', 'rename', 'add']) c;

select * from finish();
rollback;
