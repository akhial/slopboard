// Builds the Board of src/shared/api.ts out of Postgres.

import type {
  Board,
  BoardTotals,
  CostMode,
  HeatCell,
  LiveEvent,
  ModelRow,
  MonthlyPersonSpend,
  MonthlySpendMonth,
  PersonRow,
  ProviderEconomics,
  RangeKey,
  Timeline,
  TokenCounts,
} from "../shared/api.ts";
import { buildAwards, buildRecords, type PersonStats, type RecordInputs } from "./awards.ts";
import { num, numOrNull, type Db } from "./db.ts";
import { displayModelName } from "./format.ts";
import { buildHolderOverview } from "./holders.ts";
import { buildPoolStatuses, type PoolAccountInput } from "./pools.ts";
import { ensureRollupsFresh, ROLLUP_API_COST_SQL } from "./rollups.ts";
import { CODEX_SPEEDS_SQL, RECENT_TIER_SQL, recentCodex, speedsByModel, type ModelSpeedUsage } from "./speeds.ts";
import { buildBoardSubscriptionOps, type SubscriptionTargets, type TargetRange } from "./subscription-plan.ts";
import { listSubscriptions, loadSubscriptionInputs } from "./subscriptions.ts";
import { loadUsageMultipliers } from "./usage-multipliers.ts";

export const RANGES: readonly RangeKey[] = ["today", "7d", "30d", "all"];
export const SHARED_ID = "shared";
export const SHARED_NAME = "Shared key";

const PROVIDER_ORDER = ["claude", "codex", "antigravity"];
const PROVIDER_TOKEN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_PROVIDERS = 20;

export function isRangeKey(value: unknown): value is RangeKey {
  return typeof value === "string" && (RANGES as readonly string[]).includes(value);
}

/** Canonical display order for available providers: core providers first, then alphabetical. */
export function sortAvailableProviders(providers: Iterable<string>): string[] {
  const unique = new Set<string>();
  for (const p of providers) {
    const clean = p.trim().toLowerCase();
    if (clean) unique.add(clean);
  }
  return [...unique].sort((a, b) => {
    const ia = PROVIDER_ORDER.indexOf(a);
    const ib = PROVIDER_ORDER.indexOf(b);
    if (ia !== -1 || ib !== -1) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    return a.localeCompare(b);
  });
}

/** Canonical sorted, deduplicated lowercase provider filter, or null when unfiltered. */
export function normalizeProviders(providers: readonly string[] | null | undefined): string[] | null {
  if (!providers || providers.length === 0) return null;
  const set = new Set<string>();
  for (const p of providers) {
    const clean = p.trim().toLowerCase();
    if (clean) set.add(clean);
  }
  return set.size > 0 ? [...set].sort() : null;
}

/** Parses one or more `providers` query parameter values (comma-separated or repeated). */
export function parseProvidersParam(
  rawValues: readonly string[],
): { ok: true; providers: string[] | null } | { ok: false; error: string } {
  if (rawValues.length === 0) return { ok: true, providers: null };
  const set = new Set<string>();
  for (const raw of rawValues) {
    for (const part of raw.split(",")) {
      const clean = part.trim().toLowerCase();
      if (!clean) continue;
      if (!PROVIDER_TOKEN.test(clean)) {
        return { ok: false, error: `invalid provider "${part.trim()}"` };
      }
      set.add(clean);
      if (set.size > MAX_PROVIDERS) {
        return { ok: false, error: `too many providers (max ${MAX_PROVIDERS})` };
      }
    }
  }
  if (set.size === 0) return { ok: false, error: "providers must name at least one provider" };
  return { ok: true, providers: [...set].sort() };
}

/** Whole days before today that the range reaches back. */
const DAYS_BACK: Record<Exclude<RangeKey, "all">, number> = { today: 0, "7d": 6, "30d": 29 };

type Row = Record<string, unknown>;

async function query(sql: Db, text: string, params: unknown[] = []): Promise<Row[]> {
  return (await sql.unsafe(text, params)) as unknown as Row[];
}

function asJson<T>(value: unknown): T {
  return (typeof value === "string" ? JSON.parse(value) : value) as T;
}

function tokenCounts(row: Row | undefined): TokenCounts {
  const input = num(row?.input);
  const cacheRead = num(row?.cache_read);
  const cacheWrite = num(row?.cache_write);
  const output = num(row?.output);
  return {
    input,
    cacheRead,
    cacheWrite,
    output,
    reasoning: num(row?.reasoning),
    total: input + cacheRead + cacheWrite + output,
  };
}

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value) return new Date(value).toISOString();
  return null;
}

function date(value: unknown): Date | null {
  const s = iso(value);
  return s ? new Date(s) : null;
}

/** Zero when nothing was used; null only when tokens were used and none of them has a price. */
function costOf(tokens: TokenCounts, cost: unknown): number | null {
  return tokens.total === 0 ? 0 : numOrNull(cost);
}

function ratio(part: number, whole: number): number {
  return whole > 0 ? Math.min(1, Math.max(0, part / whole)) : 0;
}

// ------------------------------------------------------------ slow facts

/** Facts that do not depend on the range and may be a little stale. */
interface SlowFacts {
  at: number;
  /** person id -> local days ("YYYY-MM-DD") with activity. */
  days: Map<string, Set<string>>;
  lastSeen: Map<string, string>;
  today: string;
  keysSig: string;
  heatmap: HeatCell[];
}

const SLOW_TTL_MS = 300_000;
const SLOW_MAX_ENTRIES = 32;
const slowCache = new WeakMap<Db, Map<string, Promise<SlowFacts>>>();

/** Lightweight `events` + `api_keys` join for live queries (recent feed). */
const EVENTS_WITH_PERSON = `events e left join api_keys k on k.key_hash = e.key_hash`;
const PERSON_ID = `coalesce(k.person_id, 'shared')`;

async function loadSlowFacts(
  sql: Db,
  tz: string,
  providers: readonly string[] | null,
  keysSig: string,
): Promise<SlowFacts> {
  const dayWhere = providers ? `where lower(r.provider) = any($2::text[])` : "";
  const dayParams: unknown[] = providers ? [tz, providers] : [tz];
  const heatAnd = providers ? `and lower(provider) = any($2::text[])` : "";
  const [dayRows, heatRows, todayRows] = await Promise.all([
    query(
      sql,
      `select ${PERSON_ID} as person_id,
              to_char((r.bucket_utc at time zone $1)::date, 'YYYY-MM-DD') as day,
              max(r.last_ts) as last_seen
       from events_bucket_rollup r
       left join api_keys k on k.key_hash = r.key_hash
       ${dayWhere}
       group by 1, 2`,
      dayParams,
    ),
    query(
      sql,
      `with ok as (
         select extract(isodow from bucket_utc at time zone $1)::int - 1 as weekday,
                extract(hour from bucket_utc at time zone $1)::int as hour,
                sum(total_tokens)::float8 as tokens,
                sum(ok_events)::int as ok_reqs
         from events_bucket_rollup
         where bucket_utc >= (date_trunc('day', now() at time zone $1) - interval '27 days') at time zone $1
         ${heatAnd}
         group by 1, 2
       ),
       fail as (
         select extract(isodow from bucket_utc at time zone $1)::int - 1 as weekday,
                extract(hour from bucket_utc at time zone $1)::int as hour,
                (count(distinct trace_id) - count(distinct trace_id) filter (where has_ok))::int as failed_reqs
         from events_failed_trace_buckets
         where bucket_utc >= (date_trunc('day', now() at time zone $1) - interval '27 days') at time zone $1
         ${heatAnd}
         group by 1, 2
       )
       select ok.weekday, ok.hour, ok.tokens, (ok.ok_reqs + coalesce(fail.failed_reqs, 0))::int as requests
       from ok
       left join fail on fail.weekday = ok.weekday and fail.hour = ok.hour
       order by 1, 2`,
      dayParams,
    ),
    query(sql, `select to_char((now() at time zone $1)::date, 'YYYY-MM-DD') as today`, [tz]),
  ]);

  const days = new Map<string, Set<string>>();
  const lastSeen = new Map<string, string>();
  for (const r of dayRows) {
    const id = String(r.person_id);
    let set = days.get(id);
    if (!set) days.set(id, (set = new Set()));
    set.add(String(r.day));
    const seen = iso(r.last_seen);
    if (seen && seen > (lastSeen.get(id) ?? "")) lastSeen.set(id, seen);
  }
  return {
    at: Date.now(),
    days,
    lastSeen,
    today: String(todayRows[0]?.today),
    keysSig,
    heatmap: heatRows.map((r) => ({
      weekday: num(r.weekday),
      hour: num(r.hour),
      tokens: num(r.tokens),
      requests: num(r.requests),
    })),
  };
}

