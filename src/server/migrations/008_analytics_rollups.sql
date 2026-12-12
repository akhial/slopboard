-- Incremental 15-minute analytics rollups for board and person queries.
--
-- Instead of scanning the raw `events` table (millions of wide rows) 15-20 times
-- per board build and sorting every `trace_id` twice for `FAILED_REQUESTS`, we
-- maintain five compact 15-minute UTC summary tables (~100x fewer rows than
-- `events`). 15-minute UTC buckets align cleanly with every IANA timezone on
-- Earth (including +05:30 / +05:45 offsets and DST transitions).
--
-- Statement-level triggers on `events` append affected buckets and failed trace
-- ids to lightweight log tables without row-lock contention. Before serving
-- analytics reads, `ensureRollupsFresh` drains those logs and recomputes only
-- the affected 15-minute buckets and failed traces.

-- Needed for fast dirty-trace refreshes (only queried for traces that failed).
create index if not exists events_trace_idx on events (trace_id);

-- ---------------------------------------------------------------- rollup tables

create table events_bucket_rollup (
  bucket_utc          timestamptz not null,
  key_hash            text not null, -- '' when events.key_hash is null
  provider            text not null,
  model               text not null,
  requested_model     text not null,
  speed               text not null, -- '' when events.speed is null
  is_subagent         boolean not null,
  has_unclassified    boolean not null,
  has_sub_cost        boolean not null,
  has_quota           boolean not null,
  total_events        integer not null,
  ok_events           integer not null,
  rate_limits         integer not null,
  input_tokens        bigint not null,
  cache_read_tokens   bigint not null,
  cache_write_tokens  bigint not null,
  cache_write_1h_tokens bigint not null,
  output_tokens       bigint not null,
  reasoning_tokens    bigint not null,
  unclassified_tokens bigint not null,
  total_tokens        bigint not null,
  sub_cost_usd        double precision,
  quota_weeks         double precision,
  ttft_sum_ms         double precision not null,
  ttft_count          integer not null,
  max_prompt_tokens   bigint not null,
  first_ts            timestamptz not null,
  last_ts             timestamptz not null,
  primary key (
    bucket_utc, key_hash, provider, model, requested_model,
    speed, is_subagent, has_unclassified, has_sub_cost, has_quota
  )
);
create index events_bucket_rollup_key_bucket_idx on events_bucket_rollup (key_hash, bucket_utc);

create table events_thread_buckets (
  bucket_utc      timestamptz not null,
  thread_id       text not null,
  key_hash        text not null, -- '' when events.key_hash is null
  provider        text not null,
  requested_model text not null,
  is_subagent     boolean not null,
  total_events    integer not null,
  ok_events       integer not null,
  total_tokens    bigint not null,
  sub_cost_usd    double precision,
  first_ts        timestamptz not null,
  last_ts         timestamptz not null,
  primary key (bucket_utc, thread_id, key_hash, provider, requested_model, is_subagent)
);
create index events_thread_buckets_key_bucket_idx on events_thread_buckets (key_hash, bucket_utc);

create table events_subagent_buckets (
  bucket_utc timestamptz not null,
  session_id text not null,
  key_hash   text not null, -- '' when events.key_hash is null
  provider   text not null,
  thread_id  text not null, -- '' when events.thread_id is null
  primary key (bucket_utc, session_id, key_hash, provider, thread_id)
);
create index events_subagent_buckets_key_bucket_idx on events_subagent_buckets (key_hash, bucket_utc);

create table events_bucket_extremes (
  bucket_utc        timestamptz not null,
  provider          text not null, -- lower(provider)
  kind              text not null check (kind in ('tokens', 'sub_cost', 'latency')),
  ts                timestamptz not null,
  key_hash          text not null, -- '' when events.key_hash is null
  requested_model   text not null,
  total_tokens      bigint not null,
  cache_read_tokens bigint not null,
  prompt_tokens     bigint not null,
  sub_cost_usd      double precision,
  latency_ms        bigint,
  primary key (bucket_utc, provider, kind)
);

-- Tracks every trace_id that has at least one failed attempt, plus its compact
-- per-bucket breakdown so `count(distinct trace_id) - count(distinct trace_id)
-- filter (where not failed)` is 100% exact without ever sorting non-failed traces.
create table events_failed_traces (
  trace_id text primary key
);

create table events_failed_trace_buckets (
  trace_id        text not null,
  bucket_utc      timestamptz not null,
  key_hash        text not null, -- '' when events.key_hash is null
  provider        text not null,
  requested_model text not null,
  thread_id       text not null, -- '' when events.thread_id is null
  has_ok          boolean not null,
  has_failed      boolean not null,
  primary key (trace_id, bucket_utc, key_hash, provider, requested_model, thread_id)
);
create index events_failed_trace_buckets_bucket_idx on events_failed_trace_buckets (bucket_utc);
create index events_failed_trace_buckets_key_bucket_idx on events_failed_trace_buckets (key_hash, bucket_utc);

-- Append-only dirty logs (no PK conflict -> zero row-lock contention with writers).
create table events_dirty_bucket_log (
  bucket_utc timestamptz not null
);

