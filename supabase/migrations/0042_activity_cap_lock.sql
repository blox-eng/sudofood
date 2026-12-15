-- 0027's function, holding a lock per account while it counts and writes, so calls that finish at
-- once cannot each find the account under its cap and write a row past it. The lock lasts the
-- transaction: one insert. Safe to run twice.
create or replace function public.record_mcp_activity(
  user_id uuid, tool text, outcome text, code text, ms integer, era text, client text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('mcp_activity:' || record_mcp_activity.user_id::text, 0));
  insert into private.mcp_activity (user_id, tool, outcome, code, ms, era, client)
  select record_mcp_activity.user_id, record_mcp_activity.tool, record_mcp_activity.outcome, record_mcp_activity.code,
    record_mcp_activity.ms, record_mcp_activity.era, record_mcp_activity.client
  where (select count(*) from private.mcp_activity a
         where a.user_id = record_mcp_activity.user_id and a.at >= private.since_midnight())
        < private.setting('limit_mcp_activity_per_day');
end $$;
