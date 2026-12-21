// The current (possibly cancelling) period uses the live subscription.
// Once a lapsed account resumes, archive its former rate and paid dates.
// A gap between periods must remain unpaid even after cancellation is cleared.
import { parseIsoDate } from "./dates.ts";
import { type Db, numOrNull } from "./db.ts";
import { UsageError } from "./keys.ts";

interface ClosedPeriod {
  startMs: number;
  endMs: number;
  plan: string | null;
  monthlyCostUsd: number | null;
  billingDay: number | null;
}

export type SubscriptionPeriod = ClosedPeriod | { startMs: number; endMs: null };

/** Undefined uses the live configuration. Null means outside paid service. */
export function periodAt(periods: readonly SubscriptionPeriod[] | undefined, atMs: number) {
  if (!periods) return undefined;
  for (const period of periods) {
    if (atMs < period.startMs) return null;
    if (period.endMs === null) return undefined;
    if (atMs < period.endMs) return period;
  }
  return null;
}

export async function loadSubscriptionPeriods(sql: Db): Promise<Map<string, SubscriptionPeriod[]>> {
  const rows = await sql<Record<string, unknown>[]>`
    select provider, source, starts_on::text, ends_on::text, plan, monthly_cost_usd, billing_day
    from subscription_periods order by provider, source, ends_on nulls last`;
  const byAccount = new Map<string, SubscriptionPeriod[]>();
  for (const r of rows) {
    const key = `${r.provider}\0${r.source}`;
    let periods = byAccount.get(key);
    if (!periods) byAccount.set(key, (periods = []));
    const startMs = Date.parse(String(r.starts_on));
    periods.push(
      r.ends_on === null
        ? { startMs, endMs: null }
        : {
            startMs,
            endMs: Date.parse(String(r.ends_on)),
            plan: r.plan ? String(r.plan) : null,
            monthlyCostUsd: numOrNull(r.monthly_cost_usd),
            billingDay: numOrNull(r.billing_day),
          },
    );
  }
  return byAccount;
}

/** Caller holds the subscription row lock. A corrected start must not rewrite a previous paid period. */
export async function setPeriodStart(
  tx: Db,
  provider: string,
  source: string,
  date: string,
  cancelledAt?: string | null,
) {
  const start = parseIsoDate(date);
  if (start > new Date().toISOString().slice(0, 10)) throw new UsageError("Paid start cannot be in the future");
  if (cancelledAt && start > cancelledAt.slice(0, 10)) throw new UsageError("Paid start cannot follow cancellation");
  const [row] = await tx<{ last_end: string | null }[]>`
    select max(ends_on)::text as last_end from subscription_periods
    where provider = ${provider} and source = ${source}`;
  if (row?.last_end && start < row.last_end) {
    throw new UsageError(`Subscription cannot restart before the previous period ends on ${row.last_end}`);
  }
  await tx`
    insert into subscription_periods (provider, source, starts_on)
    values (${provider}, ${source}, ${start}::date)
    on conflict (provider, source, ends_on) do update set starts_on = excluded.starts_on, updated_at = now()`;
}
