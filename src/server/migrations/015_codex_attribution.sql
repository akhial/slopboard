-- Closed Codex meter increments. Kept separately so a quota change with
-- no proxy requests can be recorded without inventing a user or an event.
create table codex_quota_periods (
  source       text not null,
  started_at   timestamptz not null,
  ended_at     timestamptz not null,
  status       text not null check (status in ('modeled', 'fallback', 'pending', 'idle')),
  points       double precision not null check (points > 0),
  gap_points   double precision not null check (gap_points between 0 and points),
  cost_usd     double precision not null check (cost_usd >= 0),
  api_usd      double precision not null,
  applied      boolean not null
);
create index codex_quota_periods_source_idx on codex_quota_periods (source, ended_at);
create index codex_quota_periods_range_idx on codex_quota_periods (ended_at);

create function clear_codex_periods() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from codex_quota_periods;
  return null;
end;
$$;
create trigger events_clear_codex after truncate on events
for each statement execute function clear_codex_periods();