create table events_dirty_trace_log (
  trace_id text not null
);

-- ---------------------------------------------------------------- triggers

create function events_rollup_bucket_utc(ts timestamptz) returns timestamptz
language sql immutable parallel safe as $$
  select date_bin('15 minutes', ts, timestamptz '2000-01-01 00:00:00+00')
$$;

create function events_mark_dirty_insert() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into events_dirty_bucket_log (bucket_utc)
  select distinct events_rollup_bucket_utc(ts) from new_rows;

  insert into events_failed_traces (trace_id)
  select distinct trace_id from new_rows where failed
  on conflict do nothing;

  insert into events_dirty_trace_log (trace_id)
  select distinct n.trace_id
  from new_rows n
  where n.failed
     or exists (select 1 from events_failed_traces ft where ft.trace_id = n.trace_id);

  return null;
end;
$$;

create function events_mark_dirty_update() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into events_dirty_bucket_log (bucket_utc)
  select distinct events_rollup_bucket_utc(ts)
  from (
    select ts from old_rows
    union all
    select ts from new_rows
  ) t;

  insert into events_failed_traces (trace_id)
  select distinct trace_id from new_rows where failed
  on conflict do nothing;

  insert into events_dirty_trace_log (trace_id)
  select distinct t.trace_id
  from (
    select n.trace_id
    from new_rows n
    join old_rows o on o.event_id = n.event_id
    where (n.failed is distinct from o.failed
        or n.trace_id is distinct from o.trace_id
        or n.ts is distinct from o.ts
        or n.key_hash is distinct from o.key_hash
        or n.provider is distinct from o.provider
        or n.requested_model is distinct from o.requested_model
        or n.thread_id is distinct from o.thread_id)
      and (n.failed or o.failed
        or exists (select 1 from events_failed_traces ft where ft.trace_id = n.trace_id)
        or exists (select 1 from events_failed_traces ft where ft.trace_id = o.trace_id))
    union
    select o.trace_id
    from old_rows o
    join new_rows n on n.event_id = o.event_id
    where o.trace_id is distinct from n.trace_id
      and (o.failed or exists (select 1 from events_failed_traces ft where ft.trace_id = o.trace_id))
  ) t;

  return null;
end;
$$;

create function events_mark_dirty_delete() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into events_dirty_bucket_log (bucket_utc)
  select distinct events_rollup_bucket_utc(ts) from old_rows;

  insert into events_dirty_trace_log (trace_id)
  select distinct o.trace_id
  from old_rows o
  where o.failed
     or exists (select 1 from events_failed_traces ft where ft.trace_id = o.trace_id);

  return null;
end;
$$;

create function events_clear_rollups_truncate() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from events_bucket_rollup;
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

create trigger events_trg_insert_dirty
  after insert on events
  referencing new table as new_rows
  for each statement execute function events_mark_dirty_insert();

create trigger events_trg_update_dirty
  after update on events
  referencing old table as old_rows new table as new_rows
  for each statement execute function events_mark_dirty_update();

create trigger events_trg_delete_dirty
  after delete on events
  referencing old table as old_rows
  for each statement execute function events_mark_dirty_delete();

create trigger events_trg_truncate_rollups
  after truncate on events
  for each statement execute function events_clear_rollups_truncate();

-- ---------------------------------------------------------------- initial backfill

insert into events_bucket_rollup (
  bucket_utc, key_hash, provider, model, requested_model, speed,
  is_subagent, has_unclassified, has_sub_cost, has_quota,
  total_events, ok_events, rate_limits,
  input_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
  output_tokens, reasoning_tokens, unclassified_tokens, total_tokens,
  sub_cost_usd, quota_weeks, ttft_sum_ms, ttft_count, max_prompt_tokens,
  first_ts, last_ts
)
select
  events_rollup_bucket_utc(ts) as bucket_utc,
  coalesce(key_hash, '') as key_hash,
  provider,
  model,
  requested_model,
  coalesce(speed, '') as speed,
  is_subagent,
  (unclassified_tokens > 0) as has_unclassified,
  (sub_cost_usd is not null) as has_sub_cost,
  (quota_weeks is not null) as has_quota,
  count(*)::int as total_events,
  (count(*) filter (where not failed))::int as ok_events,
  (count(*) filter (where status_code = 429))::int as rate_limits,
  coalesce(sum(input_tokens), 0)::bigint as input_tokens,
  coalesce(sum(cache_read_tokens), 0)::bigint as cache_read_tokens,
  coalesce(sum(cache_write_tokens), 0)::bigint as cache_write_tokens,
  coalesce(sum(cache_write_1h_tokens), 0)::bigint as cache_write_1h_tokens,
  coalesce(sum(output_tokens), 0)::bigint as output_tokens,
  coalesce(sum(reasoning_tokens), 0)::bigint as reasoning_tokens,
  coalesce(sum(unclassified_tokens), 0)::bigint as unclassified_tokens,
  coalesce(sum(total_tokens), 0)::bigint as total_tokens,
  sum(sub_cost_usd)::float8 as sub_cost_usd,
  sum(quota_weeks)::float8 as quota_weeks,
  coalesce(sum(ttft_ms) filter (where not failed and ttft_ms > 0), 0)::float8 as ttft_sum_ms,
  (count(*) filter (where not failed and ttft_ms > 0))::int as ttft_count,
  coalesce(max(input_tokens + cache_read_tokens + cache_write_tokens + unclassified_tokens), 0)::bigint as max_prompt_tokens,
  min(ts) as first_ts,
  max(ts) as last_ts
