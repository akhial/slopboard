-- Per-source 15-minute rollup and covering seven-day quota_samples index so
-- `/api/admin/state`, `listSubscriptions()`, and holder overviews never scan
-- the raw `events` table or sort `quota_samples` in memory.

create table events_source_buckets (
  bucket_utc            timestamptz not null,
  provider              text not null, -- lower(provider)
  source                text not null,
  model                 text not null,
  speed                 text not null, -- '' when events.speed is null
  has_unclassified      boolean not null,
  total_events          integer not null,
  input_tokens          bigint not null,
  cache_read_tokens     bigint not null,
  cache_write_tokens    bigint not null,
  cache_write_1h_tokens bigint not null,
  output_tokens         bigint not null,
  reasoning_tokens      bigint not null,
  sub_cost_usd          double precision,
  quota_weeks           double precision,
  primary key (bucket_utc, provider, source, model, speed, has_unclassified)
);

-- Keep `TRUNCATE events` clearing the new rollup table too.
create or replace function events_clear_rollups_truncate() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from events_bucket_rollup;
  delete from events_source_buckets;
  delete from events_thread_buckets;
  delete from events_subagent_buckets;
  delete from events_bucket_extremes;
  delete from events_failed_trace_buckets;
  delete from events_failed_traces;
  delete from events_dirty_bucket_log;
  delete from events_dirty_trace_log;
  return null;
end;
$$;

-- Backfill from `events`.
insert into events_source_buckets (
  bucket_utc, provider, source, model, speed, has_unclassified,
  total_events, input_tokens, cache_read_tokens, cache_write_tokens,
  cache_write_1h_tokens, output_tokens, reasoning_tokens,
  sub_cost_usd, quota_weeks
)
select
  events_rollup_bucket_utc(ts) as bucket_utc,
  lower(provider) as provider,
  source,
  model,
  coalesce(speed, '') as speed,
  (unclassified_tokens > 0) as has_unclassified,
  count(*)::int as total_events,
  coalesce(sum(input_tokens), 0)::bigint as input_tokens,
  coalesce(sum(cache_read_tokens), 0)::bigint as cache_read_tokens,
  coalesce(sum(cache_write_tokens), 0)::bigint as cache_write_tokens,
  coalesce(sum(cache_write_1h_tokens), 0)::bigint as cache_write_1h_tokens,
  coalesce(sum(output_tokens), 0)::bigint as output_tokens,
  coalesce(sum(reasoning_tokens), 0)::bigint as reasoning_tokens,
  sum(sub_cost_usd)::float8 as sub_cost_usd,
  sum(quota_weeks)::float8 as quota_weeks
from events
where source is not null
group by 1, 2, 3, 4, 5, 6;

-- Partial covering index for `where window_id = 'seven_day' order by provider, source, ts`
-- so `listSubscriptions()` runs as a pure index-only scan without sorting.
create index if not exists quota_samples_seven_day_idx
  on quota_samples (provider, source, ts)
  include (used_pct, reset_at, plan)
  where window_id = 'seven_day';

analyze events_source_buckets;
analyze quota_samples;
