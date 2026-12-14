-- Count visits per browsing session, not per page load (project ref jhduhnrtvbvfsgdfpymx).
-- Applied as migration "visits_count_sessions" on 2026-12-13. Reference copy only; no secrets here.
--
-- Raw rows in public.site_visits are untouched (nothing deleted or changed). The portal functions
-- now group page loads into visits: a visit starts with a browser's first page load, and later page
-- loads from the same anonymous visitor_id count as part of that same visit until there's a gap of
-- more than 30 minutes (the usual web-analytics rule). Rows with no visitor_id each count as one visit.
-- This also corrects the history from before the site-side fix (2026-11-24 .. 2026-12-13), when
-- every page view was logged as a visit. The site now only logs the first page of each session
-- (sessionStorage + a 30-minute last-activity time in localStorage), so new rows are already one per visit.
-- A visit's month and state come from its first page load. Both functions stay SECURITY INVOKER
-- (table RLS applies) and refuse anyone not on the portal allowlist.

create or replace function public.portal_visits_by_month()
returns table (month date, visits bigint, unique_visitors bigint)
language plpgsql stable security invoker set search_path = '' as $$
begin
  if not public.is_portal_user() then raise exception 'not authorized' using errcode = '42501'; end if;
  return query
    with ordered as (
      select v.visitor_id, v.created_at,
             lag(v.created_at) over (partition by v.visitor_id order by v.created_at, v.id) as prev_at
      from public.site_visits v
    ), starts as (
      select o.visitor_id, o.created_at from ordered o
      where o.visitor_id is null or o.prev_at is null or o.created_at - o.prev_at > interval '30 minutes'
    )
    select (date_trunc('month', s.created_at at time zone 'America/Chicago'))::date as month,
           count(*)::bigint as visits,
           (count(distinct s.visitor_id) + count(*) filter (where s.visitor_id is null))::bigint as unique_visitors
    from starts s
    group by 1
    order by 1 desc;
end; $$;
revoke all on function public.portal_visits_by_month() from public, anon;
grant execute on function public.portal_visits_by_month() to authenticated;

create or replace function public.portal_visits_by_state(p_month date default null)
returns table (region text, visits bigint, unique_visitors bigint, tracking_since timestamptz)
language plpgsql stable security invoker set search_path = '' as $$
declare v_since timestamptz;
begin
  if not public.is_portal_user() then raise exception 'not authorized' using errcode = '42501'; end if;
  select min(v.created_at) into v_since from public.site_visits v where v.country is not null;
  return query
    with ordered as (
      select v.visitor_id, v.created_at, v.country, v.region,
             lag(v.created_at) over (partition by v.visitor_id order by v.created_at, v.id) as prev_at
      from public.site_visits v
    ), starts as (
      select o.* from ordered o
      where o.visitor_id is null or o.prev_at is null or o.created_at - o.prev_at > interval '30 minutes'
    )
    select case
             when s.region is not null then s.region
             when s.country is not null and s.country not in ('US', 'XX') then 'OUTSIDE_US'
             else 'UNKNOWN'
           end as region,
           count(*)::bigint as visits,
           (count(distinct s.visitor_id) + count(*) filter (where s.visitor_id is null))::bigint as unique_visitors,
           v_since as tracking_since
    from starts s
    where s.country is not null
      and (p_month is null or (date_trunc('month', s.created_at at time zone 'America/Chicago'))::date = p_month)
    group by 1
    order by 2 desc, 1;
end; $$;
revoke all on function public.portal_visits_by_state(date) from public, anon;
grant execute on function public.portal_visits_by_state(date) to authenticated;

comment on table public.site_visits is 'One row per logged page view on jacksonforliberty.com (since 2026-12-13 the site logs only the first page of each browsing session). Portal functions count visits per session (30-minute gap per visitor_id). No IP or personal data. Insert-only for clients; readable only by portal allowlist.';
