-- Daily counts of each funnel step for the last 45 days, for the scheduled
-- check. Returns totals only, never individual rows.
create or replace function public.funnel_summary()
returns table (day date, event text, visits bigint, events bigint)
language sql
security definer
set search_path = public
as $$
  select (created_at at time zone 'America/Los_Angeles')::date as day,
         event,
         count(distinct visit) as visits,
         count(*) as events
  from public.funnel_events
  where created_at > now() - interval '45 days'
  group by 1, 2
  order by 1 desc, 2;
$$;

revoke all on function public.funnel_summary() from public;
grant execute on function public.funnel_summary() to anon, authenticated;
