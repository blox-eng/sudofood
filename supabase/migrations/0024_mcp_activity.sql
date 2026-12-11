-- The owner is the account whose email is OWNER_EMAIL. Tokens carry no email (0003 blanks it), so the
-- Worker asks for that account's id once and compares ids. The match lowers ASCII letters only (the
-- "C" collation), as the Worker does: an address that matches only after Unicode lowercasing (KELVIN
-- SIGN for K) is not the owner's. Null when no account, or more than one, matches, and for an empty or
-- null address.
create function private.owner_id(owner_email text)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select case when count(*) = 1 then (array_agg(u.id))[1] end
  from auth.users u
  where nullif(owner_email, '') is not null
    and lower(u.email collate "C") = lower(owner_email collate "C")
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

-- Who called which tool, when and how it went: one row per tool call, written by the Worker after the
-- answer. It holds no arguments, no token and no email, only the account id (the owner asked for who).
-- Rows go with their account, and at upkeep after 90 days. No API role reaches the table.
create table private.mcp_activity (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  tool text not null check (char_length(tool) <= 64),
  at timestamptz not null default now(),
  outcome text not null check (outcome in ('ok', 'tool_error', 'input_required', 'refused')),
  code text check (char_length(code) <= 64),
  ms integer not null check (ms >= 0),
  era text not null check (era in ('modern', 'legacy')),
  client text check (char_length(client) <= 64)
);

create index mcp_activity_at_idx on private.mcp_activity (at);
create index mcp_activity_user_idx on private.mcp_activity (user_id);

revoke all on private.mcp_activity from public, anon, authenticated;
-- No policy: only the table's owner reaches it, through the definer function and view below.
alter table private.mcp_activity enable row level security;

-- PostgREST reaches only the public schema: the service role writes a row through this.
create function public.record_mcp_activity(
  user_id uuid, tool text, outcome text, code text, ms integer, era text, client text
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into private.mcp_activity (user_id, tool, outcome, code, ms, era, client)
  values (user_id, tool, outcome, code, ms, era, client)
$$;

revoke all on function public.record_mcp_activity(uuid, text, text, text, integer, text, text) from public, anon, authenticated;
grant execute on function public.record_mcp_activity(uuid, text, text, text, integer, text, text) to service_role;

-- The owner reads the record with each account's handle, through the service role alone. The view
-- runs as its owner, so it reads the private table; a deleted profile leaves the handle null.
create view public.admin_activity as
  select a.id, p.handle, a.user_id, a.tool, a.at, a.outcome, a.code, a.ms, a.era, a.client
  from private.mcp_activity a
  left join public.profiles p on p.user_id = a.user_id;

revoke all on public.admin_activity from public, anon, authenticated;
grant select on public.admin_activity to service_role;

-- The hourly upkeep also drops activity rows older than 90 days, at most 50,000 a run.
create or replace function public.upkeep(max_files integer)
returns table (key text)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if max_files is null or max_files < 1 then
    raise exception 'max_files must be at least 1.' using errcode = '22023';
  end if;

  -- Rows older than the counter's 15-minute window count for nothing. At most 50,000 a run.
  delete from public.signin_failures
  where ctid in (select f.ctid from public.signin_failures f where f.at < now() - interval '15 minutes' limit 50000);

  delete from private.mcp_activity
  where id in (select a.id from private.mcp_activity a where a.at < now() - interval '90 days' limit 50000);

  delete from public.attachments where status <> 'uploaded' and created_at < now() - interval '1 hour';

  return query
    select o.name from storage.objects o
    where o.bucket_id = 'attachments'
      and ((o.name like 'uploads/%' and o.created_at < now() - interval '1 hour')
        or (o.name like 'files/%' and not exists (select 1 from public.attachments a where 'files/' || a.id = o.name)))
    order by o.created_at
    limit max_files;
end $$;
