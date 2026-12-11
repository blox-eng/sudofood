-- An account cannot fill the free database with activity rows. Each tool call writes one row, kept 90
-- days (0024), and at about 150 bytes a row one busy account could fill 500 MB inside that window. Past
-- its cap for the UTC day, an account's calls still answer but write no row. The Worker also counts
-- each cook or owner tool call against a minute's limit of the account's own (COOK_LIMIT).
insert into private.settings (key, value) values ('limit_mcp_activity_per_day', '2000')
on conflict (key) do nothing;

-- The cap counts one account's rows since midnight: this index finds them without the older days.
create index mcp_activity_user_at_idx on private.mcp_activity (user_id, at);
drop index private.mcp_activity_user_idx;

-- 0024's function, with the cap. Two calls at once can each find the account one under the cap, so a
-- day may hold a row or two past it.
create or replace function public.record_mcp_activity(
  user_id uuid, tool text, outcome text, code text, ms integer, era text, client text
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into private.mcp_activity (user_id, tool, outcome, code, ms, era, client)
  select record_mcp_activity.user_id, tool, outcome, code, ms, era, client
  where (select count(*) from private.mcp_activity a
         where a.user_id = record_mcp_activity.user_id and a.at >= private.since_midnight())
        < private.setting('limit_mcp_activity_per_day')
$$;
