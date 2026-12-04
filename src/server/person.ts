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
import {
  normalizeProviders,
  SHARED_ID,
  SHARED_NAME,
  sortAvailableProviders,
  streakDays,
} from "./board.ts";
import { num, numOrNull, type Db } from "./db.ts";
import { displayModelName } from "./format.ts";

const PERSON_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MONTH_RE = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;

export function isPersonId(value: unknown): value is string {
  return typeof value === "string" && (value === SHARED_ID || PERSON_ID_RE.test(value));
}

export function parseMonthParam(
  raw: string | null,
): { ok: true; month: string | null } | { ok: false; error: string } {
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

const FAILED_REQUESTS = `(count(distinct e.trace_id) - count(distinct e.trace_id) filter (where not e.failed))`;
const REQUESTS = `(count(*) filter (where not e.failed) + ${FAILED_REQUESTS})`;

const TOKEN_SUMS = `
  coalesce(sum(e.input_tokens + e.unclassified_tokens), 0)::float8 as input,
  coalesce(sum(e.cache_read_tokens), 0)::float8 as cache_read,
  coalesce(sum(e.cache_write_tokens), 0)::float8 as cache_write,
  coalesce(sum(e.output_tokens), 0)::float8 as output,
  coalesce(sum(e.reasoning_tokens), 0)::float8 as reasoning`;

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
  return pairedApi !== null && pairedSub !== null && pairedApi > 0 && pairedSub > 0
    ? pairedApi / pairedSub
    : null;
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
              (exists (select 1 from subscriptions where not ignored and monthly_cost_usd is not null)
               or exists (select 1 from events where sub_cost_usd is not null)) as has_sub,
              exists (
                select 1 from events e
                left join api_keys k on k.key_hash = e.key_hash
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
  const costCol = costMode === "subscription" ? "e.sub_cost_usd" : "e.api_cost_usd";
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
            `select distinct to_char(date_trunc('month', ts at time zone $1), 'YYYY-MM') as month
             from events
             order by 1 desc`,
            [tz],
          );
    availableMonths = mRows.map((r) => String(r.month));
  }

  const selectedMonth = requestedMonth ?? availableMonths[0] ?? currentMonth;
  const keyHashes = keyRows.map((r) => String(r.key_hash));

  // Build reusable WHERE clause fragments.
  // For named people, filtering directly by `e.key_hash = any($...)` pushes into events_key_ts_idx.
  interface FilterSpec {
    where: string;
    params: unknown[];
    nextIdx: number;
  }

  function makeFilter(opts: {
    includePerson: boolean;
    since?: Date | null;
    until?: Date | null;
  }): FilterSpec {
    const clauses: string[] = [];
    const params: unknown[] = [];
    let idx = 1;
    if (opts.includePerson) {
      if (isShared) {
        clauses.push(`(e.key_hash is null or not exists (select 1 from api_keys ak where ak.key_hash = e.key_hash))`);
      } else {
        clauses.push(`e.key_hash = any($${idx++}::text[])`);
        params.push(keyHashes);
      }
    }
    if (opts.since) {
      clauses.push(`e.ts >= $${idx++}`);
      params.push(opts.since);
    }
    if (opts.until) {
      clauses.push(`e.ts < $${idx++}`);
      params.push(opts.until);
    }
    if (providers) {
      clauses.push(`lower(e.provider) = any($${idx++}::text[])`);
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

  const allPerson = makeFilter({ includePerson: true });
  const periodPerson = makeFilter({ includePerson: true, since: periodSince, until: periodUntil });
  const periodTeam = makeFilter({ includePerson: false, since: periodSince, until: periodUntil });

  const [
    allTimeDayRows,
    monthRows,
    summaryRows,
    peakHourRows,
    dailyRows,
    modelRows,
    byProviderRows,
    heatmapRows,
    recentRows,
    teamRows,
  ] = await Promise.all([
    query(
      sql,
      `select to_char((e.ts at time zone $${allPerson.nextIdx})::date, 'YYYY-MM-DD') as day,
              min(e.ts) as first_seen,
              max(e.ts) as last_seen
       from events e
       ${allPerson.where}
       group by 1`,
      [...allPerson.params, tz],
    ),
    query(
      sql,
      `select to_char(date_trunc('month', e.ts at time zone $${allPerson.nextIdx}), 'YYYY-MM') as month,
              ${REQUESTS}::int as requests,
              ${FAILED_REQUESTS}::int as failed_requests,
              ${TOKEN_SUMS},
              sum(${costCol})::float8 as cost,
              sum(e.api_cost_usd)::float8 as list_cost,
              coalesce(sum(e.quota_weeks), 0)::float8 as quota_weeks,
              count(distinct e.thread_id)::int as threads,
              count(distinct e.session_id) filter (where e.is_subagent)::int as subagents,
              count(distinct (e.ts at time zone $${allPerson.nextIdx})::date)::int as active_days,
              to_char(max((e.ts at time zone $${allPerson.nextIdx})::date), 'YYYY-MM-DD') as max_day
       from events_v e
       ${allPerson.where}
       group by 1
       order by 1 desc`,
      [...allPerson.params, tz],
    ),
    query(
      sql,
      `select ${REQUESTS}::int as requests,
              ${FAILED_REQUESTS}::int as failed_requests,
              ${TOKEN_SUMS},
              sum(${costCol})::float8 as cost,
              sum(e.api_cost_usd)::float8 as list_cost,
              coalesce(sum(e.quota_weeks), 0)::float8 as quota_weeks,
              sum(e.api_cost_usd) filter (where e.sub_cost_usd is not null and e.api_cost_usd is not null)::float8 as paired_api_cost,
              sum(e.sub_cost_usd) filter (where e.sub_cost_usd is not null and e.api_cost_usd is not null)::float8 as paired_sub_cost,
              count(distinct e.thread_id)::int as threads,
              count(distinct e.session_id) filter (where e.is_subagent)::int as subagents,
              coalesce(sum(e.total_tokens) filter (where e.is_subagent), 0)::float8 as subagent_tokens,
              count(distinct (e.ts at time zone $${periodPerson.nextIdx})::date)::int as active_days
       from events_v e
       ${periodPerson.where}`,
      [...periodPerson.params, tz],
    ),
    query(
      sql,
      `select extract(hour from e.ts at time zone $${periodPerson.nextIdx})::int as hour,
              sum(e.total_tokens)::float8 as tokens
       from events e
       ${periodPerson.where}
       group by 1
       order by tokens desc, hour asc
       limit 1`,
      [...periodPerson.params, tz],
    ),
    query(
      sql,
      `select to_char((e.ts at time zone $${periodPerson.nextIdx})::date, 'YYYY-MM-DD') as day,
              date_trunc('day', e.ts at time zone $${periodPerson.nextIdx}) at time zone $${periodPerson.nextIdx} as at,
              ${REQUESTS}::int as requests,
              ${FAILED_REQUESTS}::int as failed_requests,
              ${TOKEN_SUMS},
              sum(${costCol})::float8 as cost,
              sum(e.api_cost_usd)::float8 as list_cost,
              count(distinct e.thread_id)::int as threads,
              count(distinct e.session_id) filter (where e.is_subagent)::int as subagents
       from events_v e
       ${periodPerson.where}
       group by 1, 2
       order by 1 asc`,
      [...periodPerson.params, tz],
    ),
    query(
      sql,
      `select e.requested_model as model,
              case
                when count(distinct lower(e.provider)) filter (where e.provider is not null) > 1 then 'mixed'
                else coalesce(mode() within group (order by lower(e.provider)), 'unknown')
              end as provider,
              ${REQUESTS}::int as requests,
              ${FAILED_REQUESTS}::int as failed_requests,
              ${TOKEN_SUMS},
              coalesce(sum(e.input_tokens + 0.1 * e.cache_read_tokens + 1.25 * e.cache_write_tokens + 5.0 * e.output_tokens + e.unclassified_tokens), 0)::float8 as eff_tokens,
              sum(${costCol})::float8 as cost,
              sum(e.api_cost_usd)::float8 as list_cost,
              coalesce(sum(e.quota_weeks), 0)::float8 as quota_weeks,
              sum(e.api_cost_usd) filter (where e.sub_cost_usd is not null and e.api_cost_usd is not null)::float8 as paired_api_cost,
              sum(e.sub_cost_usd) filter (where e.sub_cost_usd is not null and e.api_cost_usd is not null)::float8 as paired_sub_cost,
              ${costMode === "subscription" ? "bool_or(e.sub_cost_usd is not null)" : "bool_or(e.price_source is not null)"} as priced,
              bool_or(e.price_source is not null) as list_priced
       from events_v e
       ${periodPerson.where}
       group by e.requested_model`,
      periodPerson.params,
    ),
    query(
      sql,
      `select lower(e.provider) as provider,
              ${REQUESTS}::int as requests,
              ${TOKEN_SUMS},
              sum(${costCol})::float8 as cost,
              sum(e.api_cost_usd)::float8 as list_cost,
              coalesce(sum(e.quota_weeks), 0)::float8 as quota_weeks,
              sum(e.api_cost_usd) filter (where e.sub_cost_usd is not null and e.api_cost_usd is not null)::float8 as paired_api_cost,
              sum(e.sub_cost_usd) filter (where e.sub_cost_usd is not null and e.api_cost_usd is not null)::float8 as paired_sub_cost
       from events_v e
       ${periodPerson.where ? `${periodPerson.where} and e.provider is not null` : `where e.provider is not null`}
       group by lower(e.provider)`,
      periodPerson.params,
    ),
    query(
      sql,
      `select extract(isodow from e.ts at time zone $${periodPerson.nextIdx})::int - 1 as weekday,
              extract(hour from e.ts at time zone $${periodPerson.nextIdx})::int as hour,
              sum(e.total_tokens)::float8 as tokens,
              ${REQUESTS}::int as requests
       from events e
       ${periodPerson.where}
       group by 1, 2
       order by 1, 2`,
      [...periodPerson.params, tz],
    ),
    costMode === "subscription"
      ? query(
          sql,
          `select e.ts, e.requested_model as model, e.total_tokens::float8 as tokens, e.sub_cost_usd as cost_usd, e.is_subagent, e.failed
           from events e
           ${periodPerson.where}
           order by e.ts desc limit 30`,
          periodPerson.params,
        )
      : query(
          sql,
          `select e.ts, e.requested_model as model, e.total_tokens::float8 as tokens, e.api_cost_usd as cost_usd, e.is_subagent, e.failed
           from events_v e
           ${periodPerson.where}
           order by e.ts desc limit 30`,
          periodPerson.params,
        ),
    query(
      sql,
      `select ${REQUESTS}::int as requests,
              coalesce(sum(e.total_tokens), 0)::float8 as tokens,
              sum(${costCol})::float8 as cost
       from events_v e
       ${periodTeam.where}`,
      periodTeam.params,
    ),
  ]);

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
        const tokens = tokenCounts(r);
        return {
          day,
          at: iso(b.at) ?? `${day}T00:00:00.000Z`,
          requests: num(r?.requests),
          failedRequests: num(r?.failed_requests),
          tokens,
          costUsd: costOf(num(r?.requests), r?.cost),
          listCostUsd: costOf(num(r?.requests), r?.list_cost),
          threads: num(r?.threads),
          subagents: num(r?.subagents),
        };
      });
    } else {
      // Sparse fallback when timestamps span > 5 years so we never materialize hundreds of thousands of empty days.
      daily = dailyRows.map((r) => {
        const day = String(r.day);
        const tokens = tokenCounts(r);
        return {
          day,
          at: iso(r.at) ?? `${day}T00:00:00.000Z`,
          requests: num(r.requests),
          failedRequests: num(r.failed_requests),
          tokens,
          costUsd: costOf(num(r.requests), r.cost),
          listCostUsd: costOf(num(r.requests), r.list_cost),
          threads: num(r.threads),
          subagents: num(r.subagents),
        };
      });
    }
  }

  // ---- monthly history for this person
  const months: PersonMonthSummary[] = monthRows.map((r) => {
    const month = String(r.month);
    const requests = num(r.requests);
    const tokens = tokenCounts(r);
    const costUsd = costOf(requests, r.cost);
    const listCostUsd = costOf(requests, r.list_cost);
    const activeDays = num(r.active_days);
    const maxDayNum = r.max_day ? Number(String(r.max_day).slice(8, 10)) : 0;
    const daysInPeriod = Math.max(activeDays, daysInMonthPeriod(month, today), maxDayNum);
    return {
      month,
      requests: num(r.requests),
      failedRequests: num(r.failed_requests),
      tokens,
      costUsd,
      listCostUsd,
      quotaWeeks: num(r.quota_weeks),
      threads: num(r.threads),
      subagents: num(r.subagents),
      activeDays,
      daysInPeriod,
      avgDailyCostUsd: costUsd !== null && activeDays > 0 ? costUsd / activeDays : null,
      avgDailyTokens: activeDays > 0 ? tokens.total / activeDays : 0,
    };
  });

  // ---- period summary
  const sRow = summaryRows[0];
  const sRequests = num(sRow?.requests);
  const sTokens = tokenCounts(sRow);
  const sCost = costOf(sRequests, sRow?.cost);
  const sListCost = costOf(sRequests, sRow?.list_cost);
  const sInputSide = sTokens.input + sTokens.cacheRead + sTokens.cacheWrite;
  const sActiveDays = num(sRow?.active_days);
  const sDaysInPeriod = Math.max(sActiveDays, spanDays);
  const peakRow = peakHourRows[0];
  const peakHour = peakRow && num(peakRow.tokens) > 0 ? num(peakRow.hour) : null;
  const teamRequests = num(teamRows[0]?.requests);
  const teamTokens = num(teamRows[0]?.tokens);
  const teamCostUsd = costOf(teamRequests, teamRows[0]?.cost);

  const summary = {
    requests: num(sRow?.requests),
    failedRequests: num(sRow?.failed_requests),
    tokens: sTokens,
    costUsd: sCost,
    listCostUsd: sListCost,
    quotaWeeks: num(sRow?.quota_weeks),
    subsidyMultiplier: subsidyOf(numOrNull(sRow?.paired_api_cost), numOrNull(sRow?.paired_sub_cost)),
    threads: num(sRow?.threads),
    subagents: num(sRow?.subagents),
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
      const requests = num(r.requests);
      const tokens = tokenCounts(r);
      const priced = r.priced === true;
      const listPriced = r.list_priced === true;
      const costUsd = priced ? costOf(requests, r.cost) : null;
      const listCostUsd = listPriced ? costOf(requests, r.list_cost) : null;
      return {
        model,
        displayName: displayModelName(model),
        provider: String(r.provider ?? "unknown"),
        requests: num(r.requests),
        failedRequests: num(r.failed_requests),
        tokens,
        effectiveTokens: num(r.eff_tokens),
        costUsd,
        listCostUsd,
        quotaWeeks: num(r.quota_weeks),
        subsidyMultiplier: subsidyOf(numOrNull(r.paired_api_cost), numOrNull(r.paired_sub_cost)),
        priced,
        tokenShare: ratio(tokens.total, sTokens.total),
        costShare:
          sCost !== null && sCost > 0 && costUsd !== null ? ratio(costUsd, sCost) : null,
      };
    })
    .sort(
      (a, b) =>
        (b.costUsd ?? -1) - (a.costUsd ?? -1) ||
        b.tokens.total - a.tokens.total ||
        a.model.localeCompare(b.model),
    );

  // ---- per-provider breakdown
  const byProvider: PersonProviderRow[] = byProviderRows
    .map((r) => {
      const requests = num(r.requests);
      const tokens = tokenCounts(r);
      return {
        provider: String(r.provider).toLowerCase(),
        requests,
        tokens,
        costUsd: costOf(requests, r.cost),
        listCostUsd: costOf(requests, r.list_cost),
        quotaWeeks: num(r.quota_weeks),
        subsidyMultiplier: subsidyOf(numOrNull(r.paired_api_cost), numOrNull(r.paired_sub_cost)),
      };
    })
    .sort(
      (a, b) =>
        (b.costUsd ?? -1) - (a.costUsd ?? -1) ||
        b.tokens.total - a.tokens.total ||
        a.provider.localeCompare(b.provider),
    );

  const heatmap: HeatCell[] = heatmapRows.map((r) => ({
    weekday: num(r.weekday),
    hour: num(r.hour),
    tokens: num(r.tokens),
    requests: num(r.requests),
  }));

  const recent: LiveEvent[] = recentRows.map((r) => ({
    at: iso(r.ts) ?? now.toISOString(),
    personId,
    model: String(r.model),
    modelName: displayModelName(String(r.model)),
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
    if (cached && age < this.ttlMs * 6) return cached;
    return await entry.inflight;
  }

  clear(): void {
    this.entries.clear();
  }
}
