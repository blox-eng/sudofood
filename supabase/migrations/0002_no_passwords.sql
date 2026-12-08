-- sudo.food signs cooks in with an email code or a passkey, never a password (spec: no passwords).
-- Supabase Auth has no switch for the password grant alone, so no stored password can ever match:
-- every password Auth writes, the random one it gives a passwordless cook included, is blanked,
-- and Auth refuses a blank password. A cook who asks to set a password gets an error.
create function private.refuse_passwords()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.encrypted_password is distinct from old.encrypted_password
     and coalesce(new.encrypted_password, '') <> '' then
    raise exception 'sudo.food has no passwords.' using errcode = '42501';
  end if;
  new.encrypted_password := '';
  return new;
end $$;

revoke all on function private.refuse_passwords() from public, anon, authenticated;

create trigger refuse_passwords before insert or update of encrypted_password on auth.users
  for each row execute function private.refuse_passwords();
