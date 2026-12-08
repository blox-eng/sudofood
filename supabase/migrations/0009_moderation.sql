-- The owner's moderation on /admin, through the service role only.

-- Every log not deleted, hidden ones included: most reports first, then newest. The newest five
-- reasons come along so the owner can judge a log without opening another page.
create function public.moderation_queue(max_rows integer)
returns table (
  id uuid,
  handle text,
  recipe_id text,
  rating smallint,
  notes text,
  changes text,
  hidden boolean,
  created_at timestamptz,
  report_count bigint,
  reasons text[]
)
language sql
stable
set search_path = ''
as $$
  select l.id, p.handle, l.recipe_id, l.rating, l.notes, l.changes, l.hidden, l.created_at,
    count(r.id),
    coalesce((array_agg(r.reason order by r.created_at desc, r.id desc) filter (where r.id is not null))[1:5], '{}')
  from public.cook_logs l
  join public.profiles p on p.user_id = l.user_id
  left join public.reports r on r.log_id = l.id
  where l.deleted_at is null
  group by l.id, p.handle
  order by count(r.id) desc, l.created_at desc, l.id desc
  limit max_rows
$$;

-- Deletes a log for good: its reports first (they hold the log back), then the log. Answers the
-- photo key the Worker removes from storage, or no row when the log was not there.
create function public.delete_log(log uuid)
returns table (photo_key text)
language plpgsql
set search_path = ''
as $$
begin
  delete from public.reports where log_id = log;
  return query delete from public.cook_logs l where l.id = log returning l.photo_key;
end
$$;

revoke all on function public.moderation_queue(integer), public.delete_log(uuid) from public, anon, authenticated;
grant execute on function public.moderation_queue(integer), public.delete_log(uuid) to service_role;
