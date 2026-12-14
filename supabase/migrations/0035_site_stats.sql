-- The totals under the landing page's Quick start, like the header of top: accounts, recipes with a
-- published version, cooks by status, saved kitchens, and cooks started per hour over the last hour,
-- 24 hours and 7 days. Counts of rows that already exist, with no new tracking; the answer holds these
-- seven keys only, so it names nobody; since is null before the first account. The Worker serves it as
-- anon at /stats.json (src/web/stats.ts).
create or replace function public.site_stats()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'since', (select (min(u.created_at) at time zone 'utc')::date from auth.users u),
    'chefs', (select count(*) from auth.users),
    -- What anon reads (the "published or own" policy): a rejected recipe keeps its published version.
    'recipes', (select count(*) from public.recipes r where r.status = 'published'),
    'cooking', (select count(*) from public.cooks c where c.status = 'cooking'),
    'done', (select count(*) from public.cooks c where c.status = 'done'),
    'kitchens', (select count(*) from public.kitchens),
    'per_hour', (
      select jsonb_build_array(
        round(count(*) filter (where c.created_at > now() - interval '1 hour')::numeric, 2),
        round(count(*) filter (where c.created_at > now() - interval '24 hours') / 24.0, 2),
        round(count(*) filter (where c.created_at > now() - interval '7 days') / 168.0, 2))
      from public.cooks c where c.created_at > now() - interval '7 days')
  )
$$;

revoke all on function public.site_stats() from public, anon, authenticated, service_role;
grant execute on function public.site_stats() to anon, authenticated;
