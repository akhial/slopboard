// Incremental 15-minute analytics rollups.
//
// Triggers on `events` append affected 15-minute UTC buckets and failed trace
// ids into `events_dirty_bucket_log` and `events_dirty_trace_log`. Before
// reading from the rollup tables, `ensureRollupsFresh` drains those logs and
// recomputes only the dirty buckets and traces.

import type { Db } from "./db.ts";

export const ROLLUP_BUCKET_MS = 15 * 60 * 1000;
/** Cap merged refresh windows to 24h so even full-history rewrites stay bounded in memory. */
const MAX_MERGED_RANGE_MS = 24 * 60 * 60 * 1000;
/** Distinct from MIGRATION_LOCK (7_310_318) in db.ts. */
const ROLLUP_LOCK = 7_310_319;

/** SQL expression for per-row API list cost on `events_bucket_rollup r` joined to `model_pricing mp`. */
export const ROLLUP_API_COST_SQL = `
  case
    when mp.price_source is null or r.has_unclassified then null
    else ((
        r.input_tokens * mp.input_cost
      + r.cache_read_tokens * mp.cache_read_cost
      + (r.cache_write_tokens - r.cache_write_1h_tokens) * mp.cache_write_cost
      + r.cache_write_1h_tokens * mp.cache_write_1h_cost
      + (r.output_tokens - r.reasoning_tokens) * mp.output_cost
      + r.reasoning_tokens * mp.reasoning_cost
    ) * case when r.speed = 'fast' then coalesce(mp.fast_multiplier, 1) else 1 end)
  end`;

function toIso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value) return new Date(value).toISOString();
  return null;
}

