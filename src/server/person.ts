// Builds the PersonDetail of src/shared/api.ts out of Postgres.

import type {
  CostMode,
  HeatCell,
  LiveEvent,
  PersonDayPoint,
  PersonDetail,
  PersonModelRow,
  PersonMonthSummary,
  PersonProviderRow,
  PersonRef,
  TokenCounts,
} from "../shared/api.ts";
import { normalizeProviders, SHARED_ID, SHARED_NAME, sortAvailableProviders, streakDays } from "./board.ts";
import { num, numOrNull, type Db } from "./db.ts";
import { displayModelName } from "./format.ts";
import { ensureRollupsFresh, ROLLUP_API_COST_SQL } from "./rollups.ts";
import { CODEX_SPEEDS_SQL, RECENT_TIER_SQL, recentCodex, speedsByModel, type ModelSpeedUsage } from "./speeds.ts";

const PERSON_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MONTH_RE = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;

export function isPersonId(value: unknown): value is string {
  return typeof value === "string" && (value === SHARED_ID || PERSON_ID_RE.test(value));
}

export function parseMonthParam(raw: string | null): { ok: true; month: string | null } | { ok: false; error: string } {
  if (raw === null) return { ok: true, month: null };
  const clean = raw.trim();
  if (!clean) return { ok: true, month: null };
  if (clean.toLowerCase() === "all") return { ok: true, month: "all" };
  if (MONTH_RE.test(clean)) return { ok: true, month: clean };
  return { ok: false, error: 'month must be YYYY-MM or "all"' };
}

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

function costOf(requests: number, cost: unknown): number | null {
  const n = numOrNull(cost);
  if (n !== null) return n;
  return requests === 0 ? 0 : null;
}

function ratio(part: number, whole: number): number {
  return whole > 0 ? Math.min(1, Math.max(0, part / whole)) : 0;
}

