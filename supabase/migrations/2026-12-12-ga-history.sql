-- Earlier visitor numbers from Google Analytics (1 Nov – 11 Dec 2026), shown on the
-- Visitors page as a separate line. GA only saw people who accepted analytics cookies.
-- Paste into Supabase → SQL Editor → New query → Run. Safe to run more than once.

create table if not exists public.site_visits_ga (
  day       date primary key,
  users     integer not null default 0,   -- new + returning users that day
  new_users integer not null default 0,
  returning_users integer not null default 0
);
alter table public.site_visits_ga enable row level security;
-- No policies: only the website server can read it.

insert into public.site_visits_ga (day, users, new_users, returning_users) values
('2026-11-01', 11, 8, 3),
('2026-11-02', 3, 2, 1),
('2026-11-03', 2, 1, 1),
('2026-11-04', 2, 1, 1),
('2026-11-05', 2, 0, 2),
('2026-11-06', 0, 0, 0),
('2026-11-07', 0, 0, 0),
('2026-11-08', 0, 0, 0),
('2026-11-09', 3, 1, 2),
('2026-11-10', 0, 0, 0),
('2026-11-11', 2, 0, 2),
('2026-11-12', 4, 1, 3),
('2026-11-13', 3, 0, 3),
('2026-11-14', 0, 0, 0),
('2026-11-15', 0, 0, 0),
('2026-11-16', 2, 0, 2),
('2026-11-17', 2, 1, 1),
('2026-11-18', 1, 0, 1),
('2026-11-19', 3, 0, 3),
('2026-11-20', 1, 0, 1),
('2026-11-21', 0, 0, 0),
('2026-11-22', 0, 0, 0),
('2026-11-23', 0, 0, 0),
('2026-11-24', 12, 6, 6),
('2026-11-25', 9, 3, 6),
('2026-11-26', 19, 14, 5),
('2026-11-27', 8, 4, 4),
('2026-11-28', 2, 2, 0),
('2026-11-29', 1, 0, 1),
('2026-11-30', 5, 2, 3),
('2026-12-01', 0, 0, 0),
('2026-12-02', 3, 1, 2),
('2026-12-03', 1, 0, 1),
('2026-12-04', 4, 0, 4),
('2026-12-05', 0, 0, 0),
('2026-12-06', 0, 0, 0),
('2026-12-07', 3, 0, 3),
('2026-12-08', 1, 0, 1),
('2026-12-09', 14, 8, 6),
('2026-12-10', 13, 7, 6),
('2026-12-11', 3, 1, 2)
on conflict (day) do update set users = excluded.users, new_users = excluded.new_users, returning_users = excluded.returning_users;
