-- The owner is the account whose email is OWNER_EMAIL. Tokens carry no email (0003 blanks it), so the
-- Worker asks for that account's id once and compares ids. The match lowers ASCII letters only (the
-- "C" collation), as the Worker does: an address that matches only after Unicode lowercasing (KELVIN
-- SIGN for K) is not the owner's. Null when no account, or more than one, matches.
create function private.owner_id(owner_email text)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select case when count(*) = 1 then (array_agg(u.id))[1] end
  from auth.users u
  where lower(u.email collate "C") = lower(owner_email collate "C")
$$;

revoke all on function private.owner_id(text) from public, anon, authenticated;
grant execute on function private.owner_id(text) to service_role;

-- PostgREST reaches only the public schema: the service role calls the lookup through this.
create function public.admin_owner_id(owner_email text)
returns uuid
language sql
stable
set search_path = ''
as $$ select private.owner_id(owner_email) $$;

revoke all on function public.admin_owner_id(text) from public, anon, authenticated;
grant execute on function public.admin_owner_id(text) to service_role;
