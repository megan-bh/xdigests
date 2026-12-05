-- Operational beacons for /ops (e.g. x_credits_exhausted). Not a log table:
-- one row per condition, raised when a failure is seen, deleted by the next
-- success — so the founder dashboard can show "this is broken RIGHT NOW"
-- without reintroducing per-event log writes (dropped Aug 3, 2026).
-- RLS on with no policies: only the service-role admin client reads or writes.
create table if not exists public.ops_flags (
  key text primary key,
  detail jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.ops_flags enable row level security;
