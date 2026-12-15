-- Counts for the paid-download test: which step of the funnel each visit reached.
-- Holds event names and small counts only (format, plan, worker count), never
-- payroll data, names or emails. Anyone can add a row; nobody can read them
-- through the public key.
create table if not exists public.funnel_events (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  event text not null check (char_length(event) <= 40),
  props jsonb not null default '{}'::jsonb check (pg_column_size(props) <= 500),
  visit text check (char_length(visit) <= 40)
);

alter table public.funnel_events enable row level security;

drop policy if exists "anyone can add funnel events" on public.funnel_events;
create policy "anyone can add funnel events" on public.funnel_events
  for insert to anon, authenticated with check (true);

grant insert on public.funnel_events to anon, authenticated;
grant usage, select on sequence public.funnel_events_id_seq to anon, authenticated;