from events
group by 1, 2, 3, 4, 5, 6, 7, 8, 9, 10;

insert into events_thread_buckets (
  bucket_utc, thread_id, key_hash, provider, requested_model, is_subagent,
  total_events, ok_events, total_tokens, sub_cost_usd, first_ts, last_ts
)
select
  events_rollup_bucket_utc(ts) as bucket_utc,
  thread_id,
  coalesce(key_hash, '') as key_hash,
  provider,
  requested_model,
  is_subagent,
  count(*)::int as total_events,
  (count(*) filter (where not failed))::int as ok_events,
  coalesce(sum(total_tokens), 0)::bigint as total_tokens,
  sum(sub_cost_usd)::float8 as sub_cost_usd,
  min(ts) as first_ts,
  max(ts) as last_ts
from events
where thread_id is not null
group by 1, 2, 3, 4, 5, 6;

insert into events_subagent_buckets (bucket_utc, session_id, key_hash, provider, thread_id)
select distinct
  events_rollup_bucket_utc(ts) as bucket_utc,
  session_id,
  coalesce(key_hash, '') as key_hash,
  provider,
  coalesce(thread_id, '') as thread_id
from events
where is_subagent and session_id is not null;

insert into events_bucket_extremes (
  bucket_utc, provider, kind, ts, key_hash, requested_model,
  total_tokens, cache_read_tokens, prompt_tokens, sub_cost_usd, latency_ms
)
select distinct on (events_rollup_bucket_utc(ts), lower(provider))
  events_rollup_bucket_utc(ts) as bucket_utc,
  lower(provider) as provider,
  'tokens' as kind,
  ts,
  coalesce(key_hash, '') as key_hash,
  requested_model,
  total_tokens,
  cache_read_tokens,
  (input_tokens + cache_read_tokens + cache_write_tokens) as prompt_tokens,
  sub_cost_usd,
  latency_ms
from events
where total_tokens > 0
order by events_rollup_bucket_utc(ts), lower(provider), total_tokens desc, ts asc, event_id asc;

insert into events_bucket_extremes (
  bucket_utc, provider, kind, ts, key_hash, requested_model,
  total_tokens, cache_read_tokens, prompt_tokens, sub_cost_usd, latency_ms
)
select distinct on (events_rollup_bucket_utc(ts), lower(provider))
  events_rollup_bucket_utc(ts) as bucket_utc,
  lower(provider) as provider,
  'sub_cost' as kind,
  ts,
  coalesce(key_hash, '') as key_hash,
  requested_model,
  total_tokens,
  cache_read_tokens,
  (input_tokens + cache_read_tokens + cache_write_tokens) as prompt_tokens,
  sub_cost_usd,
  latency_ms
from events
where sub_cost_usd > 0
order by events_rollup_bucket_utc(ts), lower(provider), sub_cost_usd desc, ts asc, event_id asc;

insert into events_bucket_extremes (
  bucket_utc, provider, kind, ts, key_hash, requested_model,
  total_tokens, cache_read_tokens, prompt_tokens, sub_cost_usd, latency_ms
)
select distinct on (events_rollup_bucket_utc(ts), lower(provider))
  events_rollup_bucket_utc(ts) as bucket_utc,
  lower(provider) as provider,
  'latency' as kind,
  ts,
  coalesce(key_hash, '') as key_hash,
  requested_model,
  total_tokens,
  cache_read_tokens,
  (input_tokens + cache_read_tokens + cache_write_tokens) as prompt_tokens,
  sub_cost_usd,
  latency_ms
from events
where not failed and latency_ms > 0
order by events_rollup_bucket_utc(ts), lower(provider), latency_ms desc, ts asc, event_id asc;

insert into events_failed_traces (trace_id)
select distinct trace_id from events where failed;

insert into events_failed_trace_buckets (
  trace_id, bucket_utc, key_hash, provider, requested_model, thread_id,
  has_ok, has_failed
)
select
  e.trace_id,
  events_rollup_bucket_utc(e.ts) as bucket_utc,
  coalesce(e.key_hash, '') as key_hash,
  e.provider,
  e.requested_model,
  coalesce(e.thread_id, '') as thread_id,
  bool_or(not e.failed) as has_ok,
  bool_or(e.failed) as has_failed
from events e
join events_failed_traces ft on ft.trace_id = e.trace_id
group by 1, 2, 3, 4, 5, 6;

analyze events_bucket_rollup;
analyze events_thread_buckets;
analyze events_subagent_buckets;
analyze events_bucket_extremes;
analyze events_failed_traces;
analyze events_failed_trace_buckets;

