-- Two turns with the same resolved speed can have different client choices.
-- Keep those turns separate without changing the speed used for pricing.
alter table events_bucket_rollup
  add column requested_tier text not null default '',
  add column forwarded_tier text not null default '',
  add column reported_tier text not null default '',
  drop constraint events_bucket_rollup_pkey,
  add primary key (
    bucket_utc, key_hash, provider, model, requested_model,
    speed, is_subagent, has_unclassified, has_sub_cost, has_quota,
    requested_tier, forwarded_tier, reported_tier
  );

-- Rebuild existing summaries on the next refresh. New or pending buckets
-- are already queued by the events triggers.
insert into events_dirty_bucket_log (bucket_utc)
select distinct bucket_utc from events_bucket_rollup where lower(provider) = 'codex';
