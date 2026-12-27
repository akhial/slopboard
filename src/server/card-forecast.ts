import type { AdminCardForecast, AdminSubscription, AdminTargetMap } from "../shared/api.ts";
import type { Db } from "./db.ts";
import {
  addOneBillingMonthUtc,
  buildSubscriptionPlans,
  isoDateUtc,
  resolveProviderTarget,
} from "./subscription-plan.ts";
import { type AccountSummary, billingCycleFor, type SubscriptionInputs } from "./subscriptions.ts";

const DAY_MS = 86_400_000;

/** Remaining charges this UTC month and three full calendar months after it. */
export async function buildCardForecast(
  sql: Db,
  inputs: SubscriptionInputs,
  subscriptions: readonly AdminSubscription[],
  targets: AdminTargetMap,
  nowMs: number,
  paidHistory?: readonly AccountSummary[],
): Promise<AdminCardForecast> {
  const now = new Date(nowMs);
  const monthStart = (offset: number) => Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1);
  const end = monthStart(4);
  const months: AdminCardForecast["months"] = Array.from({ length: 4 }, (_, i) => ({
    month: isoDateUtc(monthStart(i)).slice(0, 7),
    charges: [],
  }));
  const budgets: NonNullable<AdminCardForecast["budgets"]> = {};
  const shortfalls: AdminCardForecast["shortfalls"] = [];
  const add = (sub: AdminSubscription, date: string, kind: "renewal" | "resubscribe") => {
    if (!sub.monthlyCostUsd) return;
    const month = months.find((m) => date.startsWith(m.month));
    month?.charges.push({
      provider: sub.provider,
      source: sub.source,
      paymentCardId: sub.paymentCardId,
      amountUsd: sub.monthlyCostUsd,
      date,
      kind,
    });
  };

  // Plan once per provider across all cards, including unassigned slots.
  const byProvider = Map.groupBy(subscriptions, (s) => s.provider.toLowerCase());
  const plans = Object.keys(targets).length
    ? await buildSubscriptionPlans(sql, {
        provider: "all",
        nowMs,
        horizonDays: Math.ceil((end - nowMs) / DAY_MS) - 1,
        target: targets,
        forecast: { inputs, subscriptions },
        paidHistory,
      })
    : [];
  for (const [provider, accounts] of byProvider) {
    const target = resolveProviderTarget(targets, provider);
    if (target) {
      const plan = plans.find((p) => p.provider === provider);
      const projected = plan?.minActive ?? 0;
      if (plan?.budget) budgets[provider] = plan.budget;
      if (projected < target.min && (!plan?.budget || plan.budget.firstBreach))
        shortfalls.push({ provider, min: target.min, projected });
      const bySource = new Map(accounts.map((s) => [s.source, s]));
      for (const charge of plan?.charges ?? []) {
        const sub = bySource.get(charge.source);
        if (sub) add(sub, charge.date, charge.kind);
      }
      continue;
    }

    // No target means no rotation. Today's UTC billing boundary has already passed.
    for (const sub of accounts) {
      if (sub.cancelledAt || sub.endsAt) continue;
      const day = sub.billingDay ?? 1;
      for (let due = billingCycleFor(nowMs, day).endMs; due < end; due = addOneBillingMonthUtc(due, day)) {
        add(sub, isoDateUtc(due), "renewal");
      }
    }
  }
  for (const month of months) month.charges.sort((a, b) => a.date.localeCompare(b.date));
  return { months, shortfalls, ...(Object.keys(budgets).length ? { budgets } : {}) };
}
