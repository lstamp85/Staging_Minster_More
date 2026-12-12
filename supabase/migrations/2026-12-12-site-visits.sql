-- Site visitors by day, counted without cookies so every visitor is included.
-- Each visitor is an anonymous code made from their connection and browser with a
-- secret that changes every day, so nobody can be followed from one day to the next.
-- Paste into Supabase → SQL Editor → New query → Run. Safe to run more than once.

create table if not exists public.site_visits (
  day        date not null,
  visitor    text not null,          -- anonymous daily code, not an IP address
  views      integer not null default 1,
  first_page text,
  first_at   timestamptz not null default now(),
  primary key (day, visitor)
);
alter table public.site_visits enable row level security;
-- No policies: only the website server (service role) can read or write it.

create or replace function public.record_site_visit(p_day date, p_visitor text, p_page text)
returns void language sql security definer set search_path = public as $$
  insert into public.site_visits (day, visitor, first_page) values (p_day, p_visitor, p_page)
  on conflict (day, visitor) do update set views = public.site_visits.views + 1;
$$;
revoke all on function public.record_site_visit(date, text, text) from public, anon, authenticated;

create or replace function public.site_visit_stats(p_from date)
returns table (day date, visitors bigint, views bigint)
language sql stable security definer set search_path = public as $$
  select day, count(*)::bigint, sum(views)::bigint
  from public.site_visits where day >= p_from group by day order by day;
$$;
revoke all on function public.site_visit_stats(date) from public, anon, authenticated;

-- Keep a year and a bit
delete from public.site_visits where day < current_date - 400;
