import type { AdminTargetRange, RotationBudget, RotationBudgetEstimate } from "../shared/api.ts";
import type { PlanAccountInput, ResubscribeWindow } from "./subscription-plan.ts";
import { type AccountSummary, billingCycleFor } from "./subscriptions.ts";

const DAY = 86_400_000;
const cents = (amount: number) => Math.round(amount * 100);
function monthOf(ms: number) {
  const date = new Date(ms);
  return date.getUTCFullYear() * 12 + date.getUTCMonth();
}
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

// Reconstruct charges from paid periods, including closed terms at their original price.
// The first partial month earns one allowance. A new month unlocks another allowance.
// Never borrow from later months or spend more than 12 allowances in any 12 months.
function spendingLimit(budget: RotationBudget, today: number, end: number, history: readonly AccountSummary[]) {
  const since = budget.startsOn ? Date.parse(budget.startsOn) : today;
  const first = monthOf(since);
  const now = monthOf(today);
  const last = monthOf(end);
  const spent = new Map<number, number>();
  const start = Math.max(since, Date.UTC(new Date(today).getUTCFullYear(), new Date(today).getUTCMonth() - 11, 1));
  function count(startMs: number, endMs: number, billingDay: number | null, cost: number | null) {
    if (!cost || endMs <= start) return;
    // Count the purchase on its paid-from date, then the following renewal boundaries.
    let due = Math.max(startMs, billingCycleFor(start, billingDay).startMs);
    for (; due <= today && due < endMs; due = billingCycleFor(due, billingDay).endMs) {
      if (due >= start) spent.set(monthOf(due), (spent.get(monthOf(due)) ?? 0) + cents(cost));
    }
  }
  for (const account of history) {
    for (const p of account.periods ?? []) {
      if (p.endMs !== null) count(p.startMs, p.endMs, p.billingDay, p.monthlyCostUsd);
    }
    if (!account.historyOnly) {
      // Legacy subscriptions can predate all observations. Count their known
      // renewal boundaries without inventing a paid start on activation day.
      count(
        account.startsOn ? Date.parse(account.startsOn) : billingCycleFor(start, account.billingDay).startMs,
        account.endsAt ? Date.parse(account.endsAt) : Infinity,
        account.billingDay,
        account.monthlyCostUsd,
      );
    }
  }
  const available = new Map<number, number>();
  for (let m = now; m <= last; m++) {
    let balance = 0;
    for (let k = Math.max(first, m - 11); k <= m; k++) balance += cents(budget.monthlyUsd) - (spent.get(k) ?? 0);
    available.set(m, balance);
  }
  return {
    availableUsd: available.get(now)! / 100,
    // A replacement can start before an already-reserved purchase. Protect both.
    reserve(date: number, cost: number) {
      if (date < since || cents(cost) <= 0) return false;
      const from = monthOf(date);
      const through = Math.min(last, from + 11);
      const amount = cents(cost);
      for (let m = from; m <= through; m++) if (available.get(m)! < amount) return false;
      for (let m = from; m <= through; m++) available.set(m, available.get(m)! - amount);
      return true;
    },
  };
}

interface Purchase {
  account: PlanAccountInput;
  window: ResubscribeWindow;
  start: number;
  end: number;
}

interface BudgetSlot {
  account: PlanAccountInput;
  /** Exclusive end of paid coverage. Lapsed accounts are available immediately. */
  paidUntil: number | null;
}

/**
 * Reserve replacement windows for uncovered days first. A five-reset window can
 * be several weeks *before* the shortage (especially across a 28-day February).
 * Never add a whole second subscription just because the Max column allows it.
 */
