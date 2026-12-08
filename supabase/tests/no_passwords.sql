-- No password can sign anyone in: every stored password is blank, and setting one fails.
begin;
create extension if not exists pgtap with schema extensions;

select plan(3);

insert into auth.users (id, instance_id, aud, role, email, encrypted_password) values
  ('d0000000-0000-4000-8000-00000000000d', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'pgtap-cook-d@example.test', extensions.crypt('correct horse', extensions.gen_salt('bf')));

select is((select encrypted_password from auth.users where id = 'd0000000-0000-4000-8000-00000000000d'), '',
  'a password given at sign-up is not stored');

select throws_ok(
  $$update auth.users set encrypted_password = extensions.crypt('correct horse', extensions.gen_salt('bf'))
    where id = 'd0000000-0000-4000-8000-00000000000d'$$,
  '42501', 'sudo.food has no passwords.', 'setting a password later fails');

select lives_ok(
  $$update auth.users set email_confirmed_at = now() where id = 'd0000000-0000-4000-8000-00000000000d'$$,
  'other changes to a cook still work');

select * from finish();
rollback;