async function slowFacts(
  sql: Db,
  tz: string,
  providers: readonly string[] | null,
  keysSig: string,
): Promise<SlowFacts> {
  let byKey = slowCache.get(sql);
  if (!byKey) slowCache.set(sql, (byKey = new Map()));
  const key = `${tz}\0${providers ? providers.join(",") : ""}`;
  const cached = byKey.get(key);
  if (cached) {
    const facts = await cached.catch(() => null);
    if (facts && Date.now() - facts.at < SLOW_TTL_MS && facts.keysSig === keysSig) {
      return facts;
    }
  }
  if (byKey.size >= SLOW_MAX_ENTRIES) {
    const oldest = byKey.keys().next().value;
    if (oldest !== undefined) byKey.delete(oldest);
  }
  const fresh = loadSlowFacts(sql, tz, providers, keysSig);
  byKey.set(key, fresh);
  return await fresh;
}

/** Drops cached facts, for tests and for callers that just changed the data. */
export function resetBoardCaches(sql: Db): void {
  slowCache.delete(sql);
}

function previousDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Consecutive active days up to today. A streak that reaches yesterday is
 * still alive, so it does not drop to zero at midnight before the first
 * request of the day.
 */
export function streakDays(days: Set<string> | undefined, today: string): number {
  if (!days) return 0;
  let day = days.has(today) ? today : previousDay(today);
  let streak = 0;
  while (days.has(day)) {
    streak++;
    day = previousDay(day);
  }
  return streak;
}

// ------------------------------------------------------------ rollup JSON payload shapes

interface RangeRollupPayload {
  people: Row[];
  totals: Row | null;
  personModels: Row[];
  personHours: Row[];
  timeline: Row[];
  models: Row[];
  speeds: ModelSpeedUsage[];
  providers: Row[];
  busiestHour: Row | null;
  biggestDay: Row | null;
}

interface RangeFailedPayload {
  total: number;
  byPerson: { person_id: string; n: number }[];
  byModel: { model: string; n: number }[];
  byProvider: { provider: string; n: number }[];
  byThread: { thread_id: string; n: number }[];
  byHour: { person_id: string; bucket: string; n: number }[];
  byDay: { person_id: string; bucket: string; n: number }[];
}

interface RangeThreadsPayload {
  totalThreads: number;
  personThreads: { person_id: string; n: number }[];
  providerThreads: { provider: string; n: number }[];
  providerThreadStats: Row[];
  topThreads: Row[];
  totalSubagents: number;
  personSubagents: { person_id: string; n: number }[];
}

// ------------------------------------------------------------ the board

