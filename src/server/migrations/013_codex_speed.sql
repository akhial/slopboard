-- CLIProxyAPI distinguishes the client's choice, the final outbound request
-- and the response. Keep all three, including the upstream usage field that
-- older proxies sent without a response_service_tier.
alter table events
  add column effective_service_tier text,
  add column response_service_tier text,
  add column upstream_service_tier text;

-- Match the other scalar columns from migration 006.
alter table events
  alter column effective_service_tier set storage main,
  alter column response_service_tier set storage main,
  alter column upstream_service_tier set storage main;

alter table events_bucket_rollup
  add column confirmed_events integer not null default 0,
  add column ok_tokens bigint not null default 0;

-- Append columns in place so grants and views depending on events_v survive.
-- The pre-existing e.* projection was frozen when migration 003 ran.
create or replace view events_v as
select
  e.event_id, e.ts, e.ingested_at, e.key_hash, e.request_id, e.trace_id,
  e.session_id, e.parent_session_id, e.thread_id, e.is_subagent, e.is_fork,
  e.is_compaction, e.node_kind, e.provider, e.executor_type, e.model, e.alias,
  e.requested_model, e.response_model, e.endpoint, e.auth_type, e.auth_index,
  e.source, e.reasoning_effort, e.service_tier, e.speed, e.stream, e.generate,
  e.failed, e.status_code, e.fail_code, e.input_tokens, e.cache_read_tokens,
  e.cache_write_tokens, e.cache_write_1h_tokens, e.output_tokens, e.reasoning_tokens,
  e.unclassified_tokens, e.total_tokens, e.token_quality, e.latency_ms, e.ttft_ms,
  e.client_ip, e.user_agent, e.raw, e.quota_used_pct, e.quota_reset_at, e.quota_weeks, e.sub_cost_usd,
  coalesce(k.person_id, 'shared') as person_id,
  coalesce(pe.name, 'Shared key') as person_name,
  (k.person_id is null) as unassigned,
  mp.price_source,
  calc.api_cost_usd,
  calc.api_cost_usd as cost_usd,
  e.effective_service_tier, e.response_service_tier, e.upstream_service_tier
from events e
left join api_keys k on k.key_hash = e.key_hash
left join people pe on pe.id = k.person_id
left join model_pricing mp on mp.model = e.model
cross join lateral (
  select case
    when mp.price_source is null or e.unclassified_tokens > 0 then null
    else ((
        e.input_tokens * mp.input_cost
      + e.cache_read_tokens * mp.cache_read_cost
      + (e.cache_write_tokens - e.cache_write_1h_tokens) * mp.cache_write_cost
      + e.cache_write_1h_tokens * mp.cache_write_1h_cost
      + (e.output_tokens - e.reasoning_tokens) * mp.output_cost
      + e.reasoning_tokens * mp.reasoning_cost
    ) * case when e.speed = 'fast' then coalesce(mp.fast_multiplier, 1) else 1 end)
  end as api_cost_usd
) calc;

-- Recover Codex history from the scrubbed queue records. Work a day at a
-- time to bound the transition tables used by the existing rollup triggers.
-- Buckets without tier data still need their successful tokens. Queue them
-- for refresh directly, so those events need no rewrite.
do $$
declare
  day_start timestamptz;
begin
  for day_start in
    select distinct date_trunc('day', ts) from events where lower(provider) = 'codex' order by 1
  loop
    with tiers as materialized (
      select event_id, ts, nullif(lower(trim(speed)), '') as native_speed,
        coalesce(nullif(lower(trim(service_tier)), ''),
          case when jsonb_typeof(raw->'service_tier') = 'string'
            then nullif(lower(trim(raw->>'service_tier')), '') end,
          case when jsonb_typeof(raw->'request_service_tier') = 'string'
            then nullif(lower(trim(raw->>'request_service_tier')), '') end) as requested,
        case when jsonb_typeof(raw->'effective_service_tier') = 'string'
          then nullif(lower(trim(raw->>'effective_service_tier')), '') end as effective,
        case when jsonb_typeof(raw->'response_service_tier') = 'string'
          then nullif(lower(trim(raw->>'response_service_tier')), '') end as response,
        case when jsonb_typeof(raw->'upstream_service_tier') = 'string'
          then nullif(lower(trim(raw->>'upstream_service_tier')), '') end as upstream
      from events
      where ts >= day_start and ts < day_start + interval '1 day' and lower(provider) = 'codex'
    ), resolved as materialized (
      select *, coalesce(response, upstream, native_speed, effective, requested) as tier
      from tiers
    ), missing as (
      insert into events_dirty_bucket_log (bucket_utc)
      select distinct events_rollup_bucket_utc(ts) from resolved where tier is null
    )
    update events e set
      service_tier = t.requested,
      effective_service_tier = t.effective,
      response_service_tier = t.response,
      upstream_service_tier = t.upstream,
      speed = case t.tier
        when 'priority' then 'fast'
        when 'fast' then 'fast'
        when 'ultrafast' then 'ultrafast'
        when 'ultra-fast' then 'ultrafast'
        when 'ultra_fast' then 'ultrafast'
        when 'standard' then 'standard'
        when 'default' then 'standard'
        when 'auto' then 'auto'
        when 'flex' then 'flex'
        when 'unknown' then 'unknown'
        else 'other'
      end
    from resolved t where t.tier is not null and e.event_id = t.event_id;
  end loop;
end;
$$;
