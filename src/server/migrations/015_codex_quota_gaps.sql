-- Keep capacity forecasts whole when part of a Codex meter increase has
-- no corresponding proxy event. Rebuilt from quota samples and events.
create table codex_quota_gaps (
  source text not null,
  ts timestamptz not null,
  points double precision not null check (points > 0),
  primary key (source, ts)
);
create index codex_quota_gaps_ts_idx on codex_quota_gaps (ts);

create function clear_codex_quota_gaps() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from codex_quota_gaps;
  return null;
end;
$$;
create trigger events_clear_codex_gaps after truncate on events
for each statement execute function clear_codex_quota_gaps();