function daysInCalendarMonth(ym: string): number {
  const [yStr, mStr] = ym.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function daysInMonthPeriod(ym: string, today: string): number {
  const currentMonth = today.slice(0, 7);
  if (ym > currentMonth) return 0;
  if (ym === currentMonth) return Number(today.slice(8, 10));
  return daysInCalendarMonth(ym);
}

function subsidyOf(pairedApi: number | null, pairedSub: number | null): number | null {
  return pairedApi !== null && pairedSub !== null && pairedApi > 0 && pairedSub > 0 ? pairedApi / pairedSub : null;
}

interface AllTimeRollupPayload {
  days: Row[];
  months: Row[];
}

interface PeriodRollupPayload {
  summary: Row | null;
  peakHour: Row | null;
  daily: Row[];
  models: Row[];
  speeds: ModelSpeedUsage[];
  byProvider: Row[];
  heatmap: Row[];
}

interface PeriodFailedPayload {
  summary: number;
  byDay: { day: string; n: number }[];
  byModel: { model: string; n: number }[];
  byProvider: { provider: string; n: number }[];
  byHeat: { weekday: number; hour: number; n: number }[];
}

interface PeriodThreadSubPayload {
  summaryThreads: number;
  summarySubagents: number;
  dailyThreads: { day: string; n: number }[];
  dailySubagents: { day: string; n: number }[];
}

/**
 * Builds the full detail payload for a single person (or "shared").
 * Returns `null` when the person does not exist (or "shared" has no traffic).
 */
export async function buildPersonDetail(
  sql: Db,
  tz: string,
  personId: string,
  requestedMonth: string | null,
  collectorLagSeconds: number | null,
  rawProviders: readonly string[] | null = null,
): Promise<PersonDetail | null> {
  const providers = normalizeProviders(rawProviders);
  const isShared = personId === SHARED_ID;

  await ensureRollupsFresh(sql);

  const [registered, keyRows, boundsRows, providerRows] = await Promise.all([
    query(sql, `select id, name from people order by name, id`),
    isShared
      ? Promise.resolve([] as Row[])
      : query(sql, `select key_hash from api_keys where person_id = $1`, [personId]),
    query(
      sql,
      `select now() as now,
              to_char((now() at time zone $1)::date, 'YYYY-MM-DD') as today,
              to_char(date_trunc('month', now() at time zone $1), 'YYYY-MM') as current_month,
              (exists (select 1 from subscriptions where monthly_cost_usd is not null)
               or exists (select 1 from events_bucket_rollup where has_sub_cost)) as has_sub,
              exists (
                select 1 from events_bucket_rollup r
                left join api_keys k on k.key_hash = r.key_hash
                where k.person_id is null
              ) as shared_exists,
              (select min(ts) from events) as first_event_ts,
              (select max(ts) from events) as last_event_ts`,
      [tz],
    ),
    query(sql, `select distinct lower(provider) as provider from models where provider is not null`),
  ]);

  const registeredMap = new Map<string, string>(registered.map((r) => [String(r.id), String(r.name)]));
  const bounds = boundsRows[0];
  const sharedExists = bounds?.shared_exists === true;

  if (!isShared && !registeredMap.has(personId)) return null;
  if (isShared && !sharedExists) return null;

  const now = date(bounds?.now) ?? new Date();
  const today = String(bounds?.today ?? now.toISOString().slice(0, 10));
  const currentMonth = String(bounds?.current_month ?? today.slice(0, 7));
  const costMode: CostMode = bounds?.has_sub === true ? "subscription" : "list";
  const costCol = costMode === "subscription" ? "sub_cost_usd" : "api_cost_usd";
  const availableProviders = sortAvailableProviders(providerRows.map((r) => String(r.provider)));

  const people: PersonRef[] = registered.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    unassigned: false,
  }));
  if (sharedExists) {
    people.push({ id: SHARED_ID, name: SHARED_NAME, unassigned: true });
  }

  const firstEventTs = date(bounds?.first_event_ts);
  const lastEventTs = date(bounds?.last_event_ts);
  let availableMonths: string[] = [];
  if (firstEventTs && lastEventTs) {
    const spanMs = lastEventTs.getTime() - firstEventTs.getTime();
    const mRows =
      spanMs <= 1830 * 86_400_000
        ? await query(
            sql,
            `select to_char(g, 'YYYY-MM') as month
             from generate_series(
               date_trunc('month', $1::timestamptz at time zone $3),
               date_trunc('month', $2::timestamptz at time zone $3),
               interval '1 month'
             ) g
             order by g desc`,
            [firstEventTs, lastEventTs, tz],
          )
        : await query(
            sql,
            `select distinct to_char(date_trunc('month', bucket_utc at time zone $1), 'YYYY-MM') as month
             from events_bucket_rollup
             order by 1 desc`,
            [tz],
          );
    availableMonths = mRows.map((r) => String(r.month));
  }

  const selectedMonth = requestedMonth ?? availableMonths[0] ?? currentMonth;
  const keyHashes = keyRows.map((r) => String(r.key_hash));

  interface FilterSpec {
    where: string;
    params: unknown[];
    nextIdx: number;
  }

  function makeFilter(opts: {
    alias: string;
    tsCol: string;
    rollupKey: boolean;
    includePerson: boolean;
    since?: Date | null;
    until?: Date | null;
  }): FilterSpec {
    const a = opts.alias;
    const clauses: string[] = [];
    const params: unknown[] = [];
    let idx = 1;
    if (opts.includePerson) {
      if (isShared) {
        clauses.push(
          opts.rollupKey
            ? `(${a}.key_hash = '' or not exists (select 1 from api_keys ak where ak.key_hash = ${a}.key_hash))`
            : `(${a}.key_hash is null or not exists (select 1 from api_keys ak where ak.key_hash = ${a}.key_hash))`,
        );
      } else {
        clauses.push(`${a}.key_hash = any($${idx++}::text[])`);
        params.push(keyHashes);
      }
    }
    if (opts.since) {
      clauses.push(`${a}.${opts.tsCol} >= $${idx++}`);
      params.push(opts.since);
    }
    if (opts.until) {
      clauses.push(`${a}.${opts.tsCol} < $${idx++}`);
      params.push(opts.until);
    }
    if (providers) {
      clauses.push(`lower(${a}.provider) = any($${idx++}::text[])`);
      params.push(providers);
    }
    return {
      where: clauses.length > 0 ? `where ${clauses.join(" and ")}` : "",
      params,
      nextIdx: idx,
    };
  }

  let periodSince: Date | null = null;
  let periodUntil: Date | null = null;
  if (selectedMonth !== "all") {
    const spanRows = await query(
      sql,
      `select (($1 || '-01')::date::timestamp) at time zone $2 as since,
              ((($1 || '-01')::date + interval '1 month')::timestamp) at time zone $2 as until`,
      [selectedMonth, tz],
    );
    periodSince = date(spanRows[0]?.since);
    periodUntil = date(spanRows[0]?.until);
  }

  const allRollup = makeFilter({ alias: "r", tsCol: "bucket_utc", rollupKey: true, includePerson: true });
  const periodRollup = makeFilter({
    alias: "r",
    tsCol: "bucket_utc",
    rollupKey: true,
    includePerson: true,
    since: periodSince,
    until: periodUntil,
  });
  const periodTeam = makeFilter({
    alias: "r",
    tsCol: "bucket_utc",
    rollupKey: true,
    includePerson: false,
    since: periodSince,
    until: periodUntil,
  });
  const periodEvents = makeFilter({
    alias: "e",
    tsCol: "ts",
    rollupKey: false,
    includePerson: true,
    since: periodSince,
    until: periodUntil,
  });

  const [
    allTimeRollupRows,
    allTimeFailedMonthRows,
    allTimeMonthThreadRows,
    allTimeMonthSubagentRows,
    periodRollupRows,
    periodFailedRows,
    periodThreadSubRows,
    recentRows,
    teamRows,
  ] = await Promise.all([
    // 1. All-time active days + monthly history from 15-min bucket rollup.
    query(
      sql,
      `with base as materialized (
         select
           r.bucket_utc,
           r.ok_events,
           r.input_tokens,
           r.cache_read_tokens,
           r.cache_write_tokens,
           r.output_tokens,
           r.reasoning_tokens,
           r.unclassified_tokens,
           r.sub_cost_usd,
           ${ROLLUP_API_COST_SQL} as api_cost_usd,
           r.quota_weeks,
           r.first_ts,
           r.last_ts,
           (r.bucket_utc at time zone $${allRollup.nextIdx}) as local_ts
         from events_bucket_rollup r
         left join model_pricing mp on mp.model = r.model
         ${allRollup.where}
       )
       select json_build_object(
         'days', coalesce((
           select json_agg(t) from (
             select to_char(local_ts::date, 'YYYY-MM-DD') as day,
                    min(first_ts) as first_seen,
                    max(last_ts) as last_seen
             from base group by 1
           ) t
         ), '[]'::json),
         'months', coalesce((
           select json_agg(t) from (
             select to_char(date_trunc('month', local_ts), 'YYYY-MM') as month,
                    coalesce(sum(ok_events), 0)::int as ok_reqs,
                    coalesce(sum(input_tokens + unclassified_tokens), 0)::float8 as input,
                    coalesce(sum(cache_read_tokens), 0)::float8 as cache_read,
                    coalesce(sum(cache_write_tokens), 0)::float8 as cache_write,
                    coalesce(sum(output_tokens), 0)::float8 as output,
                    coalesce(sum(reasoning_tokens), 0)::float8 as reasoning,
                    sum(${costCol})::float8 as cost,
                    sum(api_cost_usd)::float8 as list_cost,
                    coalesce(sum(quota_weeks), 0)::float8 as quota_weeks,
                    count(distinct local_ts::date)::int as active_days,
                    to_char(max(local_ts::date), 'YYYY-MM-DD') as max_day
             from base
             group by 1
             order by 1 desc
           ) t
         ), '[]'::json)
       ) as data`,
      [...allRollup.params, tz],
    ),
    // 2. All-time failed request counts per month.
    query(
      sql,
      `select to_char(date_trunc('month', r.bucket_utc at time zone $${allRollup.nextIdx}), 'YYYY-MM') as month,
              (count(distinct r.trace_id) - count(distinct r.trace_id) filter (where r.has_ok))::int as failed_reqs
       from events_failed_trace_buckets r
       ${allRollup.where}
       group by 1`,
      [...allRollup.params, tz],
    ),
    // 3. All-time distinct thread counts per month.
    query(
      sql,
      `select to_char(date_trunc('month', r.bucket_utc at time zone $${allRollup.nextIdx}), 'YYYY-MM') as month,
              count(distinct r.thread_id)::int as threads
       from events_thread_buckets r
       ${allRollup.where}
       group by 1`,
      [...allRollup.params, tz],
    ),
    // 4. All-time distinct subagent session counts per month.
    query(
      sql,
      `select to_char(date_trunc('month', r.bucket_utc at time zone $${allRollup.nextIdx}), 'YYYY-MM') as month,
              count(distinct r.session_id)::int as subagents
       from events_subagent_buckets r
       ${allRollup.where}
       group by 1`,
      [...allRollup.params, tz],
    ),
    // 5. Period summary, peak hour, daily, models, providers, heatmap in one rollup scan.
    query(
      sql,
      `with base as materialized (
         select
           r.bucket_utc,
           lower(r.provider) as provider_lower,
           r.requested_model,
           r.forwarded_speed, r.ok_tokens,
           r.ttft_sum_ms, r.ttft_count,
           r.is_subagent,
           r.has_sub_cost,
           (mp.price_source is not null) as has_list,
           r.total_events,
           r.ok_events,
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
           (r.bucket_utc at time zone $${periodRollup.nextIdx}) as local_ts
         from events_bucket_rollup r
         left join model_pricing mp on mp.model = r.model
         ${periodRollup.where}
       )
       select json_build_object(
         'summary', (
           select row_to_json(t) from (
             select
               coalesce(sum(ok_events), 0)::int as ok_reqs,
               coalesce(sum(input_tokens + unclassified_tokens), 0)::float8 as input,
               coalesce(sum(cache_read_tokens), 0)::float8 as cache_read,
               coalesce(sum(cache_write_tokens), 0)::float8 as cache_write,
               coalesce(sum(output_tokens), 0)::float8 as output,
               coalesce(sum(reasoning_tokens), 0)::float8 as reasoning,
               sum(${costCol})::float8 as cost,
               sum(api_cost_usd)::float8 as list_cost,
               coalesce(sum(quota_weeks), 0)::float8 as quota_weeks,
               sum(api_cost_usd) filter (where has_sub_cost and api_cost_usd is not null)::float8 as paired_api_cost,
               sum(api_cost_usd / usage_multiplier) filter (where has_sub_cost and api_cost_usd is not null)::float8 as paired_base_api_cost,
               sum(sub_cost_usd) filter (where has_sub_cost and api_cost_usd is not null)::float8 as paired_sub_cost,
               coalesce(bool_or(usage_multiplier <> 1) filter (where has_sub_cost and api_cost_usd > 0), false) as has_promo,
               coalesce(sum(total_tokens) filter (where is_subagent), 0)::float8 as subagent_tokens,
               count(distinct local_ts::date)::int as active_days
             from base
           ) t
         ),
         'peakHour', (
           select row_to_json(t) from (
             select extract(hour from local_ts)::int as hour, sum(total_tokens)::float8 as tokens
             from base group by 1 order by tokens desc, hour asc limit 1
           ) t
         ),
         'daily', coalesce((
           select json_agg(t) from (
             select
               to_char(local_ts::date, 'YYYY-MM-DD') as day,
               date_trunc('day', local_ts) at time zone $${periodRollup.nextIdx} as at,
               coalesce(sum(ok_events), 0)::int as ok_reqs,
               coalesce(sum(input_tokens + unclassified_tokens), 0)::float8 as input,
               coalesce(sum(cache_read_tokens), 0)::float8 as cache_read,
               coalesce(sum(cache_write_tokens), 0)::float8 as cache_write,
               coalesce(sum(output_tokens), 0)::float8 as output,
               coalesce(sum(reasoning_tokens), 0)::float8 as reasoning,
               sum(${costCol})::float8 as cost,
               sum(api_cost_usd)::float8 as list_cost
             from base
             group by 1, 2
             order by 1 asc
           ) t
         ), '[]'::json),
         'speeds', ${CODEX_SPEEDS_SQL},
         'models', coalesce((
           select json_agg(t) from (
             with dom as (
               select distinct on (requested_model)
                 requested_model, provider_lower as dom_provider
               from (
                 select requested_model, provider_lower, sum(total_events) as n
                 from base group by 1, 2
               ) s
               order by requested_model, n desc, provider_lower asc
             )
             select
               b.requested_model as model,
               case
                 when count(distinct b.provider_lower) > 1 then 'mixed'
                 else coalesce(d.dom_provider, 'unknown')
               end as provider,
               coalesce(sum(b.ok_events), 0)::int as ok_reqs,
               coalesce(sum(b.input_tokens + b.unclassified_tokens), 0)::float8 as input,
               coalesce(sum(b.cache_read_tokens), 0)::float8 as cache_read,
               coalesce(sum(b.cache_write_tokens), 0)::float8 as cache_write,
               coalesce(sum(b.output_tokens), 0)::float8 as output,
               coalesce(sum(b.reasoning_tokens), 0)::float8 as reasoning,
               coalesce(sum(b.input_tokens + 0.1 * b.cache_read_tokens + 1.25 * b.cache_write_tokens + 5.0 * b.output_tokens + b.unclassified_tokens), 0)::float8 as eff_tokens,
               sum(b.${costCol})::float8 as cost,
               sum(b.api_cost_usd)::float8 as list_cost,
               coalesce(sum(b.quota_weeks), 0)::float8 as quota_weeks,
               sum(b.api_cost_usd) filter (where b.has_sub_cost and b.api_cost_usd is not null)::float8 as paired_api_cost,
               sum(b.api_cost_usd / b.usage_multiplier) filter (where b.has_sub_cost and b.api_cost_usd is not null)::float8 as paired_base_api_cost,
               sum(b.sub_cost_usd) filter (where b.has_sub_cost and b.api_cost_usd is not null)::float8 as paired_sub_cost,
               coalesce(bool_or(b.usage_multiplier <> 1) filter (where b.has_sub_cost and b.api_cost_usd > 0), false) as has_promo,
               ${costMode === "subscription" ? "bool_or(b.has_sub_cost)" : "bool_or(b.has_list)"} as priced,
               bool_or(b.has_list) as list_priced
             from base b
             join dom d on d.requested_model = b.requested_model
             group by b.requested_model, d.dom_provider
           ) t
         ), '[]'::json),
         'byProvider', coalesce((
           select json_agg(t) from (
             select
               provider_lower as provider,
               coalesce(sum(ok_events), 0)::int as ok_reqs,
               coalesce(sum(input_tokens + unclassified_tokens), 0)::float8 as input,
               coalesce(sum(cache_read_tokens), 0)::float8 as cache_read,
               coalesce(sum(cache_write_tokens), 0)::float8 as cache_write,
               coalesce(sum(output_tokens), 0)::float8 as output,
               coalesce(sum(reasoning_tokens), 0)::float8 as reasoning,
               sum(${costCol})::float8 as cost,
               sum(api_cost_usd)::float8 as list_cost,
               coalesce(sum(quota_weeks), 0)::float8 as quota_weeks,
               sum(api_cost_usd) filter (where has_sub_cost and api_cost_usd is not null)::float8 as paired_api_cost,
               sum(api_cost_usd / usage_multiplier) filter (where has_sub_cost and api_cost_usd is not null)::float8 as paired_base_api_cost,
               sum(sub_cost_usd) filter (where has_sub_cost and api_cost_usd is not null)::float8 as paired_sub_cost,
               coalesce(bool_or(usage_multiplier <> 1) filter (where has_sub_cost and api_cost_usd > 0), false) as has_promo
             from base
             group by provider_lower
           ) t
         ), '[]'::json),
         'heatmap', coalesce((
           select json_agg(t) from (
             select
               extract(isodow from local_ts)::int - 1 as weekday,
               extract(hour from local_ts)::int as hour,
               sum(total_tokens)::float8 as tokens,
               coalesce(sum(ok_events), 0)::int as ok_reqs
             from base
             group by 1, 2
             order by 1, 2
           ) t
         ), '[]'::json)
       ) as data`,
      [...periodRollup.params, tz],
    ),
    // 6. Period failed request breakdowns in one compact scan.
    query(
      sql,
      `with fb as materialized (
         select
           r.trace_id,
           lower(r.provider) as provider,
           r.requested_model as model,
           r.has_ok,
           (r.bucket_utc at time zone $${periodRollup.nextIdx}) as local_ts
         from events_failed_trace_buckets r
         ${periodRollup.where}
       )
       select json_build_object(
         'summary', coalesce((select (count(distinct trace_id) - count(distinct trace_id) filter (where has_ok))::int from fb), 0),
         'byDay', coalesce((
           select json_agg(t) from (
             select to_char(local_ts::date, 'YYYY-MM-DD') as day,
                    (count(distinct trace_id) - count(distinct trace_id) filter (where has_ok))::int as n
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
         'byHeat', coalesce((
           select json_agg(t) from (
             select extract(isodow from local_ts)::int - 1 as weekday,
                    extract(hour from local_ts)::int as hour,
                    (count(distinct trace_id) - count(distinct trace_id) filter (where has_ok))::int as n
             from fb group by 1, 2 having count(distinct trace_id) > count(distinct trace_id) filter (where has_ok)
           ) t
         ), '[]'::json)
       ) as data`,
      [...periodRollup.params, tz],
    ),
    // 7. Period thread & subagent counts (summary + daily).
    query(
      sql,
      `with tb as materialized (
         select r.thread_id, (r.bucket_utc at time zone $${periodRollup.nextIdx})::date as local_day
         from events_thread_buckets r
         ${periodRollup.where}
       ),
       sb as materialized (
         select r.session_id, (r.bucket_utc at time zone $${periodRollup.nextIdx})::date as local_day
         from events_subagent_buckets r
         ${periodRollup.where}
       )
       select json_build_object(
         'summaryThreads', (select count(distinct thread_id)::int from tb),
         'summarySubagents', (select count(distinct session_id)::int from sb),
         'dailyThreads', coalesce((
           select json_agg(t) from (
             select to_char(local_day, 'YYYY-MM-DD') as day, count(distinct thread_id)::int as n
             from tb group by 1
           ) t
         ), '[]'::json),
         'dailySubagents', coalesce((
           select json_agg(t) from (
             select to_char(local_day, 'YYYY-MM-DD') as day, count(distinct session_id)::int as n
             from sb group by 1
           ) t
         ), '[]'::json)
       ) as data`,
      [...periodRollup.params, tz],
    ),
    // 8. Recent 30 events for this person in the period.
    costMode === "subscription"
      ? query(
          sql,
          `select e.ts, e.requested_model as model, e.total_tokens::float8 as tokens, e.sub_cost_usd as cost_usd, e.is_subagent, e.failed, ${RECENT_TIER_SQL}
           from events e
           ${periodEvents.where}
           order by e.ts desc limit 30`,
          periodEvents.params,
        )
      : query(
          sql,
          `select e.ts, e.requested_model as model, e.total_tokens::float8 as tokens, e.api_cost_usd as cost_usd, e.is_subagent, e.failed, ${RECENT_TIER_SQL}
           from events_v e
           ${periodEvents.where}
           order by e.ts desc limit 30`,
          periodEvents.params,
        ),
    // 9. Team totals for the selected period (for share-of-team comparison).
    query(
      sql,
      `with ok as (
         select coalesce(sum(r.ok_events), 0)::int as ok_reqs,
                coalesce(sum(r.total_tokens), 0)::float8 as tokens,
                sum(${costMode === "subscription" ? "r.sub_cost_usd" : ROLLUP_API_COST_SQL})::float8 as cost
         from events_bucket_rollup r
         left join model_pricing mp on mp.model = r.model
         ${periodTeam.where}
       ),
       f as (
         select coalesce((count(distinct r.trace_id) - count(distinct r.trace_id) filter (where r.has_ok))::int, 0) as failed_reqs
         from events_failed_trace_buckets r
         ${periodTeam.where}
       )
       select (ok.ok_reqs + f.failed_reqs)::int as requests, ok.tokens, ok.cost
       from ok, f`,
      periodTeam.params,
    ),
  ]);

  const allTimeData = asJson<AllTimeRollupPayload>(allTimeRollupRows[0]?.data);
  const periodData = asJson<PeriodRollupPayload>(periodRollupRows[0]?.data);
  const periodFailed = asJson<PeriodFailedPayload>(periodFailedRows[0]?.data);
  const periodThreadSub = asJson<PeriodThreadSubPayload>(periodThreadSubRows[0]?.data);

  const allTimeDayRows = allTimeData.days ?? [];
  const monthRows = allTimeData.months ?? [];
  const failedByMonth = new Map<string, number>(
    allTimeFailedMonthRows.map((r) => [String(r.month), num(r.failed_reqs)]),
  );
  const threadsByMonth = new Map<string, number>(allTimeMonthThreadRows.map((r) => [String(r.month), num(r.threads)]));
  const subagentsByMonth = new Map<string, number>(
    allTimeMonthSubagentRows.map((r) => [String(r.month), num(r.subagents)]),
  );

  const failedByDay = new Map<string, number>(periodFailed.byDay.map((r) => [String(r.day), num(r.n)]));
  const failedByModel = new Map<string, number>(periodFailed.byModel.map((r) => [String(r.model), num(r.n)]));
  const failedByProvider = new Map<string, number>(periodFailed.byProvider.map((r) => [String(r.provider), num(r.n)]));
  const failedByHeat = new Map<string, number>(periodFailed.byHeat.map((r) => [`${r.weekday}:${r.hour}`, num(r.n)]));
  const threadsByDay = new Map<string, number>(periodThreadSub.dailyThreads.map((r) => [String(r.day), num(r.n)]));
  const subagentsByDay = new Map<string, number>(periodThreadSub.dailySubagents.map((r) => [String(r.day), num(r.n)]));

  const dailyRows = periodData.daily ?? [];
  const speeds = speedsByModel(periodData.speeds);
  const modelRows = periodData.models ?? [];
  const byProviderRows = periodData.byProvider ?? [];
  const heatmapRows = periodData.heatmap ?? [];

  // ---- person all-time metadata
  const activeDaySet = new Set<string>();
  let firstSeenAt: string | null = null;
  let lastSeenAt: string | null = null;
  for (const r of allTimeDayRows) {
    activeDaySet.add(String(r.day));
    const first = iso(r.first_seen);
    const last = iso(r.last_seen);
    if (first && (firstSeenAt === null || first < firstSeenAt)) firstSeenAt = first;
    if (last && (lastSeenAt === null || last > lastSeenAt)) lastSeenAt = last;
  }

  // ---- daily series with contiguous calendar days
  const dailyMap = new Map<string, Row>(dailyRows.map((r) => [String(r.day), r]));
  const lastActiveDay = dailyRows.length > 0 ? String(dailyRows[dailyRows.length - 1]!.day) : null;
  let dayRangeStart: string | null = null;
  let dayRangeEnd: string | null = null;
  if (selectedMonth === "all") {
    const firstDay = dailyRows[0]?.day ? String(dailyRows[0].day) : null;
    if (firstDay) {
      dayRangeStart = firstDay;
      dayRangeEnd = lastActiveDay && lastActiveDay > today ? lastActiveDay : today;
    }
  } else {
    const daysCount = daysInMonthPeriod(selectedMonth, today);
    const defaultEnd = daysCount > 0 ? `${selectedMonth}-${String(daysCount).padStart(2, "0")}` : null;
    const endDay = lastActiveDay && (!defaultEnd || lastActiveDay > defaultEnd) ? lastActiveDay : defaultEnd;
    if (endDay) {
      dayRangeStart = `${selectedMonth}-01`;
      dayRangeEnd = endDay;
    }
  }

  const MAX_CONTIGUOUS_DAYS = 1830;
  let daily: PersonDayPoint[] = [];
  let spanDays = 0;
  if (dayRangeStart && dayRangeEnd && dayRangeStart <= dayRangeEnd) {
    spanDays =
      Math.round((Date.parse(`${dayRangeEnd}T00:00:00Z`) - Date.parse(`${dayRangeStart}T00:00:00Z`)) / 86_400_000) + 1;
    if (spanDays <= MAX_CONTIGUOUS_DAYS) {
      const bucketRows = await query(
        sql,
        `select to_char(g::date, 'YYYY-MM-DD') as day,
                (g::timestamp) at time zone $3 as at
         from generate_series($1::date, $2::date, interval '1 day') g
         order by g asc`,
        [dayRangeStart, dayRangeEnd, tz],
      );
      daily = bucketRows.map((b) => {
        const day = String(b.day);
        const r = dailyMap.get(day);
        const failedReqs = failedByDay.get(day) ?? 0;
        const requests = num(r?.ok_reqs) + failedReqs;
        const tokens = tokenCounts(r);
        return {
          day,
          at: iso(b.at) ?? `${day}T00:00:00.000Z`,
          requests,
          failedRequests: failedReqs,
          tokens,
          costUsd: costOf(requests, r?.cost),
          listCostUsd: costOf(requests, r?.list_cost),
          threads: threadsByDay.get(day) ?? 0,
          subagents: subagentsByDay.get(day) ?? 0,
        };
      });
    } else {
      // Sparse fallback when timestamps span > 5 years so we never materialize hundreds of thousands of empty days.
      daily = dailyRows.map((r) => {
        const day = String(r.day);
        const failedReqs = failedByDay.get(day) ?? 0;
        const requests = num(r.ok_reqs) + failedReqs;
        const tokens = tokenCounts(r);
        return {
          day,
          at: iso(r.at) ?? `${day}T00:00:00.000Z`,
          requests,
          failedRequests: failedReqs,
          tokens,
          costUsd: costOf(requests, r.cost),
          listCostUsd: costOf(requests, r.list_cost),
          threads: threadsByDay.get(day) ?? 0,
          subagents: subagentsByDay.get(day) ?? 0,
        };
      });
    }
  }

  // ---- monthly history for this person
  const months: PersonMonthSummary[] = monthRows.map((r) => {
    const month = String(r.month);
    const failedReqs = failedByMonth.get(month) ?? 0;
    const requests = num(r.ok_reqs) + failedReqs;
    const tokens = tokenCounts(r);
    const costUsd = costOf(requests, r.cost);
    const listCostUsd = costOf(requests, r.list_cost);
    const activeDays = num(r.active_days);
    const maxDayNum = r.max_day ? Number(String(r.max_day).slice(8, 10)) : 0;
    const daysInPeriod = Math.max(activeDays, daysInMonthPeriod(month, today), maxDayNum);
    return {
      month,
      requests,
      failedRequests: failedReqs,
      tokens,
      costUsd,
      listCostUsd,
      quotaWeeks: num(r.quota_weeks),
      threads: threadsByMonth.get(month) ?? 0,
      subagents: subagentsByMonth.get(month) ?? 0,
      activeDays,
      daysInPeriod,
      avgDailyCostUsd: costUsd !== null && activeDays > 0 ? costUsd / activeDays : null,
      avgDailyTokens: activeDays > 0 ? tokens.total / activeDays : 0,
    };
  });

  // ---- period summary
  const sRow = periodData.summary ?? undefined;
  const sFailed = num(periodFailed.summary);
  const sRequests = num(sRow?.ok_reqs) + sFailed;
  const sTokens = tokenCounts(sRow);
  const sCost = costOf(sRequests, sRow?.cost);
  const sListCost = costOf(sRequests, sRow?.list_cost);
  const sInputSide = sTokens.input + sTokens.cacheRead + sTokens.cacheWrite;
  const sActiveDays = num(sRow?.active_days);
  const sDaysInPeriod = Math.max(sActiveDays, spanDays);
  const peakRow = periodData.peakHour ?? undefined;
  const peakHour = peakRow && num(peakRow.tokens) > 0 ? num(peakRow.hour) : null;
  const teamRequests = num(teamRows[0]?.requests);
  const teamTokens = num(teamRows[0]?.tokens);
  const teamCostUsd = costOf(teamRequests, teamRows[0]?.cost);

  const summary = {
    requests: sRequests,
    failedRequests: sFailed,
    tokens: sTokens,
    costUsd: sCost,
    listCostUsd: sListCost,
    quotaWeeks: num(sRow?.quota_weeks),
    subsidyMultiplier: subsidyOf(numOrNull(sRow?.paired_api_cost), numOrNull(sRow?.paired_sub_cost)),
    baseSubsidyMultiplier:
      sRow?.has_promo === true
        ? subsidyOf(numOrNull(sRow?.paired_base_api_cost), numOrNull(sRow?.paired_sub_cost))
        : null,
    threads: num(periodThreadSub.summaryThreads),
    subagents: num(periodThreadSub.summarySubagents),
    subagentTokenShare: ratio(num(sRow?.subagent_tokens), sTokens.total),
    cacheHitRate: ratio(sTokens.cacheRead, sInputSide),
    activeDays: sActiveDays,
    daysInPeriod: sDaysInPeriod,
    avgDailyCostUsd: sCost !== null && sActiveDays > 0 ? sCost / sActiveDays : null,
    avgDailyTokens: sActiveDays > 0 ? sTokens.total / sActiveDays : 0,
    peakHour,
    teamCostUsd,
    teamTokens,
  };

  // ---- per-model breakdown
  const models: PersonModelRow[] = modelRows
    .map((r) => {
      const model = String(r.model);
      const failedReqs = failedByModel.get(model) ?? 0;
      const requests = num(r.ok_reqs) + failedReqs;
      const tokens = tokenCounts(r);
      const priced = r.priced === true;
      const listPriced = r.list_priced === true;
      const costUsd = priced ? costOf(requests, r.cost) : null;
      const listCostUsd = listPriced ? costOf(requests, r.list_cost) : null;
      return {
        model,
        displayName: displayModelName(model),
        codexSpeeds: speeds.get(model) ?? [],
        provider: String(r.provider ?? "unknown"),
        requests,
        failedRequests: failedReqs,
        tokens,
        effectiveTokens: num(r.eff_tokens),
        costUsd,
        listCostUsd,
        quotaWeeks: num(r.quota_weeks),
        subsidyMultiplier: subsidyOf(numOrNull(r.paired_api_cost), numOrNull(r.paired_sub_cost)),
        baseSubsidyMultiplier:
          r.has_promo === true ? subsidyOf(numOrNull(r.paired_base_api_cost), numOrNull(r.paired_sub_cost)) : null,
        priced,
        tokenShare: ratio(tokens.total, sTokens.total),
        costShare: sCost !== null && sCost > 0 && costUsd !== null ? ratio(costUsd, sCost) : null,
      };
    })
    .sort(
      (a, b) =>
        (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.tokens.total - a.tokens.total || a.model.localeCompare(b.model),
    );

  // ---- per-provider breakdown
  const byProvider: PersonProviderRow[] = byProviderRows
    .map((r) => {
      const provider = String(r.provider).toLowerCase();
      const requests = num(r.ok_reqs) + (failedByProvider.get(provider) ?? 0);
      const tokens = tokenCounts(r);
      return {
        provider,
        requests,
        tokens,
        costUsd: costOf(requests, r.cost),
        listCostUsd: costOf(requests, r.list_cost),
        quotaWeeks: num(r.quota_weeks),
        subsidyMultiplier: subsidyOf(numOrNull(r.paired_api_cost), numOrNull(r.paired_sub_cost)),
        baseSubsidyMultiplier:
          r.has_promo === true ? subsidyOf(numOrNull(r.paired_base_api_cost), numOrNull(r.paired_sub_cost)) : null,
      };
    })
    .sort(
      (a, b) =>
        (b.costUsd ?? -1) - (a.costUsd ?? -1) ||
        b.tokens.total - a.tokens.total ||
        a.provider.localeCompare(b.provider),
    );

  const heatmap: HeatCell[] = heatmapRows.map((r) => {
    const weekday = num(r.weekday);
    const hour = num(r.hour);
    return {
      weekday,
      hour,
      tokens: num(r.tokens),
      requests: num(r.ok_reqs) + (failedByHeat.get(`${weekday}:${hour}`) ?? 0),
    };
  });

  const recent: LiveEvent[] = recentRows.map((r) => ({
    at: iso(r.ts) ?? now.toISOString(),
    personId,
    model: String(r.model),
    modelName: displayModelName(String(r.model)),
    codex: recentCodex(r),
    totalTokens: num(r.tokens),
    costUsd: numOrNull(r.cost_usd),
    subagent: r.is_subagent === true,
    failed: r.failed === true,
  }));

  return {
    generatedAt: now.toISOString(),
    timezone: tz,
    costMode,
    providers,
    availableProviders,
    month: selectedMonth,
    availableMonths,
    collectorLagSeconds,
    person: {
      id: personId,
      name: isShared ? SHARED_NAME : registeredMap.get(personId)!,
      unassigned: isShared,
      firstSeenAt,
      lastSeenAt,
      streakDays: streakDays(activeDaySet, today),
    },
    people,
    summary,
    months,
    daily,
    models,
    byProvider,
    heatmap,
    recent,
  };
}