export async function buildBoard(
  sql: Db,
  tz: string,
  range: RangeKey,
  collectorLagSeconds: number | null,
  rawProviders: readonly string[] | null = null,
  subscriptionTarget: TargetRange | SubscriptionTargets | null = null,
): Promise<Board> {
  const providers = normalizeProviders(rawProviders);
  const days = range === "all" ? 0 : DAYS_BACK[range];

  await ensureRollupsFresh(sql);

  const [boundsRows, providerRows] = await Promise.all([
    query(
      sql,
      `select now() as now,
              (b.today - make_interval(days => $2::int)) at time zone $1 as since,
              (b.today - make_interval(days => 2 * $2::int + 1)) at time zone $1 as prev_since,
              (select coalesce(string_agg(key_hash || ':' || person_id, ',' order by key_hash), '') from api_keys) as keys_sig,
              (select max(ts) from events) as last_event_at,
              (exists (select 1 from subscriptions where monthly_cost_usd is not null)
               or exists (select 1 from events_bucket_rollup where has_sub_cost)) as has_sub
       from (select date_trunc('day', now() at time zone $1) as today) b`,
      [tz, days],
    ),
    query(sql, `select distinct lower(provider) as provider from models where provider is not null`),
  ]);
  const bounds = boundsRows[0];
  const availableProviders = sortAvailableProviders(providerRows.map((r) => String(r.provider)));
  const now = date(bounds?.now) ?? new Date();
  const rangeStart = range === "all" ? null : date(bounds?.since);
  const prevStart = range === "all" ? null : date(bounds?.prev_since);
  const keysSig = String(bounds?.keys_sig ?? "");
  const costMode: CostMode = bounds?.has_sub === true ? "subscription" : "list";
  const costCol = costMode === "subscription" ? "sub_cost_usd" : "api_cost_usd";
  // "all" is spelled as "since the epoch" so every query has the same shape.
  const since = rangeStart ?? new Date(0);
  const unit: Timeline["unit"] = range === "today" ? "hour" : "day";

  const andP = (idx: number, col = "provider") => (providers ? `and lower(${col}) = any($${idx}::text[])` : "");
  const whereP = (idx: number, col = "provider") => (providers ? `where lower(${col}) = any($${idx}::text[])` : "");
  const withP = (base: unknown[]) => (providers ? [...base, providers] : base);

  const bucketSql =
    range === "today"
      ? `select g at time zone $1 as bucket
         from generate_series(date_trunc('day', now() at time zone $1),
                              date_trunc('hour', now() at time zone $1), interval '1 hour') g`
      : range === "all"
        ? `select g at time zone $1 as bucket
           from generate_series(
             coalesce((select date_trunc('day', min(first_ts) at time zone $1) from events_bucket_rollup ${whereP(2)}),
                      date_trunc('day', now() at time zone $1)),
             date_trunc('day', now() at time zone $1), interval '1 day') g`
        : `select g at time zone $1 as bucket
           from generate_series(date_trunc('day', now() at time zone $1) - make_interval(days => ${days}),
                                date_trunc('day', now() at time zone $1), interval '1 day') g`;
  const bucketParams = range === "all" ? withP([tz]) : [tz];

  // Reminders, pool status and holder billing use the same paid dates and prices.
  const subscriptionInputs = loadSubscriptionInputs(sql);
  const paidHistory = listSubscriptions(sql, now.getTime(), {
    inputs: subscriptionInputs,
    includeEventStats: false,
    includeHistoryOnly: true,
  });

  const [
    registered,
    rangeRollupRows,
    rangeFailedRows,
    rangeThreadsRows,
    extremesRows,
    listPriciestRows,
    bucketRows,
    recentRows,
    nowRows,
    prevRows,
    slow,
    monthlyRows,
    poolSampleRows,
    poolSubRows,
    subscriptionOps,
    { subscriptions, holdersOverview },
    usageMultipliers,
  ] = await Promise.all([
    query(sql, `select id, name from people order by id`),
    // 1. Single scan of compact 15-min bucket rollup for all range aggregates.
    query(
      sql,
      `with base as materialized (
         select
           coalesce(k.person_id, 'shared') as person_id,
           r.bucket_utc,
           r.provider,
           lower(r.provider) as provider_lower,
           r.requested_model,
           r.forwarded_speed, r.ok_tokens,
           r.is_subagent,
           r.has_sub_cost,
           r.has_quota,
           (mp.price_source is not null) as has_list,
           r.total_events,
           r.ok_events,
           r.rate_limits,
           r.input_tokens,
           r.cache_read_tokens,
           r.cache_write_tokens,
           r.output_tokens,
           r.reasoning_tokens,
           r.unclassified_tokens,
           r.total_tokens,
           r.sub_cost_usd,
           ${ROLLUP_API_COST_SQL} as api_cost_usd,
           r.usage_multiplier,
           r.quota_weeks,
           r.ttft_sum_ms,
           r.ttft_count,
           r.max_prompt_tokens,
           r.last_ts,
           (r.bucket_utc at time zone $2) as local_ts
         from events_bucket_rollup r
         left join api_keys k on k.key_hash = r.key_hash
         left join model_pricing mp on mp.model = r.model
         where r.bucket_utc >= $1 ${andP(3, "r.provider")}
       )
       select json_build_object(
         'people', coalesce((
           select json_agg(t) from (
             select
               person_id,
               coalesce(sum(ok_events), 0)::int as ok_reqs,
               coalesce(sum(input_tokens + unclassified_tokens), 0)::float8 as input,
               coalesce(sum(cache_read_tokens), 0)::float8 as cache_read,
               coalesce(sum(cache_write_tokens), 0)::float8 as cache_write,
               coalesce(sum(output_tokens), 0)::float8 as output,
               coalesce(sum(reasoning_tokens), 0)::float8 as reasoning,
               sum(${costCol})::float8 as cost,
               sum(api_cost_usd)::float8 as list_cost,
               coalesce(sum(total_tokens) filter (where is_subagent), 0)::float8 as subagent_tokens,
               count(distinct local_ts::date)::int as active_days,
               max(last_ts) as last_seen,
               coalesce(sum(total_tokens) filter (where extract(hour from local_ts) < 5), 0)::float8 as night_tokens,
               coalesce(sum(total_tokens) filter (where extract(hour from local_ts) between 5 and 8), 0)::float8 as dawn_tokens,
               coalesce(sum(total_tokens) filter (where extract(isodow from local_ts) >= 6), 0)::float8 as weekend_tokens,
               coalesce(sum(rate_limits), 0)::int as rate_limits,
               count(distinct requested_model)::int as models_used,
               case when sum(ttft_count) > 0 then (sum(ttft_sum_ms) / sum(ttft_count))::float8 else null end as avg_ttft_ms,
               coalesce(max(max_prompt_tokens), 0)::float8 as biggest_prompt
             from base
             group by person_id
           ) t
         ), '[]'::json),
         'totals', (
           select row_to_json(t) from (
             select
               coalesce(sum(ok_events), 0)::int as ok_reqs,
               coalesce(sum(input_tokens + unclassified_tokens), 0)::float8 as input,
               coalesce(sum(cache_read_tokens), 0)::float8 as cache_read,
               coalesce(sum(cache_write_tokens), 0)::float8 as cache_write,
               coalesce(sum(output_tokens), 0)::float8 as output,
               coalesce(sum(reasoning_tokens), 0)::float8 as reasoning,
               sum(${costCol})::float8 as cost,
               sum(api_cost_usd)::float8 as list_cost
             from base
           ) t
         ),
         'personModels', coalesce((
           select json_agg(t) from (
             select person_id, requested_model as model, sum(total_tokens)::float8 as tokens
             from base group by 1, 2
           ) t
         ), '[]'::json),
         'personHours', coalesce((
           select json_agg(t) from (
             select person_id, extract(hour from local_ts)::int as hour, sum(total_tokens)::float8 as tokens
             from base group by 1, 2
           ) t
         ), '[]'::json),
         'timeline', coalesce((
           select json_agg(t) from (
             select person_id, date_trunc('${unit}', local_ts) at time zone $2 as bucket,
                    sum(total_tokens)::float8 as tokens,
                    coalesce(sum(${costCol}), 0)::float8 as cost
             from base group by 1, 2
           ) t
         ), '[]'::json),
         'speeds', ${CODEX_SPEEDS_SQL},
         'models', coalesce((
           select json_agg(t) from (
             with dom as (
               select distinct on (requested_model)
                 requested_model, provider
               from (
                 select requested_model, provider, sum(total_events) as n
                 from base group by 1, 2
               ) s
               order by requested_model, n desc, provider asc
             )
             select
               b.requested_model as model,
               d.provider,
               coalesce(sum(b.ok_events), 0)::int as ok_reqs,
               coalesce(sum(b.input_tokens + b.unclassified_tokens), 0)::float8 as input,
               coalesce(sum(b.cache_read_tokens), 0)::float8 as cache_read,
               coalesce(sum(b.cache_write_tokens), 0)::float8 as cache_write,
               coalesce(sum(b.output_tokens), 0)::float8 as output,
               coalesce(sum(b.reasoning_tokens), 0)::float8 as reasoning,
               coalesce(sum(b.input_tokens + 0.1 * b.cache_read_tokens + 1.25 * b.cache_write_tokens + 5.0 * b.output_tokens + b.unclassified_tokens), 0)::float8 as eff_tokens,
               sum(b.${costCol})::float8 as cost,
               sum(b.api_cost_usd)::float8 as list_cost,
               sum(b.api_cost_usd) filter (where b.has_sub_cost and b.api_cost_usd is not null)::float8 as paired_api_cost,
               sum(b.api_cost_usd / b.usage_multiplier) filter (where b.has_sub_cost and b.api_cost_usd is not null)::float8 as paired_base_api_cost,
               sum(b.sub_cost_usd) filter (where b.has_sub_cost and b.api_cost_usd is not null)::float8 as paired_sub_cost,
               coalesce(bool_or(b.usage_multiplier <> 1) filter (where b.has_sub_cost and b.api_cost_usd > 0), false) as has_promo,
               ${costMode === "subscription" ? "bool_or(b.has_sub_cost)" : "bool_or(b.has_list)"} as priced,
               bool_or(b.has_list) as list_priced
             from base b
             join dom d on d.requested_model = b.requested_model
             group by b.requested_model, d.provider
           ) t
         ), '[]'::json),
         'providers', coalesce((
           select json_agg(t) from (
             select
               provider_lower as provider,
               coalesce(sum(ok_events), 0)::int as ok_reqs,
               coalesce(sum(input_tokens + unclassified_tokens), 0)::float8 as input,
               coalesce(sum(cache_read_tokens), 0)::float8 as cache_read,
               coalesce(sum(cache_write_tokens), 0)::float8 as cache_write,
               coalesce(sum(output_tokens), 0)::float8 as output,
               coalesce(sum(reasoning_tokens), 0)::float8 as reasoning,
               coalesce(sum(input_tokens + 0.1 * cache_read_tokens + 1.25 * cache_write_tokens + 5.0 * output_tokens + unclassified_tokens), 0)::float8 as eff_tokens,
               coalesce(sum(quota_weeks), 0)::float8 as quota_weeks,
               sum(sub_cost_usd)::float8 as sub_cost,
               sum(api_cost_usd)::float8 as list_cost,
               bool_or(has_sub_cost) as has_sub,
               bool_or(has_list) as has_list,
               sum(api_cost_usd) filter (where has_sub_cost and api_cost_usd is not null)::float8 as paired_api_cost,
               sum(api_cost_usd / usage_multiplier) filter (where has_sub_cost and api_cost_usd is not null)::float8 as paired_base_api_cost,
               sum(sub_cost_usd) filter (where has_sub_cost and api_cost_usd is not null)::float8 as paired_sub_cost,
               coalesce(bool_or(usage_multiplier <> 1) filter (where has_sub_cost and api_cost_usd > 0), false) as has_promo,
               sum(quota_weeks) filter (where has_quota and api_cost_usd is not null)::float8 as paired_quota_weeks,
               sum(api_cost_usd) filter (where has_quota and api_cost_usd is not null)::float8 as paired_quota_api_cost,
               sum(api_cost_usd / usage_multiplier) filter (where has_quota and api_cost_usd is not null)::float8 as paired_quota_base_api_cost,
               coalesce(bool_or(usage_multiplier <> 1) filter (where has_quota and api_cost_usd > 0), false) as has_quota_promo
             from base
             group by provider_lower
           ) t
         ), '[]'::json),
         'busiestHour', (
           select row_to_json(t) from (
             select person_id, date_trunc('hour', local_ts) at time zone $2 as bucket,
                    sum(total_tokens)::float8 as tokens, coalesce(sum(ok_events), 0)::int as ok_reqs
             from base group by 1, 2 order by tokens desc, bucket asc limit 1
           ) t
         ),
         'biggestDay', (
           select row_to_json(t) from (
             select person_id, date_trunc('day', local_ts) at time zone $2 as bucket,
                    sum(total_tokens)::float8 as tokens, coalesce(sum(ok_events), 0)::int as ok_reqs
             from base group by 1, 2 order by tokens desc, bucket asc limit 1
           ) t
         )
       ) as data`,
      withP([since, tz]),
    ),
    // 2. Single scan of compact failed-trace buckets for exact failed request counts.
    query(
      sql,
      `with fb as materialized (
         select
           f.trace_id,
           coalesce(k.person_id, 'shared') as person_id,
           lower(f.provider) as provider,
           f.requested_model as model,
           f.thread_id,
           f.has_ok,
           (f.bucket_utc at time zone $2) as local_ts
         from events_failed_trace_buckets f
         left join api_keys k on k.key_hash = f.key_hash
         where f.bucket_utc >= $1 ${andP(3, "f.provider")}
       )
       select json_build_object(
         'total', coalesce((select (count(distinct trace_id) - count(distinct trace_id) filter (where has_ok))::int from fb), 0),
         'byPerson', coalesce((
           select json_agg(t) from (
             select person_id, (count(distinct trace_id) - count(distinct trace_id) filter (where has_ok))::int as n
             from fb group by 1 having count(distinct trace_id) > count(distinct trace_id) filter (where has_ok)
           ) t
         ), '[]'::json),
         'byModel', coalesce((
           select json_agg(t) from (
             select model, (count(distinct trace_id) - count(distinct trace_id) filter (where has_ok))::int as n
             from fb group by 1 having count(distinct trace_id) > count(distinct trace_id) filter (where has_ok)
           ) t
         ), '[]'::json),
         'byProvider', coalesce((
           select json_agg(t) from (
             select provider, (count(distinct trace_id) - count(distinct trace_id) filter (where has_ok))::int as n
             from fb group by 1 having count(distinct trace_id) > count(distinct trace_id) filter (where has_ok)
           ) t
         ), '[]'::json),
         'byThread', coalesce((
           select json_agg(t) from (
             select thread_id, (count(distinct trace_id) - count(distinct trace_id) filter (where has_ok))::int as n
             from fb where thread_id <> '' group by 1 having count(distinct trace_id) > count(distinct trace_id) filter (where has_ok)
           ) t
         ), '[]'::json),
         'byHour', coalesce((
           select json_agg(t) from (
             select person_id, date_trunc('hour', local_ts) at time zone $2 as bucket,
                    (count(distinct trace_id) - count(distinct trace_id) filter (where has_ok))::int as n
             from fb group by 1, 2 having count(distinct trace_id) > count(distinct trace_id) filter (where has_ok)
           ) t
         ), '[]'::json),
         'byDay', coalesce((
           select json_agg(t) from (
             select person_id, date_trunc('day', local_ts) at time zone $2 as bucket,
                    (count(distinct trace_id) - count(distinct trace_id) filter (where has_ok))::int as n
             from fb group by 1, 2 having count(distinct trace_id) > count(distinct trace_id) filter (where has_ok)
           ) t
         ), '[]'::json)
       ) as data`,
      withP([since, tz]),
    ),
    // 3. Single scan of thread + subagent rollups for all thread/subagent metrics and records.
    query(
      sql,
      `with tb as materialized (
         select
           t.thread_id,
           coalesce(k.person_id, 'shared') as person_id,
           lower(t.provider) as provider,
           t.requested_model,
           t.is_subagent,
           t.total_events,
           t.ok_events,
           t.total_tokens,
           t.sub_cost_usd,
           t.first_ts,
           t.last_ts
         from events_thread_buckets t
         left join api_keys k on k.key_hash = t.key_hash
         where t.bucket_utc >= $1 ${andP(2, "t.provider")}
       ),
       sb as materialized (
         select
           s.session_id,
           coalesce(k.person_id, 'shared') as person_id,
           s.thread_id
         from events_subagent_buckets s
         left join api_keys k on k.key_hash = s.key_hash
         where s.bucket_utc >= $1 ${andP(2, "s.provider")}
       ),
       thread_base as materialized (
         select
           thread_id,
           sum(total_tokens)::float8 as tokens,
           coalesce(sum(ok_events), 0)::int as ok_reqs,
           sum(sub_cost_usd)::float8 as sub_cost,
           min(first_ts) as started_at,
           extract(epoch from max(last_ts) - min(first_ts))::float8 * 1000 as duration_ms
         from tb
         group by thread_id
       ),
       thread_person_counts as materialized (
         select thread_id, person_id, sum(total_events) as n from tb group by 1, 2
       ),
       thread_provider_counts as materialized (
         select thread_id, provider, sum(total_events) as n from tb group by 1, 2
       ),
       thread_person as materialized (
         select distinct on (thread_id) thread_id, person_id
         from thread_person_counts
         order by thread_id, n desc, person_id asc
       ),
       thread_provider as materialized (
         select distinct on (thread_id) thread_id, provider
         from thread_provider_counts
         order by thread_id, n desc, provider asc
       ),
       thread_subagents as materialized (
         select thread_id, count(distinct session_id)::int as subagents
         from sb where thread_id <> '' group by thread_id
       ),
       ranked_threads as materialized (
         select
           b.thread_id,
           tp.person_id,
           b.tokens,
           b.ok_reqs,
           coalesce(tsub.subagents, 0)::int as subagents,
           b.started_at,
           b.duration_ms,
           row_number() over (partition by tp.person_id order by b.tokens desc, b.thread_id) as rn_tokens,
           row_number() over (partition by tp.person_id order by b.duration_ms desc, b.thread_id) as rn_duration,
           row_number() over (partition by tp.person_id order by coalesce(tsub.subagents, 0) desc, b.thread_id) as rn_subagents
         from thread_base b
         join thread_person tp on tp.thread_id = b.thread_id
         left join thread_subagents tsub on tsub.thread_id = b.thread_id
       ),
       winners as materialized (
         select * from ranked_threads where rn_tokens = 1 or rn_duration = 1 or rn_subagents = 1
       ),
       winner_model_main as (
         select distinct on (tb.thread_id) tb.thread_id, tb.requested_model as model
         from tb
         join (select distinct thread_id from winners) w on w.thread_id = tb.thread_id
         where not tb.is_subagent
         group by tb.thread_id, tb.requested_model
         order by tb.thread_id, sum(tb.total_events) desc, tb.requested_model asc
       ),
       winner_model_any as (
         select distinct on (tb.thread_id) tb.thread_id, tb.requested_model as model
         from tb
         join (select distinct thread_id from winners) w on w.thread_id = tb.thread_id
         group by tb.thread_id, tb.requested_model
         order by tb.thread_id, sum(tb.total_events) desc, tb.requested_model asc
       )
       select json_build_object(
         'totalThreads', (select count(*)::int from thread_base),
         'personThreads', coalesce((
           select json_agg(t) from (select person_id, count(*)::int as n from thread_person_counts group by 1) t
         ), '[]'::json),
         'providerThreads', coalesce((
           select json_agg(t) from (select provider, count(*)::int as n from thread_provider_counts group by 1) t
         ), '[]'::json),
         'providerThreadStats', coalesce((
           select json_agg(t) from (
             select
               tpr.provider,
               count(*) filter (where b.ok_reqs >= 5)::int as substantial_threads,
               percentile_cont(0.5) within group (order by b.sub_cost) filter (where b.ok_reqs >= 5 and b.sub_cost is not null)::float8 as median_sub_cost,
               avg(b.sub_cost) filter (where b.ok_reqs >= 5 and b.sub_cost is not null)::float8 as avg_sub_cost
             from thread_base b
             join thread_provider tpr on tpr.thread_id = b.thread_id
             group by tpr.provider
           ) t
         ), '[]'::json),
         'topThreads', coalesce((
           select json_agg(t) from (
             select w.*, coalesce(wm.model, wa.model) as model
             from winners w
             left join winner_model_main wm on wm.thread_id = w.thread_id
             join winner_model_any wa on wa.thread_id = w.thread_id
           ) t
         ), '[]'::json),
         'totalSubagents', (select count(distinct session_id)::int from sb),
         'personSubagents', coalesce((
           select json_agg(t) from (select person_id, count(distinct session_id)::int as n from sb group by 1) t
         ), '[]'::json)
       ) as data`,
      withP([since]),
    ),
    // 4. Single scan of compact per-bucket extremes for top-1 request records.
    query(
      sql,
      `with ex as (
         select e.kind, e.ts, coalesce(k.person_id, 'shared') as person_id,
                e.requested_model as model, e.total_tokens::float8 as tokens,
                e.cache_read_tokens::float8 as cache_read, e.prompt_tokens::float8 as prompt,
                e.sub_cost_usd as cost_usd, e.latency_ms::float8 as latency_ms
         from events_bucket_extremes e
         left join api_keys k on k.key_hash = e.key_hash
         where e.bucket_utc >= $1 ${andP(2, "e.provider")}
       )
       select json_build_object(
         'biggest', (select row_to_json(t) from (select ts, person_id, model, tokens, cache_read, prompt from ex where kind = 'tokens' order by tokens desc, ts asc limit 1) t),
         'priciest', (select row_to_json(t) from (select ts, person_id, model, tokens, cost_usd from ex where kind = 'sub_cost' order by cost_usd desc, ts asc limit 1) t),
         'slowest', (select row_to_json(t) from (select ts, person_id, model, tokens, latency_ms from ex where kind = 'latency' order by latency_ms desc, ts asc limit 1) t)
       ) as data`,
      withP([since]),
    ),
    // In list-price mode (no subscriptions), priciest request depends on dynamic model_pricing.
    costMode === "subscription"
      ? Promise.resolve([] as Row[])
      : query(
          sql,
          `select ts, person_id, requested_model as model, total_tokens::float8 as tokens, api_cost_usd as cost_usd
           from events_v where ts >= $1 and api_cost_usd > 0 ${andP(2)}
           order by api_cost_usd desc, ts limit 1`,
          withP([since]),
        ),
    query(sql, bucketSql, bucketParams),
    costMode === "subscription"
      ? query(
          sql,
          `select e.ts, ${PERSON_ID} as person_id, e.requested_model as model, e.total_tokens::float8 as tokens, e.sub_cost_usd as cost_usd, e.is_subagent, e.failed, ${RECENT_TIER_SQL}
           from ${EVENTS_WITH_PERSON} ${whereP(1, "e.provider")} order by e.ts desc limit 30`,
          withP([]),
        )
      : query(
          sql,
          `select ts, person_id, requested_model as model, total_tokens::float8 as tokens, api_cost_usd as cost_usd, is_subagent, failed, ${RECENT_TIER_SQL}
           from events_v e ${whereP(1)} order by ts desc limit 30`,
          withP([]),
        ),
    query(
      sql,
      `select coalesce(sum(total_tokens), 0)::float8 / 10 as tpm from events where ts >= now() - interval '10 minutes' ${andP(1)}`,
      withP([]),
    ),
    prevStart
      ? query(
          sql,
          `select coalesce(k.person_id, 'shared') as person_id, sum(r.total_tokens)::float8 as tokens
           from events_bucket_rollup r
           left join api_keys k on k.key_hash = r.key_hash
           where r.bucket_utc >= $1 and r.bucket_utc < $2 ${andP(3, "r.provider")}
           group by 1`,
          withP([prevStart, since]),
        )
      : Promise.resolve([] as Row[]),
    slowFacts(sql, tz, providers, keysSig),
    query(
      sql,
      `with m as (
         select to_char(date_trunc('month', r.bucket_utc at time zone $1), 'YYYY-MM') as month,
                coalesce(k.person_id, 'shared') as person_id,
                coalesce(sum(r.ok_events), 0)::int as ok_reqs,
                coalesce(sum(r.total_tokens), 0)::float8 as tokens,
                sum(r.sub_cost_usd)::float8 as sub_cost,
                sum(${ROLLUP_API_COST_SQL})::float8 as list_cost
         from events_bucket_rollup r
         left join api_keys k on k.key_hash = r.key_hash
         left join model_pricing mp on mp.model = r.model
         ${whereP(2, "r.provider")}
         group by 1, 2
       ),
       f as (
         select to_char(date_trunc('month', fb.bucket_utc at time zone $1), 'YYYY-MM') as month,
                coalesce(k.person_id, 'shared') as person_id,
                (count(distinct fb.trace_id) - count(distinct fb.trace_id) filter (where fb.has_ok))::int as failed_reqs
         from events_failed_trace_buckets fb
         left join api_keys k on k.key_hash = fb.key_hash
         ${whereP(2, "fb.provider")}
         group by 1, 2
       )
       select m.month, m.person_id,
              (m.ok_reqs + coalesce(f.failed_reqs, 0))::int as requests,
              m.tokens, m.sub_cost, m.list_cost
       from m
       left join f on f.month = m.month and f.person_id = m.person_id`,
      withP([tz]),
    ),
    query(
      sql,
      `select lower(provider) as provider, source, window_id, ts, used_pct, reset_at, plan
       from quota_samples
       where ((window_id = 'seven_day' and ts >= now() - interval '14 days')
          or (lower(provider) = 'antigravity' and window_id = 'five_hour' and ts >= now() - interval '5 hours'))
         ${andP(1)}
       order by provider, source, ts`,
      withP([]),
    ),
    query(
      sql,
      `select lower(provider) as provider, source, plan, updated_at
       from subscriptions ${whereP(1)}`,
      withP([]),
    ),
    buildBoardSubscriptionOps(sql, {
      nowMs: now.getTime(),
      providers,
      target: subscriptionTarget,
      inputs: subscriptionInputs,
      paidHistory,
    }),
    paidHistory.then(async (subscriptions) => ({
      subscriptions,
      holdersOverview: await buildHolderOverview(sql, { nowMs: now.getTime(), tz, providers, subscriptions }),
    })),
    loadUsageMultipliers(sql),
  ]);

  const rollup = asJson<RangeRollupPayload>(rangeRollupRows[0]?.data);
  const failed = asJson<RangeFailedPayload>(rangeFailedRows[0]?.data);
  const threadsData = asJson<RangeThreadsPayload>(rangeThreadsRows[0]?.data);
  const extremes = asJson<{ biggest: Row | null; priciest: Row | null; slowest: Row | null }>(extremesRows[0]?.data);

  const failedByPerson = new Map<string, number>(failed.byPerson.map((r) => [String(r.person_id), num(r.n)]));
  const failedByModel = new Map<string, number>(failed.byModel.map((r) => [String(r.model), num(r.n)]));
  const failedByProvider = new Map<string, number>(failed.byProvider.map((r) => [String(r.provider), num(r.n)]));
  const failedByThread = new Map<string, number>(failed.byThread.map((r) => [String(r.thread_id), num(r.n)]));
  const failedByHour = new Map<string, number>(
    failed.byHour.map((r) => [`${r.person_id}\0${iso(r.bucket) ?? ""}`, num(r.n)]),
  );
  const failedByDay = new Map<string, number>(
    failed.byDay.map((r) => [`${r.person_id}\0${iso(r.bucket) ?? ""}`, num(r.n)]),
  );

  const threadsByPerson = new Map<string, number>(
    threadsData.personThreads.map((r) => [String(r.person_id), num(r.n)]),
  );
  const threadsByProvider = new Map<string, number>(
    threadsData.providerThreads.map((r) => [String(r.provider), num(r.n)]),
  );
  const subagentsByPerson = new Map<string, number>(
    threadsData.personSubagents.map((r) => [String(r.person_id), num(r.n)]),
  );

  const personRows = rollup.people ?? [];
  const personModelRows = rollup.personModels ?? [];
  const personHourRows = rollup.personHours ?? [];
  const timelineRows = rollup.timeline ?? [];
  const speeds = speedsByModel(rollup.speeds);
  const modelRows = rollup.models ?? [];
  const providerEconRows = rollup.providers ?? [];
  const providerThreadRows = threadsData.providerThreadStats ?? [];
  const threadRows: Row[] = (threadsData.topThreads ?? []).map((t) => ({
    ...t,
    requests: num(t.ok_reqs) + (failedByThread.get(String(t.thread_id)) ?? 0),
  }));

  const busiestHourRow = rollup.busiestHour
    ? {
        ...rollup.busiestHour,
        requests:
          num(rollup.busiestHour.ok_reqs) +
          (failedByHour.get(`${rollup.busiestHour.person_id}\0${iso(rollup.busiestHour.bucket) ?? ""}`) ?? 0),
      }
    : undefined;
  const biggestDayRow = rollup.biggestDay
    ? {
        ...rollup.biggestDay,
        requests:
          num(rollup.biggestDay.ok_reqs) +
          (failedByDay.get(`${rollup.biggestDay.person_id}\0${iso(rollup.biggestDay.bucket) ?? ""}`) ?? 0),
      }
    : undefined;

  // ---- timeline
  const buckets = bucketRows.map((r) => iso(r.bucket)).filter((b): b is string => b !== null);
  const bucketIndex = new Map(buckets.map((b, i) => [b, i]));
  const seriesOf = new Map<string, number[]>();
  const costSeriesOf = new Map<string, number[]>();
  for (const r of timelineRows) {
    const i = bucketIndex.get(iso(r.bucket) ?? "");
    if (i === undefined) continue;
    const id = String(r.person_id);
    let series = seriesOf.get(id);
    if (!series) seriesOf.set(id, (series = new Array<number>(buckets.length).fill(0)));
    series[i] = (series[i] ?? 0) + num(r.tokens);
    let costSeries = costSeriesOf.get(id);
    if (!costSeries) costSeriesOf.set(id, (costSeries = new Array<number>(buckets.length).fill(0)));
    costSeries[i] = (costSeries[i] ?? 0) + num(r.cost);
  }

  // ---- per person lookups
  const topModel = new Map<string, { model: string; tokens: number }>();
  const topPerson = new Map<string, { id: string; tokens: number }>();
  for (const r of personModelRows) {
    const id = String(r.person_id);
    const model = String(r.model);
    const tokens = num(r.tokens);
    const bestModel = topModel.get(id);
    if (!bestModel || tokens > bestModel.tokens || (tokens === bestModel.tokens && model < bestModel.model)) {
      topModel.set(id, { model, tokens });
    }
    const bestPerson = topPerson.get(model);
    if (
      tokens > 0 &&
      (!bestPerson || tokens > bestPerson.tokens || (tokens === bestPerson.tokens && id < bestPerson.id))
    ) {
      topPerson.set(model, { id, tokens });
    }
  }
  const peakHour = new Map<string, { hour: number; tokens: number }>();
  for (const r of personHourRows) {
    const id = String(r.person_id);
    const hour = num(r.hour);
    const tokens = num(r.tokens);
    const best = peakHour.get(id);
    if (tokens > 0 && (!best || tokens > best.tokens || (tokens === best.tokens && hour < best.hour))) {
      peakHour.set(id, { hour, tokens });
    }
  }
  // ---- people: everyone registered, plus the shared row once it has ever had traffic
  const names = new Map<string, string>(registered.map((r) => [String(r.id), String(r.name)]));
  const statsById = new Map<string, Row>(personRows.map((r) => [String(r.person_id), r]));
  // Any id that is not a registered person is the shared row. The all-time
  // facts are a little stale, so also look at what this very board mentions.
  const mentionsShared = [personRows, prevRows, recentRows, monthlyRows].some((rows) =>
    rows.some((r) => !names.has(String(r.person_id))),
  );
  const sharedEver = mentionsShared || [...slow.lastSeen.keys()].some((id) => !names.has(id));
  const ids = new Set<string>([...names.keys(), ...(sharedEver ? [SHARED_ID] : [])]);

  // Ranks are among assigned people only: the shared row is not a contestant,
  // and must not push anyone down, now or in the window before.
  const previousRank = new Map<string, number>();
  prevRows
    .map((r) => ({ id: String(r.person_id), tokens: num(r.tokens) }))
    .filter((p) => p.tokens > 0 && names.has(p.id))
    .sort((a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id))
    .forEach((p, i) => {
      previousRank.set(p.id, i + 1);
    });

  const stats: PersonStats[] = [];
  const people: PersonRow[] = [];
  for (const id of ids) {
    const row = statsById.get(id);
    const unassigned = !names.has(id);
    const tokens = tokenCounts(row);
    const inputSide = tokens.input + tokens.cacheRead + tokens.cacheWrite;
    const rangeLastSeen = iso(row?.last_seen);
    const allTimeLastSeen = slow.lastSeen.get(id) ?? null;
    const failedReqs = failedByPerson.get(id) ?? 0;
    const requests = num(row?.ok_reqs) + failedReqs;
    const person: PersonRow = {
      id,
      name: names.get(id) ?? SHARED_NAME,
      unassigned,
      rank: 0,
      previousRank: range === "all" || unassigned ? null : (previousRank.get(id) ?? null),
      requests,
      failedRequests: failedReqs,
      tokens,
      costUsd: costOf(tokens, row?.cost),
      listCostUsd: costOf(tokens, row?.list_cost),
      threads: threadsByPerson.get(id) ?? 0,
      subagents: subagentsByPerson.get(id) ?? 0,
      subagentTokenShare: ratio(num(row?.subagent_tokens), tokens.total),
      cacheHitRate: ratio(tokens.cacheRead, inputSide),
      topModel: topModel.has(id) && tokens.total > 0 ? displayModelName(topModel.get(id)!.model) : null,
      activeDays: num(row?.active_days),
      streakDays: streakDays(slow.days.get(id), slow.today),
      peakHour: peakHour.get(id)?.hour ?? null,
      lastSeenAt:
        rangeLastSeen && allTimeLastSeen
          ? rangeLastSeen > allTimeLastSeen
            ? rangeLastSeen
            : allTimeLastSeen
          : (rangeLastSeen ?? allTimeLastSeen),
      spark: seriesOf.get(id) ?? new Array<number>(buckets.length).fill(0),
      costSpark:
        tokens.total === 0
          ? new Array<number>(buckets.length).fill(0)
          : (costSeriesOf.get(id) ?? new Array<number>(buckets.length).fill(0)),
    };
    people.push(person);
    stats.push({
      person,
      nightTokens: num(row?.night_tokens),
      dawnTokens: num(row?.dawn_tokens),
      weekendTokens: num(row?.weekend_tokens),
      rateLimits: num(row?.rate_limits),
      modelsUsed: num(row?.models_used),
      avgTtftMs: numOrNull(row?.avg_ttft_ms),
      biggestPrompt: num(row?.biggest_prompt),
    });
  }
  // Assigned people in rank order, then the unassigned row, which has no rank.
  people.sort(
    (a, b) =>
      Number(a.unassigned) - Number(b.unassigned) ||
      b.tokens.total - a.tokens.total ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id),
  );
  people.forEach((p, i) => {
    p.rank = p.unassigned ? 0 : i + 1;
  });

  const timeline: Timeline = { unit, buckets, series: Object.fromEntries(people.map((p) => [p.id, p.spark])) };

  // ---- models
  const models: ModelRow[] = modelRows
    .map((r) => {
      const model = String(r.model);
      const priced = r.priced === true;
      const listPriced = r.list_priced === true;
      const pairedApi = numOrNull(r.paired_api_cost);
      const pairedBaseApi = numOrNull(r.paired_base_api_cost);
      const pairedSub = numOrNull(r.paired_sub_cost);
      const hasPromo = r.has_promo === true;
      const subsidyMultiplier =
        pairedApi !== null && pairedSub !== null && pairedApi > 0 && pairedSub > 0 ? pairedApi / pairedSub : null;
      const baseSubsidyMultiplier =
        hasPromo && pairedBaseApi !== null && pairedSub !== null && pairedBaseApi > 0 && pairedSub > 0
          ? pairedBaseApi / pairedSub
          : null;
      return {
        model,
        displayName: displayModelName(model),
        codexSpeeds: speeds.get(model) ?? [],
        provider: String(r.provider ?? "unknown"),
        requests: num(r.ok_reqs) + (failedByModel.get(model) ?? 0),
        tokens: tokenCounts(r),
        effectiveTokens: num(r.eff_tokens),
        costUsd: priced ? numOrNull(r.cost) : null,
        listCostUsd: listPriced ? numOrNull(r.list_cost) : null,
        subsidyMultiplier,
        baseSubsidyMultiplier,
        priced,
        topPersonId: topPerson.get(model)?.id ?? null,
      };
    })
    .sort((a, b) => b.tokens.total - a.tokens.total || a.model.localeCompare(b.model));

  // ---- provider economics
  const threadStatsByProvider = new Map<string, Row>(
    providerThreadRows.map((r) => [String(r.provider).toLowerCase(), r]),
  );
  const providerEconomics: ProviderEconomics[] = providerEconRows
    .map((r) => {
      const provider = String(r.provider).toLowerCase();
      const tokens = tokenCounts(r);
      const effectiveTokens = num(r.eff_tokens);
      const subCostUsd = r.has_sub === true ? numOrNull(r.sub_cost) : null;
      const listCostUsd = r.has_list === true ? numOrNull(r.list_cost) : null;
      const pairedApi = numOrNull(r.paired_api_cost);
      const pairedBaseApi = numOrNull(r.paired_base_api_cost);
      const pairedSub = numOrNull(r.paired_sub_cost);
      const hasPromo = r.has_promo === true;
      const subsidyMultiplier =
        pairedApi !== null && pairedSub !== null && pairedApi > 0 && pairedSub > 0 ? pairedApi / pairedSub : null;
      const baseSubsidyMultiplier =
        hasPromo && pairedBaseApi !== null && pairedSub !== null && pairedBaseApi > 0 && pairedSub > 0
          ? pairedBaseApi / pairedSub
          : null;
      const pairedQuotaApi = numOrNull(r.paired_quota_api_cost);
      const pairedQuotaBaseApi = numOrNull(r.paired_quota_base_api_cost);
      const pairedQuotaWeeks = numOrNull(r.paired_quota_weeks);
      const hasQuotaPromo = r.has_quota_promo === true;
      const apiUsdPerQuotaWeek =
        pairedQuotaApi !== null && pairedQuotaWeeks !== null && pairedQuotaApi > 0 && pairedQuotaWeeks > 0
          ? pairedQuotaApi / pairedQuotaWeeks
          : null;
      const baseApiUsdPerQuotaWeek =
        hasQuotaPromo &&
        pairedQuotaBaseApi !== null &&
        pairedQuotaWeeks !== null &&
        pairedQuotaBaseApi > 0 &&
        pairedQuotaWeeks > 0
          ? pairedQuotaBaseApi / pairedQuotaWeeks
          : null;
      const subUsdPerMillionEffTokens =
        subCostUsd !== null && subCostUsd > 0 && effectiveTokens > 0 ? (subCostUsd / effectiveTokens) * 1e6 : null;
      const outputTokensPerSubDollar =
        subCostUsd !== null && subCostUsd > 0 && tokens.output > 0 ? tokens.output / subCostUsd : null;
      const tRow = threadStatsByProvider.get(provider);
      const inputSide = tokens.input + tokens.cacheRead + tokens.cacheWrite;
      return {
        provider,
        requests: num(r.ok_reqs) + (failedByProvider.get(provider) ?? 0),
        threads: threadsByProvider.get(provider) ?? 0,
        substantialThreads: num(tRow?.substantial_threads),
        tokens,
        effectiveTokens,
        subCostUsd,
        listCostUsd,
        quotaWeeks: num(r.quota_weeks),
        subsidyMultiplier,
        baseSubsidyMultiplier,
        apiUsdPerQuotaWeek,
        baseApiUsdPerQuotaWeek,
        subUsdPerMillionEffTokens,
        outputTokensPerSubDollar,
        medianThreadSubCostUsd: numOrNull(tRow?.median_sub_cost),
        avgThreadSubCostUsd: numOrNull(tRow?.avg_sub_cost),
        cacheHitRate: ratio(tokens.cacheRead, inputSide),
      };
    })
    .sort((a, b) => {
      if (a.subsidyMultiplier !== null && b.subsidyMultiplier !== null && a.subsidyMultiplier !== b.subsidyMultiplier) {
        return b.subsidyMultiplier - a.subsidyMultiplier;
      }
      if (a.subsidyMultiplier !== null) return -1;
      if (b.subsidyMultiplier !== null) return 1;
      return b.tokens.total - a.tokens.total || a.provider.localeCompare(b.provider);
    });

  // ---- totals
  const totalRow = rollup.totals ?? undefined;
  const totalTokens = tokenCounts(totalRow);
  const totalFailed = num(failed.total);
  const totals: BoardTotals = {
    requests: num(totalRow?.ok_reqs) + totalFailed,
    failedRequests: totalFailed,
    tokens: totalTokens,
    costUsd: costOf(totalTokens, totalRow?.cost),
    listCostUsd: costOf(totalTokens, totalRow?.list_cost),
    threads: num(threadsData.totalThreads),
    subagents: num(threadsData.totalSubagents),
    people: people.filter((p) => !p.unassigned && p.requests > 0).length,
    tokensPerMinuteNow: Math.round(num(nowRows[0]?.tpm)),
  };

  const recent: LiveEvent[] = recentRows.map((r) => ({
    at: iso(r.ts) ?? now.toISOString(),
    personId: String(r.person_id),
    model: String(r.model),
    modelName: displayModelName(String(r.model)),
    codex: recentCodex(r),
    totalTokens: num(r.tokens),
    costUsd: numOrNull(r.cost_usd),
    subagent: r.is_subagent === true,
    failed: r.failed === true,
  }));

  const recordInputs: RecordInputs = {
    tz,
    // A weekday alone names a moment only within the last week.
    withDate: range === "30d" || range === "all",
    threads: threadRows,
    biggestRequest: extremes.biggest ?? undefined,
    priciestRequest: costMode === "subscription" ? (extremes.priciest ?? undefined) : listPriciestRows[0],
    slowestRequest: extremes.slowest ?? undefined,
    busiestHour: busiestHourRow,
    biggestDay: biggestDayRow,
  };

  const poolSubs = new Map<
    string,
    {
      plan: string | null;
      updatedAtMs: number | null;
    }
  >();
  for (const r of poolSubRows) {
    const provider = String(r.provider).toLowerCase();
    const source = String(r.source);
    const updatedDate = date(r.updated_at);
    poolSubs.set(`${provider}\0${source}`, {
      plan: r.plan ? String(r.plan) : null,
      updatedAtMs: updatedDate ? updatedDate.getTime() : null,
    });
  }
  const endsAtByKey = new Map(
    subscriptions.map((s) => [`${s.provider}\0${s.source}`, s.endsAt === null ? null : Date.parse(s.endsAt)]),
  );
  const poolInputs = new Map<string, PoolAccountInput>();
  for (const r of poolSampleRows) {
    const provider = String(r.provider).toLowerCase();
    const source = String(r.source);
    const key = `${provider}\0${source}`;
    let acc = poolInputs.get(key);
    if (!acc) {
      const sub = poolSubs.get(key);
      acc = {
        provider,
        source,
        explicitPlan: sub?.plan ?? null,
        endsAtMs: endsAtByKey.get(key) ?? null,
        subUpdatedAtMs: sub?.updatedAtMs ?? null,
        samples: [],
      };
      poolInputs.set(key, acc);
    }
    const tsDate = date(r.ts);
    if (!tsDate) continue;
    const resetDate = date(r.reset_at);
    const sample = {
      tsMs: tsDate.getTime(),
      usedPct: num(r.used_pct),
      resetAtMs: resetDate ? resetDate.getTime() : null,
      plan: r.plan ? String(r.plan) : null,
    };
    // Rows are chronological per account. Keep only the latest short window.
    if (r.window_id === "five_hour") acc.fiveHour = sample;
    else acc.samples.push(sample);
  }
  const pools = buildPoolStatuses([...poolInputs.values()], now.getTime(), providers, usageMultipliers);

  // ---- monthly spend (all recorded months, newest first; refreshed with BoardCache)
  const byMonth = new Map<
    string,
    {
      month: string;
      personId: string;
      requests: number;
      tokens: number;
      subCost: number | null;
      listCost: number | null;
    }[]
  >();
  for (const r of monthlyRows) {
    const month = String(r.month);
    let list = byMonth.get(month);
    if (!list) byMonth.set(month, (list = []));
    list.push({
      month,
      personId: String(r.person_id),
      requests: num(r.requests),
      tokens: num(r.tokens),
      subCost: numOrNull(r.sub_cost),
      listCost: numOrNull(r.list_cost),
    });
  }
  const monthlySpend: MonthlySpendMonth[] = [...byMonth.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([month, rows]) => {
      let tokens = 0;
      let requests = 0;
      let costSum = 0;
      let hasCost = false;
      let listSum = 0;
      let hasList = false;
      const monthPeople: MonthlyPersonSpend[] = rows
        .map((r) => {
          const primary = costMode === "subscription" ? r.subCost : r.listCost;
          const costUsd = primary !== null ? primary : r.requests === 0 ? 0 : null;
          const listCostUsd = r.listCost !== null ? r.listCost : r.requests === 0 ? 0 : null;
          tokens += r.tokens;
          requests += r.requests;
          if (primary !== null) {
            costSum += primary;
            hasCost = true;
          }
          if (r.listCost !== null) {
            listSum += r.listCost;
            hasList = true;
          }
          return {
            personId: names.has(r.personId) ? r.personId : SHARED_ID,
            costUsd,
            listCostUsd,
            tokens: r.tokens,
            requests: r.requests,
          };
        })
        .sort(
          (a, b) =>
            (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.tokens - a.tokens || a.personId.localeCompare(b.personId),
        );
      return {
        month,
        costUsd: hasCost ? costSum : requests === 0 ? 0 : null,
        listCostUsd: hasList ? listSum : requests === 0 ? 0 : null,
        tokens,
        requests,
        people: monthPeople,
      };
    });

  return {
    generatedAt: now.toISOString(),
    range,
    rangeStart: rangeStart?.toISOString() ?? null,
    timezone: tz,
    costMode,
    providers,
    availableProviders,
    pools,
    burnSprints: subscriptionOps.burnSprints,
    reminders: subscriptionOps.reminders,
    holders: holdersOverview,
    lastEventAt: iso(bounds?.last_event_at),
    collectorLagSeconds,
    totals,
    people,
    models,
    providerEconomics,
    monthlySpend,
    timeline,
    heatmap: slow.heatmap,
    awards: buildAwards(stats, threadRows, costMode),
    records: buildRecords(recordInputs),
    recent,
  };
}

