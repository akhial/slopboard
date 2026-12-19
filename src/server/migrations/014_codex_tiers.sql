-- Use the same outbound speed for the request feed and the model summaries.
-- Auto can omit service_tier on the wire. An explicit speed needs evidence
-- that the proxy actually forwarded it.
create function codex_forwarded_speed(effective_tier text, requested_tier text)
returns text language sql immutable parallel safe as $$
  select case
    when effective_tier is null or effective_tier = '' then
      case when requested_tier = 'auto' then 'auto' else 'unknown' end
    when effective_tier in ('priority', 'fast') then 'fast'
    when effective_tier in ('ultrafast', 'ultra-fast', 'ultra_fast') then 'ultrafast'
    when effective_tier in ('default', 'standard') then 'standard'
    when effective_tier in ('auto', 'flex', 'unknown') then effective_tier
    else 'other'
  end
$$;

-- Keep the existing speed for pricing. Two turns with the same price can
-- have different outbound tiers, even on the same persistent connection.
alter table events_bucket_rollup
  add column forwarded_speed text not null default '',
  drop constraint events_bucket_rollup_pkey,
  add primary key (
    bucket_utc, key_hash, provider, model, requested_model,
    speed, is_subagent, has_unclassified, has_sub_cost, has_quota, forwarded_speed
  );

-- Rebuild existing summaries on the next refresh. New or pending buckets
-- are already queued by the events triggers.
insert into events_dirty_bucket_log (bucket_utc)
select distinct bucket_utc from events_bucket_rollup where lower(provider) = 'codex';
