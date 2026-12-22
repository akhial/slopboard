-- Temporary provider usage-multiplier promotions (e.g. Anthropic's 2x holiday
-- usage promo). During an active window [starts_at, ends_at), each request
-- consumes 1 / multiplier as much subscription quota as normal, while real
-- quota_weeks and sub_cost_usd remain truthful.

create table usage_multipliers (
  id         serial primary key,
  provider   text not null check (provider = lower(trim(provider)) and provider <> ''),
  multiplier double precision not null check (multiplier > 0 and multiplier < 'infinity'::double precision),
  starts_at  timestamptz not null,
  ends_at    timestamptz,
  note       text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at is null or ends_at > starts_at)
);

create index usage_multipliers_provider_window_idx
  on usage_multipliers (provider, starts_at desc, id desc);

create function usage_multipliers_touch_updated_at() returns trigger
language plpgsql as $$
begin
  if new.updated_at is not distinct from old.updated_at then
    new.updated_at := now();
  end if;
  return new;
end;
$$;

create trigger usage_multipliers_trg_updated_at
  before update on usage_multipliers
  for each row execute function usage_multipliers_touch_updated_at();

create function usage_multiplier_at(p_provider text, p_ts timestamptz)
returns double precision language sql stable parallel safe as $$
  select coalesce(
    (
      select um.multiplier
      from usage_multipliers um
      where um.provider = lower(p_provider)
        and p_ts >= um.starts_at
        and (um.ends_at is null or p_ts < um.ends_at)
      order by um.starts_at desc, um.id desc
      limit 1
    ),
    1.0
  )
$$;

-- Include usage_multiplier in events_bucket_rollup so board/person queries can
-- report both actual (with-promo) and normalized 1x (without-promo) subsidy
-- even when a promo starts or ends mid-bucket.
alter table events_bucket_rollup
  add column usage_multiplier double precision not null default 1
    check (usage_multiplier > 0 and usage_multiplier < 'infinity'::double precision),
  drop constraint events_bucket_rollup_pkey,
  add primary key (
    bucket_utc, key_hash, provider, model, requested_model,
    speed, is_subagent, has_unclassified, has_sub_cost, has_quota, forwarded_speed, usage_multiplier
  );

create function usage_multipliers_mark_dirty_insert() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into events_dirty_bucket_log (bucket_utc)
  select distinct r.bucket_utc
  from events_bucket_rollup r
  join new_rows w
    on lower(r.provider) = w.provider
   and r.bucket_utc >= events_rollup_bucket_utc(w.starts_at)
   and (w.ends_at is null or r.bucket_utc < w.ends_at);
  return null;
end;
$$;

create function usage_multipliers_mark_dirty_update() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into events_dirty_bucket_log (bucket_utc)
  select distinct r.bucket_utc
  from events_bucket_rollup r
  join (
    select provider, starts_at, ends_at from old_rows
    union all
    select provider, starts_at, ends_at from new_rows
  ) w
    on lower(r.provider) = w.provider
   and r.bucket_utc >= events_rollup_bucket_utc(w.starts_at)
   and (w.ends_at is null or r.bucket_utc < w.ends_at);
  return null;
end;
$$;

create function usage_multipliers_mark_dirty_delete() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into events_dirty_bucket_log (bucket_utc)
  select distinct r.bucket_utc
  from events_bucket_rollup r
  join old_rows w
    on lower(r.provider) = w.provider
   and r.bucket_utc >= events_rollup_bucket_utc(w.starts_at)
   and (w.ends_at is null or r.bucket_utc < w.ends_at);
  return null;
end;
$$;

create function usage_multipliers_mark_dirty_truncate() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into events_dirty_bucket_log (bucket_utc)
  select distinct bucket_utc
  from events_bucket_rollup
  where usage_multiplier <> 1;
  return null;
end;
$$;

create trigger usage_multipliers_trg_insert_dirty
  after insert on usage_multipliers
  referencing new table as new_rows
  for each statement execute function usage_multipliers_mark_dirty_insert();

create trigger usage_multipliers_trg_update_dirty
  after update on usage_multipliers
  referencing old table as old_rows new table as new_rows
  for each statement execute function usage_multipliers_mark_dirty_update();

create trigger usage_multipliers_trg_delete_dirty
  after delete on usage_multipliers
  referencing old table as old_rows
  for each statement execute function usage_multipliers_mark_dirty_delete();

create trigger usage_multipliers_trg_truncate_dirty
  after truncate on usage_multipliers
  for each statement execute function usage_multipliers_mark_dirty_truncate();

-- Append usage_multiplier to events_v in place so existing grants/dependents survive.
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
  e.effective_service_tier, e.response_service_tier, e.upstream_service_tier,
  usage_multiplier_at(e.provider, e.ts) as usage_multiplier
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

-- Seed Anthropic's Holiday 2x usage promotion:
-- Dec 21, 2026 11:00 AM PT (19:00 UTC) through Jan 3, 2027 4:00 PM PT (Jan 4 00:00 UTC).
-- The insert trigger above automatically queues any already-rolled-up Claude
-- buckets in this window for refresh.
insert into usage_multipliers (provider, multiplier, starts_at, ends_at, note)
values (
  'claude',
  2,
  '2026-12-21T19:00:00Z'::timestamptz,
  '2027-01-04T00:00:00Z'::timestamptz,
  'Anthropic Holiday 2x usage promotion'
);