// ------------------------------------------------------------ caching

interface PersonCacheEntry {
  at: number;
  detail: PersonDetail | null;
  inflight: Promise<PersonDetail | null> | null;
}

const PERSON_CACHE_MAX_ENTRIES = 128;

export class PersonCache {
  private readonly entries = new Map<string, PersonCacheEntry>();

  constructor(
    private readonly build: (
      personId: string,
      month: string | null,
      providers: string[] | null,
    ) => Promise<PersonDetail | null>,
    private readonly ttlMs: number,
  ) {}

  async get(
    personId: string,
    month: string | null,
    rawProviders: readonly string[] | null = null,
  ): Promise<PersonDetail | null> {
    if (this.ttlMs <= 0) {
      return await this.build(personId, month, normalizeProviders(rawProviders));
    }
    const providers = normalizeProviders(rawProviders);
    const key = `${personId}\0${month ?? ""}\0${providers ? providers.join(",") : ""}`;
    let entry = this.entries.get(key);
    if (!entry) {
      if (this.entries.size >= PERSON_CACHE_MAX_ENTRIES) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) this.entries.delete(oldest);
      }
      entry = { at: 0, detail: null, inflight: null };
      this.entries.set(key, entry);
    }
    const age = Date.now() - entry.at;
    const cached = entry.detail;
    if (cached && age < this.ttlMs) return cached;

    if (!entry.inflight) {
      entry.inflight = this.build(personId, month, providers)
        .then((detail) => {
          if (detail) {
            entry.detail = detail;
            entry.at = Date.now();
          } else {
            this.entries.delete(key);
          }
          return detail;
        })
        .finally(() => {
          entry.inflight = null;
        });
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