// ------------------------------------------------------------ caching

interface CacheEntry {
  at: number;
  board: Board | null;
  inflight: Promise<Board> | null;
}

const BOARD_CACHE_MAX_ENTRIES = 64;

/**
 * Serves boards from memory for `ttlMs`, with one query run per (range, providers)
 * key no matter how many tabs ask at once. A board older than that but not ancient
 * is still returned at once while a fresh one is built in the background.
 */
export class BoardCache {
  private readonly entries = new Map<string, CacheEntry>();

  constructor(
    private readonly build: (range: RangeKey, providers: string[] | null) => Promise<Board>,
    private readonly ttlMs: number,
  ) {}

  async get(range: RangeKey, rawProviders: readonly string[] | null = null): Promise<Board> {
    const providers = normalizeProviders(rawProviders);
    const key = `${range}\0${providers ? providers.join(",") : ""}`;
    let entry = this.entries.get(key);
    if (!entry) {
      if (this.entries.size >= BOARD_CACHE_MAX_ENTRIES) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) this.entries.delete(oldest);
      }
      entry = { at: 0, board: null, inflight: null };
      this.entries.set(key, entry);
    }
    const age = Date.now() - entry.at;
    const cached = entry.board;
    if (cached && age < this.ttlMs) return cached;

    if (!entry.inflight) {
      entry.inflight = this.build(range, providers)
        .then((board) => {
          entry.board = board;
          entry.at = Date.now();
          return board;
        })
        .finally(() => {
          entry.inflight = null;
        });
      // A failed background refresh must not become an unhandled rejection.
      entry.inflight.catch(() => {});
    }
    const staleWindowMs = this.ttlMs > 0 ? Math.max(this.ttlMs * 20, 600_000) : 0;
    if (cached && age < staleWindowMs) return cached;
    return await entry.inflight;
  }

  clear(): void {
    this.entries.clear();
  }
}