/** Merges sorted 15-minute bucket timestamps into non-overlapping [start, end) ranges (capped at 24h each). */
export function mergeBucketRanges(sortedBucketsMs: readonly number[]): { starts: string[]; ends: string[] } {
  const starts: string[] = [];
  const ends: string[] = [];
  for (const b of sortedBucketsMs) {
    const nextEnd = b + ROLLUP_BUCKET_MS;
    if (starts.length > 0) {
      const lastIdx = ends.length - 1;
      const lastStartMs = Date.parse(starts[lastIdx]!);
      const lastEndMs = Date.parse(ends[lastIdx]!);
      if (b <= lastEndMs && nextEnd - lastStartMs <= MAX_MERGED_RANGE_MS) {
        if (nextEnd > lastEndMs) ends[lastIdx] = new Date(nextEnd).toISOString();
        continue;
      }
    }
    starts.push(new Date(b).toISOString());
    ends.push(new Date(nextEnd).toISOString());
  }
  return { starts, ends };
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Ensures all 15-minute rollup tables reflect every committed write to `events`.
 * Fast-paths in a single lightweight EXISTS check when nothing is dirty.
 */
export async function ensureRollupsFresh(sql: Db): Promise<void> {
  const [check] = await sql<{ has_buckets: boolean; has_traces: boolean }[]>`
    select
      exists (select 1 from events_dirty_bucket_log) as has_buckets,
      exists (select 1 from events_dirty_trace_log) as has_traces`;
  if (!check?.has_buckets && !check?.has_traces) return;

  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${ROLLUP_LOCK})`;

    const dirtyBucketRows = await tx<{ bucket_utc: unknown }[]>`
      with drained as (
        delete from events_dirty_bucket_log returning bucket_utc
      )
      select distinct bucket_utc from drained order by 1`;

    const dirtyTraceRows = await tx<{ trace_id: string }[]>`
      with drained as (
        delete from events_dirty_trace_log returning trace_id
      )
      select distinct trace_id from drained`;

    const bucketIsoSet = new Set<string>();
    const bucketMsList: number[] = [];
    for (const r of dirtyBucketRows) {
      const iso = toIso(r.bucket_utc);
      if (!iso || bucketIsoSet.has(iso)) continue;
      bucketIsoSet.add(iso);
      bucketMsList.push(Date.parse(iso));
    }
    bucketMsList.sort((a, b) => a - b);

    if (bucketMsList.length > 0) {
      const bucketIsos = [...bucketIsoSet];
      for (const batch of chunks(bucketIsos, 2000)) {
        await tx`delete from events_bucket_rollup where bucket_utc = any((${batch}::text[])::timestamptz[])`;
        await tx`delete from events_source_buckets where bucket_utc = any((${batch}::text[])::timestamptz[])`;
        await tx`delete from events_thread_buckets where bucket_utc = any((${batch}::text[])::timestamptz[])`;
        await tx`delete from events_subagent_buckets where bucket_utc = any((${batch}::text[])::timestamptz[])`;
        await tx`delete from events_bucket_extremes where bucket_utc = any((${batch}::text[])::timestamptz[])`;
      }

      const { starts, ends } = mergeBucketRanges(bucketMsList);
      // Pass scalar bounds (`ev.ts >= $1 and ev.ts < $2`) per merged range so
      // Postgres always uses `events_ts_idx` instead of misestimating an opaque
      // `unnest(...) join events` and falling back to a full seq scan.
      for (let i = 0; i < starts.length; i++) {
        const rangeStart = starts[i]!;
        const rangeEnd = ends[i]!;

        await tx`
          insert into events_bucket_rollup (
            bucket_utc, key_hash, provider, model, requested_model, speed,
            is_subagent, has_unclassified, has_sub_cost, has_quota,
            requested_tier, forwarded_tier, reported_tier,
            total_events, ok_events, rate_limits, confirmed_events, ok_tokens,
            input_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
            output_tokens, reasoning_tokens, unclassified_tokens, total_tokens,
            sub_cost_usd, quota_weeks, ttft_sum_ms, ttft_count, max_prompt_tokens,
            first_ts, last_ts
          )
          select
            events_rollup_bucket_utc(ev.ts) as bucket_utc,
            coalesce(ev.key_hash, '') as key_hash,
            ev.provider,
            ev.model,
            ev.requested_model,
            coalesce(ev.speed, '') as speed,
            ev.is_subagent,
            (ev.unclassified_tokens > 0) as has_unclassified,
            (ev.sub_cost_usd is not null) as has_sub_cost,
            (ev.quota_weeks is not null) as has_quota,
            -- Bound indexed tier strings. Longer, unrecognized names still map to Other.
            case when lower(ev.provider) = 'codex' then left(coalesce(ev.service_tier, ''), 32) else '' end,
            case when lower(ev.provider) = 'codex' then left(coalesce(ev.effective_service_tier, ''), 32) else '' end,
            case when lower(ev.provider) = 'codex' then left(coalesce(ev.response_service_tier, ev.upstream_service_tier, ''), 32) else '' end,
            count(*)::int as total_events,
            (count(*) filter (where not ev.failed))::int as ok_events,
            (count(*) filter (where ev.status_code = 429))::int as rate_limits,
            (count(*) filter (where not ev.failed and
              coalesce(ev.response_service_tier, ev.upstream_service_tier) <> 'unknown'))::int as confirmed_events,
            coalesce(sum(ev.total_tokens) filter (where not ev.failed), 0)::bigint as ok_tokens,
            coalesce(sum(ev.input_tokens), 0)::bigint as input_tokens,
            coalesce(sum(ev.cache_read_tokens), 0)::bigint as cache_read_tokens,
            coalesce(sum(ev.cache_write_tokens), 0)::bigint as cache_write_tokens,
            coalesce(sum(ev.cache_write_1h_tokens), 0)::bigint as cache_write_1h_tokens,
            coalesce(sum(ev.output_tokens), 0)::bigint as output_tokens,
            coalesce(sum(ev.reasoning_tokens), 0)::bigint as reasoning_tokens,
            coalesce(sum(ev.unclassified_tokens), 0)::bigint as unclassified_tokens,
            coalesce(sum(ev.total_tokens), 0)::bigint as total_tokens,
            sum(ev.sub_cost_usd)::float8 as sub_cost_usd,
            sum(ev.quota_weeks)::float8 as quota_weeks,
            coalesce(sum(ev.ttft_ms) filter (where not ev.failed and ev.ttft_ms > 0), 0)::float8 as ttft_sum_ms,
            (count(*) filter (where not ev.failed and ev.ttft_ms > 0))::int as ttft_count,
            coalesce(max(ev.input_tokens + ev.cache_read_tokens + ev.cache_write_tokens + ev.unclassified_tokens), 0)::bigint as max_prompt_tokens,
            min(ev.ts) as first_ts,
            max(ev.ts) as last_ts
          from events ev
          where ev.ts >= ${rangeStart}::timestamptz and ev.ts < ${rangeEnd}::timestamptz
          group by 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13`;

        await tx`
          insert into events_source_buckets (
            bucket_utc, provider, source, model, speed, has_unclassified,
            total_events, input_tokens, cache_read_tokens, cache_write_tokens,
            cache_write_1h_tokens, output_tokens, reasoning_tokens,
            sub_cost_usd, quota_weeks
          )
          select
            events_rollup_bucket_utc(ev.ts) as bucket_utc,
            lower(ev.provider) as provider,
            ev.source,
            ev.model,
            coalesce(ev.speed, '') as speed,
            (ev.unclassified_tokens > 0) as has_unclassified,
            count(*)::int as total_events,
            coalesce(sum(ev.input_tokens), 0)::bigint as input_tokens,
            coalesce(sum(ev.cache_read_tokens), 0)::bigint as cache_read_tokens,
            coalesce(sum(ev.cache_write_tokens), 0)::bigint as cache_write_tokens,
            coalesce(sum(ev.cache_write_1h_tokens), 0)::bigint as cache_write_1h_tokens,
            coalesce(sum(ev.output_tokens), 0)::bigint as output_tokens,
            coalesce(sum(ev.reasoning_tokens), 0)::bigint as reasoning_tokens,
            sum(ev.sub_cost_usd)::float8 as sub_cost_usd,
            sum(ev.quota_weeks)::float8 as quota_weeks
          from events ev
          where ev.ts >= ${rangeStart}::timestamptz and ev.ts < ${rangeEnd}::timestamptz
            and ev.source is not null
          group by 1, 2, 3, 4, 5, 6`;

        await tx`
          insert into events_thread_buckets (
            bucket_utc, thread_id, key_hash, provider, requested_model, is_subagent,
            total_events, ok_events, total_tokens, sub_cost_usd, first_ts, last_ts
          )
          select
            events_rollup_bucket_utc(ev.ts) as bucket_utc,
            ev.thread_id,
            coalesce(ev.key_hash, '') as key_hash,
            ev.provider,
            ev.requested_model,
            ev.is_subagent,
            count(*)::int as total_events,
            (count(*) filter (where not ev.failed))::int as ok_events,
            coalesce(sum(ev.total_tokens), 0)::bigint as total_tokens,
            sum(ev.sub_cost_usd)::float8 as sub_cost_usd,
            min(ev.ts) as first_ts,
            max(ev.ts) as last_ts
          from events ev
          where ev.ts >= ${rangeStart}::timestamptz and ev.ts < ${rangeEnd}::timestamptz
            and ev.thread_id is not null
          group by 1, 2, 3, 4, 5, 6`;

        await tx`
          insert into events_subagent_buckets (bucket_utc, session_id, key_hash, provider, thread_id)
          select distinct
            events_rollup_bucket_utc(ev.ts) as bucket_utc,
            ev.session_id,
            coalesce(ev.key_hash, '') as key_hash,
            ev.provider,
            coalesce(ev.thread_id, '') as thread_id
          from events ev
          where ev.ts >= ${rangeStart}::timestamptz and ev.ts < ${rangeEnd}::timestamptz
            and ev.is_subagent and ev.session_id is not null`;

        await tx`
          with scoped as (
            select
              events_rollup_bucket_utc(ev.ts) as bucket_utc,
              lower(ev.provider) as provider,
              ev.event_id,
              ev.ts,
              coalesce(ev.key_hash, '') as key_hash,
              ev.requested_model,
              ev.total_tokens,
              ev.cache_read_tokens,
              (ev.input_tokens + ev.cache_read_tokens + ev.cache_write_tokens) as prompt_tokens,
              ev.sub_cost_usd,
              ev.latency_ms,
              ev.failed
            from events ev
            where ev.ts >= ${rangeStart}::timestamptz and ev.ts < ${rangeEnd}::timestamptz
          )
          insert into events_bucket_extremes (
            bucket_utc, provider, kind, ts, key_hash, requested_model,
            total_tokens, cache_read_tokens, prompt_tokens, sub_cost_usd, latency_ms
          )
          (
            select distinct on (bucket_utc, provider)
              bucket_utc, provider, 'tokens' as kind, ts, key_hash, requested_model,
              total_tokens, cache_read_tokens, prompt_tokens, sub_cost_usd, latency_ms
            from scoped
            where total_tokens > 0
            order by bucket_utc, provider, total_tokens desc, ts asc, event_id asc
          )
          union all
          (
            select distinct on (bucket_utc, provider)
              bucket_utc, provider, 'sub_cost' as kind, ts, key_hash, requested_model,
              total_tokens, cache_read_tokens, prompt_tokens, sub_cost_usd, latency_ms
            from scoped
            where sub_cost_usd > 0
            order by bucket_utc, provider, sub_cost_usd desc, ts asc, event_id asc
          )
          union all
          (
            select distinct on (bucket_utc, provider)
              bucket_utc, provider, 'latency' as kind, ts, key_hash, requested_model,
              total_tokens, cache_read_tokens, prompt_tokens, sub_cost_usd, latency_ms
            from scoped
            where not failed and latency_ms > 0
            order by bucket_utc, provider, latency_ms desc, ts asc, event_id asc
          )`;
      }
    }

    const traceIds = dirtyTraceRows.map((r) => String(r.trace_id)).filter(Boolean);
    if (traceIds.length > 0) {
      for (const batch of chunks(traceIds, 2000)) {
        await tx`delete from events_failed_trace_buckets where trace_id = any(${batch}::text[])`;
        await tx`
          with still_failed as (
            select trace_id
            from events
            where trace_id = any(${batch}::text[])
            group by trace_id
            having bool_or(failed)
          )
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
          join still_failed sf on sf.trace_id = e.trace_id
          group by 1, 2, 3, 4, 5, 6`;

        await tx`
          delete from events_failed_traces
          where trace_id = any(${batch}::text[])
            and not exists (
              select 1 from events_failed_trace_buckets fb where fb.trace_id = events_failed_traces.trace_id
            )`;
      }
    }
  });
}