export function planRotationBudget(opts: {
  slots: BudgetSlot[];
  target: AdminTargetRange;
  budget: RotationBudget;
  nowMs: number;
  horizonDays: number;
  history: readonly AccountSummary[];
  demand: number | null;
  windowFor: (account: PlanAccountInput, start: number) => ResubscribeWindow | null;
}): { purchases: Purchase[]; estimate: RotationBudgetEstimate } {
  const { slots, target, budget, nowMs, horizonDays, history } = opts;
  const today = Math.floor(nowMs / DAY) * DAY;
  const date = (i: number) => today + i * DAY;
  // Use a common planning horizon for board, CLI and card forecasts. The extra
  // month lets us see shortages just beyond the last displayed day.
  const year = Math.max(366, horizonDays + 1);
  const horizon = year + 31;
  const paid = new Int32Array(horizon + 32);
  const starts: Purchase[][] = Array.from({ length: horizon + 1 }, () => []);
  for (const { account, paidUntil } of slots) {
    const firstFreeDay = paidUntil === null ? 0 : Math.max(0, Math.ceil((paidUntil - today) / DAY));
    for (let i = 0; i < Math.min(firstFreeDay, paid.length); i++) paid[i]!++;
    for (let i = firstFreeDay; i <= horizon; i++) {
      const w = opts.windowFor(account, Math.max(nowMs, date(i)));
      if (w?.months !== 1 || w.resetCount !== 5 || w.lastResetUsableFrac < 0.98) continue;
      starts[i]!.push({ account, window: w, start: i, end: i + w.days });
    }
  }
  for (const choices of starts) {
    choices.sort(
      (a, b) =>
        a.account.monthlyCostUsd - b.account.monthlyCostUsd ||
        b.window.lastResetRunwayHours - a.window.lastResetRunwayHours ||
        a.account.source.localeCompare(b.account.source),
    );
  }

  function coverage(active: Int32Array, days: number) {
    let gap = 0;
    let end = 0;
    let longestGapDays = 0;
    let overlapDays = 0;
    let shortfallDays = 0;
    let daysOverLimit = 0;
    let firstBreach: string | null = null;
    for (let day = 0; day < days; day++) {
      if (active[day]! > target.min) overlapDays++;
      if (active[day]! >= target.min) {
        gap = 0;
        continue;
      }
      shortfallDays++;
      if (++gap > longestGapDays) {
        longestGapDays = gap;
        end = day;
      }
      if (gap > budget.maxGapDays) {
        daysOverLimit++;
        firstBreach ??= iso(date(day));
      }
    }
    return {
      summary: { days, overlapDays, shortfallDays, longestGapDays, firstBreach },
      daysOverLimit,
      worstGap: { from: end - longestGapDays + 1, to: end },
    };
  }

  function schedule(priority?: { from: number; to: number }) {
    const purchases: Purchase[] = [];
    const funds = spendingLimit(budget, today, date(horizon), history);
    const active = paid.slice();

    function book(start: number, needed: number, ceiling: number) {
      for (const candidate of starts[start]!) {
        const { account, end } = candidate;
        if (end <= needed) continue;
        if (purchases.some((p) => p.account === account && p.start < end && p.end > start)) continue;
        if (active.subarray(start, end).some((n) => n >= ceiling)) continue;
        if (!funds.reserve(date(start), account.monthlyCostUsd)) continue;
        purchases.push(candidate);
        for (let i = start; i < end; i++) active[i]!++;
        return true;
      }
      return false;
    }

    function fill(start: number, day: number) {
      while (active[day]! < target.min) {
        if (!book(start, day, target.max)) break;
      }
    }

    if (priority) {
      for (let day = priority.to; day >= priority.from; day--) {
        for (let i = day; i >= Math.max(0, day - 30) && active[day]! < target.min; i--) fill(i, day);
      }
    }

    let gap = 0;
    for (let day = 0; day <= horizon; day++) {
      gap = active[day]! < target.min ? gap + 1 : 0;
      if (gap <= budget.maxGapDays) continue;
      // Prefer the start of the gap, then a tolerated late start. Only overlap
      // paid coverage if waiting would leave a longer gap.
      const due = day - budget.maxGapDays;
      for (let i = due; i <= day && active[day]! < target.min; i++) {
        fill(i, day);
      }
      for (let i = due - 1; i >= Math.max(0, day - 30) && active[day]! < target.min; i--) {
        fill(i, day);
      }
      if (active[day]! >= target.min) gap = 0;
    }

    return { active, funds, purchases, book, ...coverage(active, year) };
  }

  // When several slots expire together, early purchases can block the only
  // viable overlap before February. Try reserving the worst gap first. Require
  // a shorter gap without sacrificing coverage in the upcoming billing cycle.
  let plan = schedule();
  if (plan.daysOverLimit && target.min > 1) {
    const alternative = schedule(plan.worstGap);
    if (
      alternative.summary.longestGapDays < plan.summary.longestGapDays &&
      alternative.daysOverLimit <= plan.daysOverLimit &&
      alternative.active.subarray(0, 31).every((n, i) => n >= Math.min(target.min, plan.active[i]!))
    ) {
      plan = alternative;
    }
  }
  const { active, funds, purchases, book } = plan;

  // Credit baseline coverage and overlaps before buying any extra capacity.
  // Only a full five weeks of additional measured usage justifies another term.
  const daysPerTerm = 365.2425 / 12;
  const demand = Math.min(target.max, ((opts.demand ?? 0) * daysPerTerm) / (7 * 5));
  if (demand > target.min) {
    const covered = active.subarray(0, year).reduce((sum, n) => sum + Math.max(n, target.min), 0);
    let extras = Math.floor((year * demand - covered) / daysPerTerm);
    for (let day = 0; day < year && extras > 0; day++) {
      while (extras > 0 && active[day]! < demand && book(day, day, Math.ceil(demand))) extras--;
    }
  }

  // Keep future reservations for immediate keep/cancel decisions, even if
  // the renewal is beyond this particular view's last displayed day.
  purchases.sort((a, b) => a.window.startMs - b.window.startMs);
  const plannedUsd =
    purchases.filter((p) => p.start <= horizonDays).reduce((sum, p) => sum + cents(p.account.monthlyCostUsd), 0) / 100;
  return {
    purchases,
    estimate: { ...coverage(active, horizonDays + 1).summary, availableUsd: funds.availableUsd, plannedUsd },
  };
}
