// Subscription cancel & rotation planner.
//
// Evaluates every account's fixed weekly quota reset phase against its monthly
// billing cycle boundaries to minimize cost-per-weekly-quota-reset:
//
//   - Identifies 5-reset billing cycles (~$40/reset on $200/mo plans) vs 4-reset
//     cycles ($50/reset) and steady-state continuous renewal ($46.00/reset).
//   - Uses each provider's empirical 21-day hourly burn curve to discount tight
//     end-of-cycle runways (so 12h/17h cliffs are valued realistically).
//   - Plans full slot rotation across a target active range (e.g. 5–6 of 8):
//     when to cancel active accounts on 5-reset exits and the optimal date to
//     resubscribe lapsed slots to re-anchor onto fresh 5-reset cycles while
//     avoiding 28-day February traps and keeping weekly resets well-staggered.

import {
  type AdminSubscription,
  type AdminTargetRange,
  type BurnSprintAlert,
  formatUsageMultiplier,
  type RotationBudgetEstimate,
  canUncancel as providerCanUncancel,
  recommendedSlotsForTarget,
  resetsOnResubscribe as providerResetsOnResubscribe,
  type SubscriptionReminder,
} from "../shared/api.ts";
import { type Db, num, numOrNull } from "./db.ts";
import { currentPoolBurnRates, defaultPlanWeights, type PoolAccountInput } from "./pools.ts";
import { planRotationBudget } from "./rotation-budget.ts";
import {
  type AccountSummary,
  type BillingCycle,
  billingCycleFor,
  canonicalPlan,
  defaultPlanMonthlyCost,
  extractTierSegments,
  filterGlitchSamples,
  listSubscriptions,
  loadSubscriptionInputs,
  type QuotaPoint,
  resolveEffectiveBillingDay,
  resolveEffectivePlanOverride,
  type SubscriptionInputs,
  subscriptionEndsAtMs,
} from "./subscriptions.ts";
import {
  averageUsageMultiplierOver,
  endingUsagePromosFor,
  loadUsageMultipliers,
  usageMultiplierAt,
  type UsageMultiplierWindow,
} from "./usage-multipliers.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const FIVE_HOUR_MS = 5 * HOUR_MS;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const STEADY_WEEKS_PER_MONTH = 365.2425 / 12 / 7;
const BURN_LOOKBACK_DAYS = 21;
const FALLBACK_BURN_PCT_PER_HOUR = 4.0;
/** Practical upper bound on how fast a single account can burn weekly quota (%/h). */
const MAX_SINGLE_ACCOUNT_BURN_PCT_PER_HOUR = 25;
/** Matches the board's pool query window so the live burn equals "Burn · last hour". */
const POOL_SAMPLE_LOOKBACK_MS = 14 * DAY_MS;
const MIN_EMPIRICAL_HOURS = 48;
/** Snap observed `reset_at` jitter (±1s) to nearest 5 minutes for clean phase math. */
const RESET_SNAP_MS = 5 * MINUTE_MS;
/** Minimum runway (hours) to consider a full-day resubscribe date clean without same-day clock timing. */
const CLEAN_FULL_DAY_USABLE = 0.98;
/** Minimum drain fraction required to treat a 5-reset window as genuinely better than a 4-reset month. */
const MIN_FIVE_RESET_USABLE = 0.5;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export type AccountState = "active" | "cancelling" | "lapsed";

export type ImmediateAction = "cancel" | "keep-cancelled" | "uncancel" | "keep" | "resubscribe" | "stay-lapsed";

export interface PlanAccountInput {
  provider: string;
  source: string;
  plan: string | null;
  monthlyCostUsd: number;
  billingDay: number;
  billingDayInferred: boolean;
  /** Exact UTC time-of-day (ms since 00:00Z) when inferred from an upgrade, if known. */
  upgradeTimeOfDayMs: number | null;
  cancelledAtMs: number | null;
  endsAtMs: number | null;
  /** Snapped UTC timestamp of any observed weekly reset (defines weekday + UTC time phase). */
  resetAnchorMs: number | null;
  latestUsedPct: number | null;
  latestSampleMs: number | null;
  /** Share of weekly quota (0..100%) one full 5-hour window allows, when currently 5h-limited. */
  fiveHourSharePct?: number | null;
  /** Latest observed 5-hour window usage (0..100%) when currently 5h-limited. */
  latestFiveHourUsedPct?: number | null;
  /** Latest observed 5-hour window reset timestamp (ms) when currently 5h-limited. */
  latestFiveHourResetAtMs?: number | null;
  /**
   * Provider pool's last-hour burn in this account's own weekly-quota %/h (the board's
   * "Burn · last hour"), or null when unknown. Active burn sprints measure "normal" with it.
   */
  currentBurnPctPerHour?: number | null;
}

export interface DrainCurve {
  source: "empirical" | "fallback";
  lookbackDays: number;
  avgPctPerHour: number;
  avgWeeklyDemand: number | null;
  /** Empirical total tokens consumed per 100% weekly quota, or null when unavailable. */
  tokensPerQuotaWeek: number | null;
  /** Expected usable fraction (0..1) of a fresh 100% weekly quota given `runwayHours`. */
  usableFraction: (runwayHours: number) => number;
}

export interface CycleEval {
  cycle: BillingCycle;
  resets: number[];
  resetCount: number;
  lastResetRunwayHours: number;
  lastResetUsableFrac: number;
  effectiveResets: number;
  exitCostPerReset: number;
  realAnchorRunwayHours: number | null;
}

export interface MarginalEval {
  extraMonths: number;
  endDate: string;
  endMs: number;
  extraCostUsd: number;
  extraUsableResets: number;
  costPerReset: number;
  finalCycleResets: number;
  finalRunwayHours: number;
}

export interface ResubscribeWindow {
  startDate: string;
  startMs: number;
  /** Non-null when resubscribing on the reset day before the reset hour is required/recommended. */
  beforeResetLabel: string | null;
  endDate: string;
  endMs: number;
  /** Number of paid monthly cycles (1 normally; 2 when bridging a 28-day February for 9 resets). */
  months: number;
  days: number;
  resets: number[];
  resetCount: number;
  lastResetRunwayHours: number;
  lastResetUsableFrac: number;
  effectiveResets: number;
  costPerReset: number;
  missedWeeklyResets: number;
}

export interface AccountRecommendation {
  source: string;
  plan: string | null;
  monthlyCostUsd: number;
  billingDay: number;
  billingDayInferred: boolean;
  upgradeTimeOfDayMs: number | null;
  state: AccountState;
  resetLabel: string;
  resetPhaseHours: number | null;
  endsDate: string | null;
  currentCycle: CycleEval | null;
  nextCycle: CycleEval | null;
  marginal1: MarginalEval | null;
  marginal2: MarginalEval | null;
  nextResubscribe: ResubscribeWindow | null;
  action: ImmediateAction;
  reason: string;
  /** Real-anchor cutoff caveat when Stripe renewal hour is later than Slopboard's 00:00Z cutoff. */
  cutoffNote: string | null;
}

export interface ScheduledStep {
  date: string;
  tsMs: number;
  kind: "cancel" | "resubscribe" | "expires" | "uncancel";
  source: string;
  cycleLabel: string;
  resetCount: number | null;
  runwayHours: number | null;
  costPerReset: number | null;
  activeAfter: number;
  note: string;
}

export interface StaggerSummary {
  /** Unique reset weekday+hour labels in Mon..Sun order. */
  slots: string[];
  /** Largest gap (hours) between consecutive weekly resets across the 168h week. */
  maxGapHours: number | null;
}

export interface BurnSprint {
  source: string;
  startIso: string;
  startMs: number;
  endIso: string;
  endMs: number;
  kind: "expiry-cliff" | "reset-overflow" | "promo-end";
  promoMultiplier: number | null;
  /** Weekly quota percentage to burn during this window (0..100 per account; may exceed 100 for pool-wide promo sprints). */
  quotaPct: number;
  runwayHours: number;
  requiredPctPerHour: number;
  /** Burn rate behind `expectedNormalPct`: last-hour pool burn for active sprints, else the 21-day average. */
  normalPctPerHour: number;
  paceMultiplier: number;
  expectedNormalPct: number;
  backlogPct: number;
  requiredTokens: number | null;
  requiredTokensPerHour: number | null;
  backlogTokens: number | null;
  atRiskUsd: number;
  sessionCapPctPerHour: number | null;
  maxBurnablePct: number | null;
  lostPct: number;
  lostTokens: number | null;
  lostUsd: number;
  realAnchorRunwayHours: number | null;
  severity: "high" | "medium";
  note: string;
}

export interface ProviderPlan {
  provider: string;
  nowIso: string;
  horizonDays: number;
  totalSlots: number;
  currentActive: number;
  targetMin: number;
  targetMax: number;
  steadyCostPerReset: number;
  drainCurve: {
    source: "empirical" | "fallback";
    lookbackDays: number;
    avgPctPerHour: number;
    avgWeeklyDemand: number | null;
    tokensPerQuotaWeek: number | null;
  };
  accounts: AccountRecommendation[];
  schedule: ScheduledStep[];
  /** Cash due on cycle starts, excluding the already-paid current term. */
  charges: { source: string; date: string; kind: "renewal" | "resubscribe" }[];
  minActive: number;
  budget?: RotationBudgetEstimate;
  /** Upcoming tight-runway windows where normal burn won't drain 100% without extra backlog load. */
  burnSprints: BurnSprint[];
  /** Projected blended $/reset across cycles completed/started during the horizon. */
  plannedCostPerReset: number | null;
  plannedCyclesCount: number;
  plannedFiveResetCycles: number;
  staggerNow: StaggerSummary;
  staggerTarget: StaggerSummary;
  warnings: string[];
}

export type TargetRange = AdminTargetRange;

/** Optional per-provider target map (key `"*"` applies as default to all providers). */
export type SubscriptionTargets = Record<string, TargetRange>;

export interface PlanOptions {
  paidHistory?: readonly AccountSummary[];
  /** Model recorded subscriptions without undoing cancellations or inferring lapse from idle quota. */
  billingForecast?: boolean;
  nowMs?: number;
  target?: TargetRange | null;
  horizonDays?: number;
  usageMultipliers?: readonly UsageMultiplierWindow[];
}

// ------------------------------------------------------------ time & calendar math

function toMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  return Date.parse(String(value));
}

function toMsOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const ms = toMs(value);
  return Number.isFinite(ms) ? ms : null;
}

function daysInUtcMonth(year: number, monthIndex: number): number {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

export function isoDateUtc(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 10);
}

export function snapResetMs(tsMs: number): number {
  return Math.round(tsMs / RESET_SNAP_MS) * RESET_SNAP_MS;
}

export function formatResetPhase(resetAnchorMs: number | null): string {
  if (resetAnchorMs === null) return "-";
  const d = new Date(resetAnchorMs);
  const dow = WEEKDAYS[d.getUTCDay()]!;
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = d.getUTCMinutes();
  return mm === 0 ? `${dow} ${hh}:00Z` : `${dow} ${hh}:${String(mm).padStart(2, "0")}Z`;
}

/** Hours since Monday 00:00 UTC in `[0, 168)` for weekly stagger calculations. */
export function resetPhaseHoursFromMonday(resetAnchorMs: number | null): number | null {
  if (resetAnchorMs === null) return null;
  const d = new Date(resetAnchorMs);
  const monDow = (d.getUTCDay() + 6) % 7;
  return monDow * 24 + d.getUTCHours() + d.getUTCMinutes() / 60;
}

/** Adds one calendar month from a UTC midnight anchor (clamping 29–31 to month end). */
export function addOneBillingMonthUtc(startMs: number, billingDay?: number): number {
  const d = new Date(startMs);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const day = billingDay ?? d.getUTCDate();
  const nextY = m === 11 ? y + 1 : y;
  const nextM = m === 11 ? 0 : m + 1;
  const clamped = Math.min(day, daysInUtcMonth(nextY, nextM));
  return Date.UTC(nextY, nextM, clamped, 0, 0, 0, 0);
}

/** Lists all weekly resets aligned with `resetAnchorMs` inside `[startMs, endMs)`. */
export function resetsInRange(startMs: number, endMs: number, resetAnchorMs: number): number[] {
  if (endMs <= startMs) return [];
  const snapped = snapResetMs(resetAnchorMs);
  const offset = Math.floor((startMs - snapped) / WEEK_MS);
  let r = snapped + offset * WEEK_MS;
  while (r < startMs) r += WEEK_MS;
  while (r - WEEK_MS >= startMs) r -= WEEK_MS;
  const out: number[] = [];
  while (r < endMs) {
    out.push(r);
    r += WEEK_MS;
  }
  return out;
}

export function computeStagger(phaseHours: readonly number[], labels: readonly string[]): StaggerSummary {
  const pairs = phaseHours
    .map((h, i) => ({ h, label: labels[i] ?? "" }))
    .filter((p) => Number.isFinite(p.h))
    .sort((a, b) => a.h - b.h);
  if (pairs.length === 0) return { slots: [], maxGapHours: null };
  if (pairs.length === 1) return { slots: [pairs[0]!.label], maxGapHours: 168 };
  let maxGap = 0;
  for (let i = 0; i < pairs.length; i++) {
    const cur = pairs[i]!.h;
    const nxt = pairs[(i + 1) % pairs.length]!.h;
    const gap = (nxt - cur + 168) % 168;
    if (gap > maxGap) maxGap = gap;
  }
  return {
    slots: pairs.map((p) => p.label),
    maxGapHours: maxGap === 0 ? 168 : Math.round(maxGap),
  };
}

// ------------------------------------------------------------ empirical drain curve

/**
 * Builds an empirical expected-drain curve `E[min(100, burn over h hours)] / 100`
 * from a contiguous hourly burn series (in % of one weekly quota per hour).
 */
export function buildDrainCurve(
  hourlyBurnPct: readonly number[],
  lookbackDays = BURN_LOOKBACK_DAYS,
  tokensPerQuotaWeek: number | null = null,
): DrainCurve {
  const validTpqw =
    tokensPerQuotaWeek !== null && Number.isFinite(tokensPerQuotaWeek) && tokensPerQuotaWeek > 0
      ? tokensPerQuotaWeek
      : null;
  const n = hourlyBurnPct.length;
  const totalPct = hourlyBurnPct.reduce((s, v) => s + Math.max(0, v), 0);
  if (n < MIN_EMPIRICAL_HOURS || totalPct <= 0) {
    return {
      source: "fallback",
      lookbackDays,
      avgPctPerHour: FALLBACK_BURN_PCT_PER_HOUR,
      avgWeeklyDemand: null,
      tokensPerQuotaWeek: validTpqw,
      usableFraction: (hours: number) => {
        if (hours <= 0) return 0;
        return Math.min(1, (hours * FALLBACK_BURN_PCT_PER_HOUR) / 100);
      },
    };
  }

  // Prefix sums for O(n) rolling window sums at any integer horizon h.
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    prefix[i + 1] = prefix[i]! + Math.max(0, hourlyBurnPct[i]!);
  }

  const maxH = Math.min(168, n);
  const table = new Float64Array(maxH + 1);
  table[0] = 0;
  for (let h = 1; h <= maxH; h++) {
    const count = n - h + 1;
    let sum = 0;
    for (let i = 0; i < count; i++) {
      const burned = prefix[i + h]! - prefix[i]!;
      sum += burned >= 100 ? 100 : burned;
    }
    table[h] = sum / count / 100;
  }

  const avgPctPerHour = totalPct / n;
  const avgWeeklyDemand = (avgPctPerHour * 168) / 100;

  return {
    source: "empirical",
    lookbackDays,
    avgPctPerHour,
    avgWeeklyDemand,
    tokensPerQuotaWeek: validTpqw,
    usableFraction: (hours: number) => {
      if (hours <= 0) return 0;
      if (hours >= maxH) return table[maxH]!;
      const lo = Math.floor(hours);
      const hi = Math.ceil(hours);
      if (lo === hi) return table[lo]!;
      const t = hours - lo;
      return table[lo]! + (table[hi]! - table[lo]!) * t;
    },
  };
}

// ------------------------------------------------------------ cycle & resubscribe math

/**
 * Maximum weekly quota percentage (0..100) physically burnable within `runwayMs`
 * given an optional 5-hour session cap and a maximum single-account burn rate (%/h).
 *
 * Each 5-hour window is bounded by both `share` and the time available in that
 * window (`windowHours * maxPctPerHour`), so a 5-minute runway cannot claim a
 * full 5-hour window (or a full weekly quota) at an impossible burn rate.
 */
function maxBurnablePctForRunway(runwayMs: number, share: number | null, maxPctPerHour: number): number {
  if (runwayMs <= 0) return 0;
  const runwayHours = runwayMs / HOUR_MS;
  if (share === null || !Number.isFinite(share) || share <= 0) {
    return Math.min(100, runwayHours * maxPctPerHour);
  }
  const fullWindows = Math.floor(runwayMs / FIVE_HOUR_MS);
  const remHours = (runwayMs - fullWindows * FIVE_HOUR_MS) / HOUR_MS;
  const perFullWindow = Math.min(share, 5 * maxPctPerHour);
  const partialWindow = remHours > 0 ? Math.min(share, remHours * maxPctPerHour) : 0;
  return Math.min(100, fullWindows * perFullWindow + partialWindow);
}

/**
 * Maximum fraction (0..1) of a fresh 100% weekly quota that is physically
 * burnable within `runwayMs` given an optional 5-hour session cap.
 *
 * Each 5-hour window (`fiveHourSharePct`% of weekly quota) is also bounded by
 * `MAX_SINGLE_ACCOUNT_BURN_PCT_PER_HOUR` so very short runways cannot assume
 * instantaneous burn (e.g. 12h with 25%/window fits 3 windows = 75%, while 5m
 * fits only ~2%).
 */
export function maxBurnableFraction(runwayMs: number, fiveHourSharePct?: number | null): number {
  const share =
    fiveHourSharePct !== null &&
    fiveHourSharePct !== undefined &&
    Number.isFinite(fiveHourSharePct) &&
    fiveHourSharePct > 0
      ? fiveHourSharePct
      : null;
  return maxBurnablePctForRunway(runwayMs, share, MAX_SINGLE_ACCOUNT_BURN_PCT_PER_HOUR) / 100;
}

export function evaluateCycle(
  cycle: BillingCycle,
  resetAnchorMs: number,
  monthlyCostUsd: number,
  _drainCurve: DrainCurve,
  upgradeTimeOfDayMs: number | null = null,
  fiveHourSharePct: number | null = null,
  current?: { nowMs: number; account: PlanAccountInput },
): CycleEval {
  const resets = resetsInRange(cycle.startMs, cycle.endMs, resetAnchorMs);
  const resetCount = resets.length;
  const lastReset = resets[resets.length - 1];
  const lastResetRunwayMs = lastReset !== undefined ? cycle.endMs - lastReset : 0;
  const lastResetRunwayHours = lastResetRunwayMs / HOUR_MS;
  let lastResetUsableFrac = maxBurnableFraction(lastResetRunwayMs, fiveHourSharePct);
  if (current && lastReset !== undefined && current.nowMs >= lastReset && current.nowMs < cycle.endMs) {
    // Quota already consumed counts toward this reset. Only the remainder can be lost.
    const { account, nowMs } = current;
    const cap = computeFiveHourBurnCap({
      quotaPct: 100 - (account.latestUsedPct ?? 0),
      startMs: nowMs,
      endMs: cycle.endMs,
      nowMs,
      fiveHourSharePct,
      latestFiveHourUsedPct: account.latestFiveHourUsedPct,
      latestFiveHourResetAtMs: account.latestFiveHourResetAtMs,
      currentBurnPctPerHour: account.currentBurnPctPerHour,
    });
    lastResetUsableFrac = (100 - cap.lostPct) / 100;
  }
  const effectiveResets = resetCount > 0 ? resetCount - 1 + lastResetUsableFrac : 0;
  const exitCostPerReset = effectiveResets > 0 ? monthlyCostUsd / effectiveResets : Infinity;
  const realAnchorRunwayHours =
    upgradeTimeOfDayMs !== null && upgradeTimeOfDayMs > 0 && lastReset !== undefined
      ? (cycle.endMs + upgradeTimeOfDayMs - lastReset) / HOUR_MS
      : null;

  return {
    cycle,
    resets,
    resetCount,
    lastResetRunwayHours,
    lastResetUsableFrac,
    effectiveResets,
    exitCostPerReset,
    realAnchorRunwayHours,
  };
}

function nextCycleOf(cycle: BillingCycle, billingDay: number): BillingCycle {
  return billingCycleFor(cycle.endMs, billingDay);
}

function evaluateMarginal(c0: CycleEval, extraCycles: readonly CycleEval[], monthlyCostUsd: number): MarginalEval {
  const extraMonths = extraCycles.length;
  const last = extraCycles[extraMonths - 1]!;
  // Rescuing the unburned tail of c0's final reset + all intermediate full resets + final cycle's usable resets.
  const rescuedFromC0 = c0.resetCount > 0 ? 1 - c0.lastResetUsableFrac : 0;
  let middleResets = 0;
  for (let i = 0; i < extraMonths - 1; i++) {
    middleResets += extraCycles[i]!.resetCount;
  }
  const extraUsableResets = rescuedFromC0 + middleResets + last.effectiveResets;
  const extraCostUsd = extraMonths * monthlyCostUsd;
  return {
    extraMonths,
    endDate: isoDateUtc(last.cycle.endMs),
    endMs: last.cycle.endMs,
    extraCostUsd,
    extraUsableResets,
    costPerReset: extraUsableResets > 0 ? extraCostUsd / extraUsableResets : Infinity,
    finalCycleResets: last.resetCount,
    finalRunwayHours: last.lastResetRunwayHours,
  };
}

/**
 * Finds the best UTC resubscribe date starting on or after `availableFromMs`
 * that re-anchors a lapsed slot onto a 5-reset (~$40/reset) 1-month cycle.
 *
 * Prefers full-day candidates (`any time on YYYY-MM-DD`) whenever they achieve
 * near-100% drain (`>= 98%`) on the 5th reset; falls back to a pre-reset clock
 * window (`before Wed 07:00Z`) when a 30-day month needs same-day timing.
 */
export function findBestResubscribeWindow(
  availableFromMs: number,
  resetAnchorMs: number | null,
  monthlyCostUsd: number,
  drainCurve: DrainCurve,
  searchDays = 40,
  opts: {
    allowTwoMonthBridge?: boolean;
    fiveHourSharePct?: number | null;
    /** Provider starts a fresh 7-day cadence on resubscribe (e.g. Antigravity) rather than keeping a fixed phase. */
    resetsOnResubscribe?: boolean;
    /** Active weekly reset phases (hours from Monday 00:00Z) to stagger against when phase is floating. */
    preferredStaggerAgainst?: readonly number[];
  } = {},
): ResubscribeWindow | null {
  const floating = opts.resetsOnResubscribe === true;
  if (!floating && resetAnchorMs === null) return null;

  const floorDayMs = Date.UTC(
    new Date(availableFromMs).getUTCFullYear(),
    new Date(availableFromMs).getUTCMonth(),
    new Date(availableFromMs).getUTCDate(),
    0,
    0,
    0,
    0,
  );

  interface Candidate extends ResubscribeWindow {
    isFullDay: boolean;
    passiveUsable: number;
  }

  const candidates: Candidate[] = [];
  const pushCandidate = (
    dayStart: number,
    startMs: number,
    resetScanStartMs: number,
    months: number,
    isFullDay: boolean,
    beforeResetLabel: string | null,
  ) => {
    const anchorDay = new Date(dayStart).getUTCDate();
    let endMs = dayStart;
    for (let m = 0; m < months; m++) {
      endMs = addOneBillingMonthUtc(endMs, anchorDay);
    }
    const days = Math.round((endMs - dayStart) / DAY_MS);
    // Round floating anchors up to the 5-minute snap grid so `resetsInRange`
    // cannot snap the initial reset earlier than `startMs` and drop it.
    const effectiveAnchorMs = floating ? Math.ceil(startMs / RESET_SNAP_MS) * RESET_SNAP_MS : resetAnchorMs!;
    const resets = resetsInRange(resetScanStartMs, endMs, effectiveAnchorMs);
    if (resets.length === 0) return;
    const lastReset = resets[resets.length - 1]!;
    const runwayMs = endMs - lastReset;
    const runwayH = runwayMs / HOUR_MS;
    // Match `evaluateCycle`: cost-per-reset reflects physical 5h-cap achievability,
    // while `passiveUsable` (21d idle burn curve) still ranks comfortable runways first.
    const burnable = maxBurnableFraction(runwayMs, opts.fiveHourSharePct);
    const passiveUsable = Math.min(drainCurve.usableFraction(runwayH), burnable);
    const effectiveResets = resets.length - 1 + burnable;
    const totalCost = months * monthlyCostUsd;
    const costPerReset = effectiveResets > 0 ? totalCost / effectiveResets : Infinity;
    const missed = floating
      ? Math.max(0, Math.floor((startMs - availableFromMs) / WEEK_MS))
      : resetsInRange(availableFromMs, resetScanStartMs, effectiveAnchorMs).length;
    candidates.push({
      startDate: isoDateUtc(dayStart),
      startMs,
      beforeResetLabel,
      endDate: isoDateUtc(endMs),
      endMs,
      months,
      days,
      resets,
      resetCount: resets.length,
      lastResetRunwayHours: runwayH,
      lastResetUsableFrac: burnable,
      effectiveResets,
      costPerReset,
      missedWeeklyResets: missed,
      isFullDay,
      passiveUsable,
    });
  };

  const monthOptions = opts.allowTwoMonthBridge ? [1, 2] : [1];
  for (let d = 0; d <= searchDays; d++) {
    const dayStart = floorDayMs + d * DAY_MS;
    const dayEnd = dayStart + DAY_MS;
    // A "full-day" candidate must still capture all resets even if the user resubscribes
    // late in that UTC day (for fixed-phase providers, resets must fall at or after `dayEnd`;
    // for reset-on-resubscribe providers, the 7-day cadence starts from `dayStart`).
    if (dayEnd > availableFromMs) {
      const startMs = Math.max(dayStart, availableFromMs);
      const scanStart = floating ? startMs : dayEnd;
      for (const months of monthOptions) {
        pushCandidate(dayStart, startMs, scanStart, months, true, null);
      }
    }

    if (!floating) {
      // Check if a weekly reset happens on this UTC day after availableFromMs (same-day pre-reset window).
      const dayResets = resetsInRange(Math.max(dayStart, availableFromMs + MINUTE_MS), dayEnd, resetAnchorMs!);
      for (const r of dayResets) {
        const preResetStart = Math.max(availableFromMs, dayStart, r - 2 * HOUR_MS);
        if (preResetStart < r) {
          for (const months of monthOptions) {
            pushCandidate(dayStart, preResetStart, preResetStart, months, false, `before ${formatResetPhase(r)}`);
          }
        }
      }
    }
  }

  if (candidates.length === 0) return null;

  // Prefer the earliest clean 1-month 5-reset window (>= 98% physically burnable on the 5th reset).
  const cleanFive = candidates.filter(
    (c) => c.months === 1 && c.resetCount >= 5 && c.lastResetUsableFrac >= CLEAN_FULL_DAY_USABLE,
  );
  if (cleanFive.length > 0) {
    const minMissed = Math.min(...cleanFive.map((c) => c.missedWeeklyResets));
    const bestMissed = cleanFive.filter((c) => c.missedWeeklyResets === minMissed);
    const fullDayBest = bestMissed.filter((c) => c.isFullDay);
    if (fullDayBest.length > 0) {
      fullDayBest.sort((a, b) => a.startMs - b.startMs || b.lastResetRunwayHours - a.lastResetRunwayHours);
      const earliestStart = fullDayBest[0]!.startMs;
      const staggerPhases = opts.preferredStaggerAgainst;
      if (floating && staggerPhases && staggerPhases.length > 0) {
        const withinWeek = fullDayBest.filter((c) => c.startMs - earliestStart <= 6 * DAY_MS);
        withinWeek.sort(
          (a, b) =>
            marginalGapReduction(staggerPhases, resetPhaseHoursFromMonday(b.resets[0]!)) -
              marginalGapReduction(staggerPhases, resetPhaseHoursFromMonday(a.resets[0]!)) ||
            b.passiveUsable - a.passiveUsable ||
            b.lastResetRunwayHours - a.lastResetRunwayHours ||
            a.startMs - b.startMs,
        );
        return stripCandidate(withinWeek[0]!);
      }
      if (floating) return stripCandidate(fullDayBest[0]!);
      const within1d = fullDayBest.filter((c) => c.startMs - earliestStart <= DAY_MS);
      within1d.sort(
        (a, b) =>
          b.passiveUsable - a.passiveUsable || b.lastResetRunwayHours - a.lastResetRunwayHours || a.startMs - b.startMs,
      );
      return stripCandidate(within1d[0]!);
    }
    bestMissed.sort(
      (a, b) =>
        a.startMs - b.startMs || b.passiveUsable - a.passiveUsable || b.lastResetRunwayHours - a.lastResetRunwayHours,
    );
    return stripCandidate(bestMissed[0]!);
  }

  // Next, if a 2-month bridge beats steady-state (e.g. 9 resets across a 28-day Feb + 31-day Mar = $44.44/reset), prefer it over a $50 4-reset month.
  const cleanNineBridge = candidates.filter(
    (c) => c.months === 2 && c.resetCount >= 9 && c.lastResetUsableFrac >= CLEAN_FULL_DAY_USABLE,
  );
  if (cleanNineBridge.length > 0) {
    const fullDayBridge = cleanNineBridge.filter((c) => c.isFullDay);
    const pool = fullDayBridge.length > 0 ? fullDayBridge : cleanNineBridge;
    pool.sort(
      (a, b) =>
        a.missedWeeklyResets - b.missedWeeklyResets ||
        a.startMs - b.startMs ||
        b.lastResetRunwayHours - a.lastResetRunwayHours,
    );
    return stripCandidate(pool[0]!);
  }

  // Otherwise pick any 5-reset candidate with best costPerReset (tie-break: fewest missed resets, full-day, comfortable runway).
  const anyFive = candidates.filter(
    (c) => c.months === 1 && c.resetCount >= 5 && c.lastResetUsableFrac >= MIN_FIVE_RESET_USABLE,
  );
  const pool = anyFive.length > 0 ? anyFive : candidates;
  pool.sort(
    (a, b) =>
      a.costPerReset - b.costPerReset ||
      a.missedWeeklyResets - b.missedWeeklyResets ||
      Number(b.isFullDay) - Number(a.isFullDay) ||
      b.passiveUsable - a.passiveUsable ||
      b.lastResetRunwayHours - a.lastResetRunwayHours ||
      a.startMs - b.startMs,
  );
  return stripCandidate(pool[0]!);
}

function stripCandidate(c: ResubscribeWindow & { isFullDay?: boolean; passiveUsable?: number }): ResubscribeWindow {
  const { isFullDay: _ignored, passiveUsable: _passive, ...rest } = c;
  return rest;
}

// ------------------------------------------------------------ target parsing

export function parseTargetRange(raw: string): TargetRange {
  const trimmed = raw.trim();
  const dash = trimmed.indexOf("-");
  if (dash === -1) {
    const n = Number(trimmed);
    if (!Number.isInteger(n) || n < 1) {
      throw new Error(`--target must be a positive integer or MIN-MAX range (e.g. 5 or 5-6), got "${raw}"`);
    }
    return { min: n, max: n };
  }
  const min = Number(trimmed.slice(0, dash).trim());
  const max = Number(trimmed.slice(dash + 1).trim());
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min) {
    throw new Error(`--target must be a valid MIN-MAX range (e.g. 5-6), got "${raw}"`);
  }
  return { min, max };
}

/**
 * Parses `SUBSCRIPTION_TARGET` env syntax:
 *   - `"5-6"` or `"5"` -> applies to all providers (`{ "*": { min, max } }`)
 *   - `"claude:5-6"` or `"claude:5-6,antigravity:1"` -> per-provider targets
 */
export function parseSubscriptionTargets(raw: string): SubscriptionTargets {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  if (!trimmed.includes(":") && !trimmed.includes(",")) {
    return { "*": parseTargetRange(trimmed) };
  }
  const out: SubscriptionTargets = {};
  for (const part of trimmed.split(",")) {
    const item = part.trim();
    if (!item) continue;
    const colon = item.indexOf(":");
    if (colon === -1) {
      out["*"] = parseTargetRange(item);
      continue;
    }
    const provider = item.slice(0, colon).trim().toLowerCase();
    const rangeRaw = item.slice(colon + 1).trim();
    if (!provider) throw new Error(`SUBSCRIPTION_TARGET entry "${item}" is missing a provider name`);
    out[provider] = parseTargetRange(rangeRaw);
  }
  return out;
}

export function resolveProviderTarget(
  targets: TargetRange | SubscriptionTargets | null | undefined,
  provider: string,
): TargetRange | null {
  if (!targets) return null;
  if ("min" in targets && "max" in targets && typeof targets.min === "number" && typeof targets.max === "number") {
    return targets as TargetRange;
  }
  const map = targets as SubscriptionTargets;
  return map[provider.trim().toLowerCase()] ?? map["*"] ?? null;
}

// ------------------------------------------------------------ fleet planner

function accountStateOf(acc: PlanAccountInput, nowMs: number, billingForecast = false): AccountState {
  if (acc.endsAtMs !== null) {
    return nowMs >= acc.endsAtMs ? "lapsed" : "cancelling";
  }
  if (!billingForecast && acc.latestSampleMs !== null && nowMs - acc.latestSampleMs > 10 * DAY_MS) {
    return "lapsed";
  }
  return "active";
}

function marginalGapReduction(activePhases: readonly number[], candidatePhase: number | null): number {
  if (candidatePhase === null) return 0;
  if (activePhases.length === 0) return 168;
  const before =
    computeStagger(
      activePhases,
      activePhases.map(() => ""),
    ).maxGapHours ?? 168;
  const after =
    computeStagger(
      [...activePhases, candidatePhase],
      [...activePhases, candidatePhase].map(() => ""),
    ).maxGapHours ?? 168;
  // Also reward distance from nearest existing active reset so ties spread evenly.
  let minDist = 168;
  for (const h of activePhases) {
    const diff = Math.abs(h - candidatePhase);
    const dist = Math.min(diff, 168 - diff);
    if (dist < minDist) minDist = dist;
  }
  return (before - after) * 10 + minDist;
}

/**
 * Pure fleet-level subscription rotation planner.
 *
 * Evaluates every slot's current/upcoming cycles, determines immediate actions
 * (`cancel`, `keep-cancelled`, `uncancel`, `keep`, `resubscribe`, `stay-lapsed`),
 * and simulates a chronological 5-reset rotation schedule across `horizonDays`
 * to keep active accounts within `[targetMin, targetMax]` at minimum `$/reset`.
 */
export function planProviderSubscriptions(
  provider: string,
  inputs: readonly PlanAccountInput[],
  drainCurve: DrainCurve,
  opts: PlanOptions = {},
): ProviderPlan {
  const nowMs = opts.nowMs ?? Date.now();
  const horizonDays = opts.horizonDays ?? 90;
  const sortedInputs = [...inputs].sort((a, b) => a.source.localeCompare(b.source));

  const budget = opts.target?.budget;
  const states = sortedInputs.map((acc) => accountStateOf(acc, nowMs, !!budget || opts.billingForecast));
  const currentActive = states.filter((s) => s !== "lapsed").length;
  const nonCancelled = states.filter((s) => s === "active").length;

  const refCost =
    sortedInputs.find((a) => a.monthlyCostUsd > 0)?.monthlyCostUsd ?? defaultPlanMonthlyCost(provider, "max20") ?? 200;
  const steadyCostPerReset = refCost / STEADY_WEEKS_PER_MONTH;
  // Google One (Antigravity) does not allow undoing a pending cancellation: once
  // cancelled, the slot runs to cycle end and re-enters the rotation pool.
  const canUncancel = !opts.billingForecast && providerCanUncancel(provider);
  // Antigravity starts a fresh 7-day weekly reset clock when you resubscribe & prompt,
  // rather than preserving the pre-lapse weekly reset weekday.
  const floatingReset = providerResetsOnResubscribe(provider);

  const defaultMin = Math.max(
    1,
    Math.min(currentActive || sortedInputs.length, nonCancelled > 0 ? nonCancelled : currentActive || 1),
  );
  const defaultMax = Math.max(defaultMin, currentActive || sortedInputs.length);
  const targetMin = opts.target?.budget
    ? opts.target.min
    : Math.min(sortedInputs.length, opts.target?.min ?? defaultMin);
  const targetMax = opts.target?.budget
    ? opts.target.max
    : Math.min(sortedInputs.length, Math.max(targetMin, opts.target?.max ?? defaultMax));

  // Step 1: Per-account standalone cycle analysis.
  interface WorkingRec {
    input: PlanAccountInput;
    state: AccountState;
    c0: CycleEval | null;
    c1: CycleEval | null;
    c2: CycleEval | null;
    m1: MarginalEval | null;
    m2: MarginalEval | null;
    nextResub: ResubscribeWindow | null;
    action: ImmediateAction;
    reason: string;
    cutoffNote: string | null;
    /** Target endMs after immediate action (null = keep ongoing, number = ends at endMs). */
    plannedEndMs: number | null;
    /** Planned next-cycle cancel anchor when we want to hold for c1 or c2 then exit on a 5-reset cycle. */
    plannedFutureExitMs: number | null;
  }

  function resubscribeWindow(account: PlanAccountInput, startMs: number, searchDays?: number) {
    return findBestResubscribeWindow(startMs, account.resetAnchorMs, account.monthlyCostUsd, drainCurve, searchDays, {
      fiveHourSharePct: account.fiveHourSharePct,
      resetsOnResubscribe: floatingReset,
    });
  }

  const recs: WorkingRec[] = sortedInputs.map((acc, idx) => {
    const state = states[idx]!;
    if (state === "lapsed" && (acc.resetAnchorMs !== null || floatingReset)) {
      const nextResub = budget ? null : resubscribeWindow(acc, nowMs);
      return {
        input: acc,
        state,
        c0: null,
        c1: null,
        c2: null,
        m1: null,
        m2: null,
        nextResub,
        action: "stay-lapsed",
        reason: nextResub
          ? `re-anchor ${nextResub.startDate}${nextResub.beforeResetLabel ? ` (${nextResub.beforeResetLabel})` : ""} -> ${nextResub.resetCount} resets ($${nextResub.costPerReset.toFixed(2)})`
          : "lapsed",
        cutoffNote: null,
        plannedEndMs: acc.endsAtMs ?? nowMs,
        plannedFutureExitMs: null,
      };
    }

    if (acc.resetAnchorMs === null) {
      return {
        input: acc,
        state,
        c0: null,
        c1: null,
        c2: null,
        m1: null,
        m2: null,
        nextResub: null,
        action: state === "lapsed" ? "stay-lapsed" : state === "cancelling" ? "keep-cancelled" : "keep",
        reason: "no seven_day reset history yet",
        cutoffNote: null,
        plannedEndMs: state === "lapsed" ? acc.endsAtMs : acc.endsAtMs,
        plannedFutureExitMs: null,
      };
    }

    const cycle0 = billingCycleFor(nowMs, acc.billingDay);
    const cycle1 = nextCycleOf(cycle0, acc.billingDay);
    const cycle2 = nextCycleOf(cycle1, acc.billingDay);

    const c0 = evaluateCycle(
      cycle0,
      acc.resetAnchorMs,
      acc.monthlyCostUsd,
      drainCurve,
      acc.upgradeTimeOfDayMs,
      acc.fiveHourSharePct ?? null,
      { nowMs, account: acc },
    );
    const c1 = evaluateCycle(
      cycle1,
      acc.resetAnchorMs,
      acc.monthlyCostUsd,
      drainCurve,
      acc.upgradeTimeOfDayMs,
      acc.fiveHourSharePct ?? null,
    );
    const c2 = evaluateCycle(
      cycle2,
      acc.resetAnchorMs,
      acc.monthlyCostUsd,
      drainCurve,
      acc.upgradeTimeOfDayMs,
      acc.fiveHourSharePct ?? null,
    );
    const m1 = evaluateMarginal(c0, [c1], acc.monthlyCostUsd);
    const m2 = evaluateMarginal(c0, [c1, c2], acc.monthlyCostUsd);
    const nextResub = budget ? null : resubscribeWindow(acc, cycle0.endMs);

    let cutoffNote: string | null = null;
    const passiveLastResetUsable = c0.resetCount > 0 ? drainCurve.usableFraction(c0.lastResetRunwayHours) : 0;
    if (
      c0.resetCount >= 5 &&
      c0.realAnchorRunwayHours !== null &&
      c0.realAnchorRunwayHours - c0.lastResetRunwayHours >= 6 &&
      (c0.lastResetUsableFrac < 0.95 || passiveLastResetUsable < 0.95)
    ) {
      const realUsable = maxBurnableFraction(c0.realAnchorRunwayHours * HOUR_MS, acc.fiveHourSharePct);
      const realCpr = acc.monthlyCostUsd / (c0.resetCount - 1 + realUsable);
      const hh = String(Math.floor(acc.upgradeTimeOfDayMs! / HOUR_MS)).padStart(2, "0");
      const mm = String(Math.floor((acc.upgradeTimeOfDayMs! % HOUR_MS) / MINUTE_MS)).padStart(2, "0");
      cutoffNote = `${acc.source}: real Stripe renewal is ~${hh}:${mm}Z (${c0.realAnchorRunwayHours.toFixed(0)}h runway, $${realCpr.toFixed(2)}/reset), but Slopboard cuts proxy at 00:00Z (${c0.lastResetRunwayHours.toFixed(0)}h)`;
    }

    // Standalone economic verdict before fleet target balancing:
    const acctSteady = acc.monthlyCostUsd / STEADY_WEEKS_PER_MONTH;
    const isGoodFiveExit =
      c0.resetCount >= 5 && c0.exitCostPerReset < acctSteady && m1.costPerReset >= acctSteady - 0.5;
    let action: ImmediateAction;
    let reason: string;
    let plannedEndMs: number | null;
    let plannedFutureExitMs: number | null = null;

    if (!canUncancel && state === "cancelling") {
      action = "keep-cancelled";
      plannedEndMs = cycle0.endMs;
      reason =
        `cannot uncancel (ends ${isoDateUtc(cycle0.endMs)}, ${c0.resetCount} resets, $${c0.exitCostPerReset.toFixed(2)})` +
        (nextResub
          ? `; pause & resubscribe ${nextResub.startDate}${nextResub.beforeResetLabel ? ` (${nextResub.beforeResetLabel})` : ""} ($${nextResub.costPerReset.toFixed(2)})`
          : "");
    } else if (isGoodFiveExit) {
      action = state === "cancelling" ? "keep-cancelled" : "cancel";
      plannedEndMs = cycle0.endMs;
      reason =
        `${c0.resetCount} resets ($${c0.exitCostPerReset.toFixed(2)}), next mo ${c1.resetCount} resets ($${m1.costPerReset.toFixed(2)} marg)` +
        (nextResub ? `; re-anchor ${nextResub.startDate} ($${nextResub.costPerReset.toFixed(2)})` : "");
    } else if (c0.resetCount >= 5 && m1.costPerReset < acctSteady - 0.5) {
      // Physically impossible to burn enough under a 5-hour session cap; rescuing the unburnable tail + c1 beats steady-state.
      action = state === "cancelling" ? "uncancel" : "keep";
      plannedEndMs = null;
      const windows = Math.ceil((c0.lastResetRunwayHours * HOUR_MS) / FIVE_HOUR_MS);
      const windowDetail = nowMs >= c0.resets[c0.resetCount - 1]! ? "including usage so far" : `${windows} windows`;
      reason = `5h cap limits ${c0.lastResetRunwayHours.toFixed(0)}h cliff to ${Math.round(c0.lastResetUsableFrac * 100)}% (${windowDetail}); renewing saves ($${m1.costPerReset.toFixed(2)} marg)`;
    } else if (c1.resetCount >= 5 && m1.costPerReset < acctSteady) {
      action = state === "cancelling" ? "uncancel" : "keep";
      plannedEndMs = null;
      plannedFutureExitMs = cycle1.endMs;
      reason = `next cycle is 5-reset ($${m1.costPerReset.toFixed(2)} marg); cancel after ${isoDateUtc(cycle0.endMs)} to end ${isoDateUtc(cycle1.endMs)}`;
    } else if (c2.resetCount >= 5 && m2.costPerReset < acctSteady) {
      action = state === "cancelling" ? "uncancel" : "keep";
      plannedEndMs = null;
      plannedFutureExitMs = cycle2.endMs;
      reason = `4-reset now ($${c0.exitCostPerReset.toFixed(2)}); 2-mo path hits 5-reset ${isoDateUtc(cycle2.endMs)} ($${m2.costPerReset.toFixed(2)} marg)`;
    } else {
      action = state === "cancelling" ? "keep-cancelled" : "keep";
      plannedEndMs = state === "cancelling" ? cycle0.endMs : null;
      reason =
        state === "cancelling"
          ? `already cancelling ${isoDateUtc(cycle0.endMs)} (${c0.resetCount} resets, $${c0.exitCostPerReset.toFixed(2)})`
          : `${c0.resetCount} resets now, next ${c1.resetCount} resets; hold as ongoing anchor`;
    }

    return {
      input: acc,
      state,
      c0,
      c1,
      c2,
      m1,
      m2,
      nextResub,
      action,
      reason,
      cutoffNote,
      plannedEndMs,
      plannedFutureExitMs,
    };
  });

  // Budget mode reserves specific windows across the fleet. Reuse the same
  // expiry, action, burn sprint and charge projection as range mode below.
  const rotation =
    budget && opts.target
      ? planRotationBudget({
          slots: recs.map((r) => ({
            account: r.input,
            paidUntil:
              r.state === "lapsed" ? null : (r.input.endsAtMs ?? billingCycleFor(nowMs, r.input.billingDay).endMs),
          })),
          budget,
          target: opts.target,
          nowMs,
          horizonDays,
          history: opts.paidHistory ?? [],
          demand: drainCurve.avgWeeklyDemand,
          windowFor: (account, start) => resubscribeWindow(account, start, 0),
        })
      : null;

  if (rotation) {
    for (const r of recs) {
      const next = rotation.purchases.find((p) => p.account === r.input)?.window ?? null;
      r.nextResub = next;
      r.plannedFutureExitMs = null;
      if (r.state === "lapsed") {
        r.action = next?.startDate === isoDateUtc(nowMs) ? "resubscribe" : "stay-lapsed";
        r.reason = next ? `five-reset purchase ${next.startDate}` : "no purchase scheduled within budget";
        continue;
      }
      const end = r.input.endsAtMs ?? billingCycleFor(nowMs, r.input.billingDay).endMs;
      // An uninterrupted renewal keeps the current phase even when restarting would reset it.
      const renew =
        r.state === "active" &&
        next &&
        next.startDate === isoDateUtc(end) &&
        r.c1?.cycle.endMs === next.endMs &&
        r.c1.resetCount === 5 &&
        r.c1.lastResetUsableFrac >= CLEAN_FULL_DAY_USABLE;
      r.plannedEndMs = renew ? null : end;
      r.action = renew ? "keep" : r.state === "cancelling" ? "keep-cancelled" : "cancel";
      r.reason = renew ? `five-reset renewal ${isoDateUtc(end)}` : `use paid term until ${isoDateUtc(end)}`;
      if (renew) r.nextResub = null;
    }
  }

  // Step 2: Balance immediate actions against [targetMin, targetMax].
  // 2a. If ongoing (non-cancelling) count exceeds targetMax, cancel excess accounts
  //     (preferring accounts with lowest exitCostPerReset, then most redundant reset phase).
  const ongoingRecs = recs.filter((r) => r.state !== "lapsed" && r.plannedEndMs === null);
  while (!rotation && ongoingRecs.length > targetMax) {
    const activePhases = ongoingRecs
      .map((r) => resetPhaseHoursFromMonday(r.input.resetAnchorMs))
      .filter((h): h is number => h !== null);

    // Pick the account whose removal hurts stagger least and exits cheapest.
    ongoingRecs.sort((a, b) => {
      const aCpr = a.c0?.exitCostPerReset ?? Infinity;
      const bCpr = b.c0?.exitCostPerReset ?? Infinity;
      if (Math.abs(aCpr - bCpr) > 1.5) return aCpr - bCpr;
      const aPhase = resetPhaseHoursFromMonday(a.input.resetAnchorMs);
      const bPhase = resetPhaseHoursFromMonday(b.input.resetAnchorMs);
      const aGapWithout =
        aPhase !== null
          ? (computeStagger(
              activePhases.filter((h, i) => i !== activePhases.indexOf(aPhase)),
              activePhases.slice(1).map(() => ""),
            ).maxGapHours ?? 168)
          : 168;
      const bGapWithout =
        bPhase !== null
          ? (computeStagger(
              activePhases.filter((h, i) => i !== activePhases.indexOf(bPhase)),
              activePhases.slice(1).map(() => ""),
            ).maxGapHours ?? 168)
          : 168;
      return aGapWithout - bGapWithout || a.input.source.localeCompare(b.input.source);
    });

    const drop = ongoingRecs.shift()!;
    if (!drop.c0 && opts.billingForecast) {
      // A missing reset phase prevents optimization, but the renewal date is still known.
      drop.plannedEndMs = billingCycleFor(nowMs, drop.input.billingDay).endMs;
      drop.action = "cancel";
      drop.reason = `trim to <=${targetMax} active`;
    } else if (drop.c0) {
      drop.plannedEndMs = drop.c0.cycle.endMs;
      drop.plannedFutureExitMs = null;
      drop.action = drop.state === "cancelling" ? "keep-cancelled" : "cancel";
      drop.reason = `trim to <=${targetMax} active (ends ${isoDateUtc(drop.c0.cycle.endMs)}, ${drop.c0.resetCount} resets, $${drop.c0.exitCostPerReset.toFixed(2)})`;
    }
  }

  // 2b. If currently active count is already below targetMin, immediately recommend resubscribing
  //     lapsed slots that have a clean 5-reset window starting today (within 24h).
  const activeTodayCount = recs.filter((r) => r.state !== "lapsed").length;
  if (!rotation && activeTodayCount < targetMin) {
    const needed = targetMin - activeTodayCount;
    const activePhases = recs
      .filter((r) => r.state !== "lapsed")
      .map((r) => resetPhaseHoursFromMonday(r.input.resetAnchorMs))
      .filter((h): h is number => h !== null);

    const lapsedReady = recs
      .filter((r) => r.state === "lapsed" && r.nextResub !== null && r.nextResub.startMs <= nowMs + DAY_MS)
      .sort((a, b) => {
        const cDiff = a.nextResub!.costPerReset - b.nextResub!.costPerReset;
        if (Math.abs(cDiff) > 0.75) return cDiff;
        const aPhase = resetPhaseHoursFromMonday(floatingReset ? a.nextResub!.resets[0]! : a.input.resetAnchorMs);
        const bPhase = resetPhaseHoursFromMonday(floatingReset ? b.nextResub!.resets[0]! : b.input.resetAnchorMs);
        return marginalGapReduction(activePhases, bPhase) - marginalGapReduction(activePhases, aPhase);
      });

    for (const pick of lapsedReady.slice(0, needed)) {
      pick.action = "resubscribe";
      const w = pick.nextResub!;
      pick.reason = `resubscribe ${w.startDate}${w.beforeResetLabel ? ` (${w.beforeResetLabel})` : ""} + cancel for ${w.endDate} (${w.resetCount} resets, $${w.costPerReset.toFixed(2)})`;
      const ph = resetPhaseHoursFromMonday(floatingReset ? w.resets[0]! : pick.input.resetAnchorMs);
      if (ph !== null) activePhases.push(ph);
    }
  }

  // Step 3: Forward day-by-day rotation simulator over `horizonDays`.
  interface SimSlot {
    rec: WorkingRec;
    active: boolean;
    /** Billing day while active. */
    billingDay: number;
    /** Active weekly reset anchor (updated on resubscribe for floating-reset providers). */
    resetAnchorMs: number | null;
    /** Scheduled expiry ms if currently set to cancel at cycle end; null if ongoing. */
    endsAtMs: number | null;
    /** Current cycle startMs while active. */
    cycleStartMs: number | null;
    /** Earliest ms this slot can be resubscribed when lapsed. */
    availableFromMs: number;
    /** Whether we've already emitted a cancel reminder for the current cycle. */
    cancelEmittedForEndMs: number | null;
  }

  const slots: SimSlot[] = recs.map((rec) => {
    if (rec.state === "lapsed") {
      return {
        rec,
        active: false,
        billingDay: rec.input.billingDay,
        resetAnchorMs: floatingReset ? null : rec.input.resetAnchorMs,
        endsAtMs: null,
        cycleStartMs: null,
        availableFromMs: nowMs,
        cancelEmittedForEndMs: null,
      };
    }
    const c0 = rec.c0?.cycle ?? billingCycleFor(nowMs, rec.input.billingDay);
    return {
      rec,
      active: true,
      billingDay: rec.input.billingDay,
      resetAnchorMs: rec.input.resetAnchorMs,
      endsAtMs: rec.plannedEndMs,
      cycleStartMs: c0.startMs,
      availableFromMs: rec.plannedEndMs ?? nowMs,
      cancelEmittedForEndMs: rec.plannedEndMs,
    };
  });

  const purchasesByDay = rotation && Map.groupBy(rotation.purchases, (p) => p.start);
  const schedule: ScheduledStep[] = [];
  const charges: ProviderPlan["charges"] = [];
  let minActive = slots.length;
  const burnSprints: BurnSprint[] = [];
  const seenSprints = new Set<string>();
  let plannedTotalCost = 0;
  let plannedTotalUsableResets = 0;
  let plannedCyclesCount = 0;
  let plannedFiveResetCycles = 0;

  const tokensPerQuotaWeekFor = (startMs: number, endMs: number): number | null => {
    if (drainCurve.tokensPerQuotaWeek === null) return null;
    if (!opts.usageMultipliers || opts.usageMultipliers.length === 0) return drainCurve.tokensPerQuotaWeek;
    return drainCurve.tokensPerQuotaWeek * averageUsageMultiplierOver(opts.usageMultipliers, provider, startMs, endMs);
  };

  // Whether a sprint exists (and how severe it is) follows the stable 21-day curve; the
  // displayed split of a live sprint follows the last-hour burn so it tracks active sprints.
  const displayedNormal = (acc: PlanAccountInput, startMs: number, runwayHours: number, quotaPct: number) => {
    const live = startMs <= nowMs ? (acc.currentBurnPctPerHour ?? null) : null;
    const pctPerHour = live ?? drainCurve.avgPctPerHour;
    const expectedPct = Math.min(
      quotaPct,
      live !== null ? live * runwayHours : drainCurve.usableFraction(runwayHours) * 100,
    );
    const required = quotaPct / runwayHours;
    return {
      pctPerHour,
      expectedPct,
      backlogPct: Math.max(0, quotaPct - expectedPct),
      paceMultiplier: pctPerHour > 0 ? required / pctPerHour : live !== null ? 0 : 1,
    };
  };

  const maybeAddExpirySprint = (
    acc: PlanAccountInput,
    cycleStartMs: number,
    endMs: number,
    isCurrentCycle: boolean,
  ) => {
    if (acc.resetAnchorMs === null || endMs <= nowMs) return;
    const resets = resetsInRange(cycleStartMs, endMs, acc.resetAnchorMs);
    if (resets.length === 0) return;
    const lastResetMs = resets[resets.length - 1]!;
    const startMs = Math.max(nowMs, lastResetMs);
    const runwayHours = (endMs - startMs) / HOUR_MS;
    if (runwayHours <= 0) return;

    const alreadyInWindow = isCurrentCycle && lastResetMs <= nowMs;
    const quotaPct = alreadyInWindow ? (acc.latestUsedPct !== null ? Math.max(0, 100 - acc.latestUsedPct) : 0) : 100;
    if (quotaPct < 5) return;

    const expectedNormalPct = Math.min(quotaPct, drainCurve.usableFraction(runwayHours) * 100);
    const backlogPct = Math.max(0, quotaPct - expectedNormalPct);
    const requiredPctPerHour = quotaPct / runwayHours;
    const paceMultiplier = drainCurve.avgPctPerHour > 0 ? requiredPctPerHour / drainCurve.avgPctPerHour : 1;
    const cap = computeFiveHourBurnCap({
      quotaPct,
      startMs,
      endMs,
      nowMs,
      fiveHourSharePct: acc.fiveHourSharePct,
      latestFiveHourUsedPct: acc.latestFiveHourUsedPct,
      latestFiveHourResetAtMs: acc.latestFiveHourResetAtMs,
      currentBurnPctPerHour: acc.currentBurnPctPerHour,
    });
    if (backlogPct < 3 && cap.lostPct <= 0 && runwayHours > 24 && paceMultiplier < 0.85) return;

    const key = `${acc.source}\0${Math.round(endMs / HOUR_MS)}`;
    if (seenSprints.has(key)) return;
    seenSprints.add(key);

    const acctSteady = acc.monthlyCostUsd / STEADY_WEEKS_PER_MONTH;
    const realAnchorRunwayHours =
      acc.upgradeTimeOfDayMs !== null && acc.upgradeTimeOfDayMs > 0
        ? (endMs + acc.upgradeTimeOfDayMs - startMs) / HOUR_MS
        : null;
    const severity: "high" | "medium" =
      cap.lostPct > 0 || runwayHours <= 18 || backlogPct >= 20 || paceMultiplier >= 1.25 ? "high" : "medium";
    const realNote =
      realAnchorRunwayHours !== null && realAnchorRunwayHours - runwayHours >= 6
        ? ` (${Math.round(realAnchorRunwayHours)}h if using real Stripe cutoff)`
        : "";
    const shown = displayedNormal(acc, startMs, runwayHours, quotaPct);
    const tpqw = tokensPerQuotaWeekFor(startMs, endMs);
    const requiredTokens = tpqw !== null ? Math.round((quotaPct / 100) * tpqw) : null;
    const requiredTokensPerHour = requiredTokens !== null ? Math.round(requiredTokens / runwayHours) : null;
    const backlogTokens = tpqw !== null ? Math.round((shown.backlogPct / 100) * tpqw) : null;
    const lostTokens = tpqw !== null && cap.lostPct > 0 ? Math.round((cap.lostPct / 100) * tpqw) : null;
    const burnableBacklogPct = Math.max(0, Math.min(quotaPct, cap.maxBurnablePct ?? quotaPct) - shown.expectedPct);
    burnSprints.push({
      source: acc.source,
      startIso: new Date(startMs).toISOString(),
      startMs,
      endIso: new Date(endMs).toISOString(),
      endMs,
      kind: "expiry-cliff",
      promoMultiplier: null,
      quotaPct: Math.round(quotaPct),
      runwayHours: Math.round(runwayHours * 10) / 10,
      requiredPctPerHour: Math.round(requiredPctPerHour * 10) / 10,
      normalPctPerHour: Math.round(shown.pctPerHour * 10) / 10,
      paceMultiplier: Math.round(shown.paceMultiplier * 10) / 10,
      expectedNormalPct: Math.round(shown.expectedPct),
      backlogPct: Math.round(shown.backlogPct),
      requiredTokens,
      requiredTokensPerHour,
      backlogTokens,
      atRiskUsd: Math.round((burnableBacklogPct / 100) * acctSteady * 100) / 100,
      sessionCapPctPerHour: cap.sessionCapPctPerHour,
      maxBurnablePct: cap.maxBurnablePct !== null ? Math.round(cap.maxBurnablePct) : null,
      lostPct: Math.round(cap.lostPct),
      lostTokens,
      lostUsd: Math.round((cap.lostPct / 100) * acctSteady * 100) / 100,
      realAnchorRunwayHours: realAnchorRunwayHours !== null ? Math.round(realAnchorRunwayHours * 10) / 10 : null,
      severity,
      note: `crank burn before expiry (~${Math.round(shown.backlogPct)}% backlog needed)${realNote}`,
    });
  };

  // Also check if any currently active account has unburned quota at risk before its upcoming weekly reset (<36h).
  for (const r of recs) {
    if (r.state === "lapsed" || r.input.resetAnchorMs === null || r.input.latestUsedPct === null) continue;
    const remPct = Math.max(0, 100 - r.input.latestUsedPct);
    if (remPct < 15) continue;
    const nextResets = resetsInRange(nowMs + MINUTE_MS, nowMs + WEEK_MS + MINUTE_MS, r.input.resetAnchorMs);
    const nextResetMs = nextResets[0];
    if (nextResetMs === undefined) continue;
    if (r.plannedEndMs !== null && r.plannedEndMs <= nextResetMs) continue;
    const runwayHours = (nextResetMs - nowMs) / HOUR_MS;
    if (runwayHours <= 0 || runwayHours > 36) continue;
    const expectedNormalPct = Math.min(remPct, drainCurve.usableFraction(runwayHours) * 100);
    const backlogPct = Math.max(0, remPct - expectedNormalPct);
    const cap = computeFiveHourBurnCap({
      quotaPct: remPct,
      startMs: nowMs,
      endMs: nextResetMs,
      nowMs,
      fiveHourSharePct: r.input.fiveHourSharePct,
      latestFiveHourUsedPct: r.input.latestFiveHourUsedPct,
      latestFiveHourResetAtMs: r.input.latestFiveHourResetAtMs,
      currentBurnPctPerHour: r.input.currentBurnPctPerHour,
    });
    if (backlogPct < 10 && cap.lostPct <= 0) continue;
    const requiredPctPerHour = remPct / runwayHours;
    const shown = displayedNormal(r.input, nowMs, runwayHours, remPct);
    const acctSteady = r.input.monthlyCostUsd / STEADY_WEEKS_PER_MONTH;
    const tpqw = tokensPerQuotaWeekFor(nowMs, nextResetMs);
    const requiredTokens = tpqw !== null ? Math.round((remPct / 100) * tpqw) : null;
    const requiredTokensPerHour = requiredTokens !== null ? Math.round(requiredTokens / runwayHours) : null;
    const backlogTokens = tpqw !== null ? Math.round((shown.backlogPct / 100) * tpqw) : null;
    const lostTokens = tpqw !== null && cap.lostPct > 0 ? Math.round((cap.lostPct / 100) * tpqw) : null;
    const burnableBacklogPct = Math.max(0, Math.min(remPct, cap.maxBurnablePct ?? remPct) - shown.expectedPct);
    burnSprints.push({
      source: r.input.source,
      startIso: new Date(nowMs).toISOString(),
      startMs: nowMs,
      endIso: new Date(nextResetMs).toISOString(),
      endMs: nextResetMs,
      kind: "reset-overflow",
      promoMultiplier: null,
      quotaPct: Math.round(remPct),
      runwayHours: Math.round(runwayHours * 10) / 10,
      requiredPctPerHour: Math.round(requiredPctPerHour * 10) / 10,
      normalPctPerHour: Math.round(shown.pctPerHour * 10) / 10,
      paceMultiplier: Math.round(shown.paceMultiplier * 10) / 10,
      expectedNormalPct: Math.round(shown.expectedPct),
      backlogPct: Math.round(shown.backlogPct),
      requiredTokens,
      requiredTokensPerHour,
      backlogTokens,
      atRiskUsd: Math.round((burnableBacklogPct / 100) * acctSteady * 100) / 100,
      sessionCapPctPerHour: cap.sessionCapPctPerHour,
      maxBurnablePct: cap.maxBurnablePct !== null ? Math.round(cap.maxBurnablePct) : null,
      lostPct: Math.round(cap.lostPct),
      lostTokens,
      lostUsd: Math.round((cap.lostPct / 100) * acctSteady * 100) / 100,
      realAnchorRunwayHours: null,
      severity: cap.lostPct > 0 || runwayHours <= 12 || backlogPct >= 30 ? "high" : "medium",
      note: `${Math.round(remPct)}% left before weekly reset (~${Math.round(shown.backlogPct)}% backlog needed)`,
    });
  }

  // Pool-wide promo-end burn sprints: when a boosted usage-multiplier promotion ends
  // within the next 7 days, leaving pool quota unburned forfeits the bonus tokens.
  const endingPromos = endingUsagePromosFor(opts.usageMultipliers ?? [], provider, nowMs, nowMs + WEEK_MS);
  if (endingPromos.length > 0) {
    const activeRecs = recs.filter((r) => r.state !== "lapsed" && (r.plannedEndMs === null || r.plannedEndMs > nowMs));
    if (activeRecs.length > 0) {
      const weights = defaultPlanWeights(
        provider,
        activeRecs.map((r) => canonicalPlan(provider, r.input.plan)),
        [],
      );
      const weightOf = (plan: string | null) => weights.get(canonicalPlan(provider, plan)) ?? 1;

      for (const promo of endingPromos) {
        const baseStartMs = Math.max(nowMs, promo.startsAtMs);
        if (promo.endsAtMs <= baseStartMs) continue;

        let initialRemWeighted = 0;
        let totalQuotaPct = 0;
        let totalLostPct = 0;
        let earliestRefillMs: number | null = null;
        let contributingAccounts = 0;
        let singleAccountSource: string | null = null;
        let livePoolBurn: number | null = null;
        for (const r of activeRecs) {
          if (r.input.currentBurnPctPerHour !== null && r.input.currentBurnPctPerHour !== undefined) {
            livePoolBurn = Math.max(0, r.input.currentBurnPctPerHour * weightOf(r.input.plan));
            break;
          }
        }
        let totalWeight = 0;
        let totalMonthlyUsd = 0;
        let allFiveHourLimited = true;
        let poolSessionCapPerHour = 0;

        for (const r of activeRecs) {
          const acc = r.input;
          const accountCutoff = r.plannedEndMs !== null ? Math.min(promo.endsAtMs, r.plannedEndMs) : promo.endsAtMs;
          if (accountCutoff <= baseStartMs) continue;

          const w = weightOf(acc.plan);
          let accountContributed = false;

          const resets =
            acc.resetAnchorMs !== null ? resetsInRange(baseStartMs + MINUTE_MS, accountCutoff, acc.resetAnchorMs) : [];
          const rem0 =
            baseStartMs <= nowMs && acc.latestUsedPct !== null
              ? Math.max(0, Math.min(100, 100 - acc.latestUsedPct))
              : 0;

          if (rem0 > 0) {
            const firstEnd = resets[0] ?? accountCutoff;
            const cap0 = computeFiveHourBurnCap({
              quotaPct: rem0,
              startMs: baseStartMs,
              endMs: firstEnd,
              nowMs,
              fiveHourSharePct: acc.fiveHourSharePct,
              latestFiveHourUsedPct: acc.latestFiveHourUsedPct,
              latestFiveHourResetAtMs: acc.latestFiveHourResetAtMs,
              currentBurnPctPerHour: acc.currentBurnPctPerHour,
            });
            if (firstEnd < promo.endsAtMs) {
              // Any overflow before an earlier reset/expiry vanishes then, not at promo end.
              const burnable0 = cap0.maxBurnablePct !== null ? Math.min(rem0, cap0.maxBurnablePct) : rem0;
              if (burnable0 > 0) {
                initialRemWeighted += w * burnable0;
                totalQuotaPct += w * burnable0;
                accountContributed = true;
              }
            } else {
              initialRemWeighted += w * rem0;
              totalQuotaPct += w * rem0;
              totalLostPct += w * cap0.lostPct;
              accountContributed = true;
            }
          }

          for (let k = 0; k < resets.length; k++) {
            const segStart = resets[k]!;
            const segEnd = resets[k + 1] ?? accountCutoff;
            if (segEnd <= segStart) continue;
            if (earliestRefillMs === null || segStart < earliestRefillMs) earliestRefillMs = segStart;
            const capK = computeFiveHourBurnCap({
              quotaPct: 100,
              startMs: segStart,
              endMs: segEnd,
              nowMs,
              fiveHourSharePct: acc.fiveHourSharePct,
              currentBurnPctPerHour: acc.currentBurnPctPerHour,
            });
            if (segEnd < promo.endsAtMs) {
              const burnableK = capK.maxBurnablePct !== null ? Math.min(100, capK.maxBurnablePct) : 100;
              if (burnableK > 0) {
                totalQuotaPct += w * burnableK;
                accountContributed = true;
              }
            } else {
              totalQuotaPct += w * 100;
              totalLostPct += w * capK.lostPct;
              accountContributed = true;
            }
          }

          if (accountContributed) {
            contributingAccounts += 1;
            singleAccountSource = acc.source;
            totalWeight += w;
            totalMonthlyUsd += acc.monthlyCostUsd;
            if (
              acc.fiveHourSharePct !== null &&
              acc.fiveHourSharePct !== undefined &&
              Number.isFinite(acc.fiveHourSharePct) &&
              acc.fiveHourSharePct > 0
            ) {
              poolSessionCapPerHour += (w * acc.fiveHourSharePct) / 5;
            } else {
              allFiveHourLimited = false;
            }
          }
        }

        if (totalQuotaPct < 5 || contributingAccounts === 0) continue;

        const startMs =
          initialRemWeighted < 0.5 && earliestRefillMs !== null && earliestRefillMs > baseStartMs
            ? earliestRefillMs
            : baseStartMs;
        const runwayHours = (promo.endsAtMs - startMs) / HOUR_MS;
        if (runwayHours <= 0) continue;

        const requiredPctPerHour = totalQuotaPct / runwayHours;
        const useLive = startMs <= nowMs && livePoolBurn !== null;
        const normalPctPerHour = useLive ? livePoolBurn! : drainCurve.avgPctPerHour;
        const expectedNormalPct = Math.min(totalQuotaPct, normalPctPerHour * runwayHours);
        const backlogPct = Math.max(0, totalQuotaPct - expectedNormalPct);
        const paceMultiplier = normalPctPerHour > 0 ? requiredPctPerHour / normalPctPerHour : useLive ? 0 : 1;

        const sessionCapPctPerHour =
          allFiveHourLimited && poolSessionCapPerHour > 0 ? Math.round(poolSessionCapPerHour * 10) / 10 : null;
        const maxBurnablePct =
          totalLostPct > 0 || sessionCapPctPerHour !== null ? Math.max(0, totalQuotaPct - totalLostPct) : null;

        const tpqw = tokensPerQuotaWeekFor(startMs, promo.endsAtMs);
        const requiredTokens = tpqw !== null ? Math.round((totalQuotaPct / 100) * tpqw) : null;
        const requiredTokensPerHour = requiredTokens !== null ? Math.round(requiredTokens / runwayHours) : null;
        const backlogTokens = tpqw !== null ? Math.round((backlogPct / 100) * tpqw) : null;
        const lostTokens = tpqw !== null && totalLostPct > 0 ? Math.round((totalLostPct / 100) * tpqw) : null;

        const poolSteadyPer100Pct =
          totalWeight > 0 ? totalMonthlyUsd / totalWeight / STEADY_WEEKS_PER_MONTH : steadyCostPerReset;
        const promoLossFraction = (promo.multiplier - promo.afterMultiplier) / promo.multiplier;
        const burnableBacklogPct = Math.max(
          0,
          Math.min(totalQuotaPct, maxBurnablePct ?? totalQuotaPct) - expectedNormalPct,
        );
        const atRiskUsd = Math.round((burnableBacklogPct / 100) * poolSteadyPer100Pct * promoLossFraction * 100) / 100;
        const lostUsd = Math.round((totalLostPct / 100) * poolSteadyPer100Pct * promoLossFraction * 100) / 100;

        const factor = formatUsageMultiplier(promo.multiplier);
        const severity: "high" | "medium" =
          totalLostPct > 0 || runwayHours <= 24 || backlogPct >= 50 || paceMultiplier >= 1.25 ? "high" : "medium";
        const sourceLabel =
          contributingAccounts === 1 && singleAccountSource
            ? singleAccountSource
            : contributingAccounts === activeRecs.length
              ? `All ${contributingAccounts} accounts`
              : `${contributingAccounts} of ${activeRecs.length} accounts`;
        burnSprints.push({
          source: sourceLabel,
          startIso: new Date(startMs).toISOString(),
          startMs,
          endIso: new Date(promo.endsAtMs).toISOString(),
          endMs: promo.endsAtMs,
          kind: "promo-end",
          promoMultiplier: promo.multiplier,
          quotaPct: Math.round(totalQuotaPct),
          runwayHours: Math.round(runwayHours * 10) / 10,
          requiredPctPerHour: Math.round(requiredPctPerHour * 10) / 10,
          normalPctPerHour: Math.round(normalPctPerHour * 10) / 10,
          paceMultiplier: Math.round(paceMultiplier * 10) / 10,
          expectedNormalPct: Math.round(expectedNormalPct),
          backlogPct: Math.round(backlogPct),
          requiredTokens,
          requiredTokensPerHour,
          backlogTokens,
          atRiskUsd,
          sessionCapPctPerHour,
          maxBurnablePct: maxBurnablePct !== null ? Math.round(maxBurnablePct) : null,
          lostPct: Math.round(totalLostPct),
          lostTokens,
          lostUsd,
          realAnchorRunwayHours: null,
          severity,
          note:
            backlogPct >= 1
              ? `burn pool before ${factor} promo ends (~${Math.round(backlogPct)}% backlog needed)`
              : `on pace before ${factor} promo ends`,
        });
      }
    }
  }

  const countActive = () => slots.filter((s) => s.active).length;

  // Record immediate `NOW` actions (cancel / uncancel) and credit current 5-reset exits to planned stats.
  for (const s of slots) {
    const rec = s.rec;
    if (rec.action === "cancel" && (rec.c0 || rotation)) {
      const cycle = rec.c0?.cycle ?? billingCycleFor(nowMs, rec.input.billingDay);
      schedule.push({
        date: isoDateUtc(nowMs),
        tsMs: nowMs,
        kind: "cancel",
        source: rec.input.source,
        cycleLabel: `${isoDateUtc(cycle.startMs)}..${isoDateUtc(cycle.endMs)}`,
        resetCount: rec.c0?.resetCount ?? null,
        runwayHours: rec.c0 ? Math.round(rec.c0.lastResetRunwayHours) : null,
        costPerReset: rec.c0?.exitCostPerReset ?? null,
        activeAfter: countActive(),
        note: `cancel now -> ends ${isoDateUtc(cycle.endMs)}`,
      });
    } else if (rec.action === "uncancel" && rec.c0) {
      schedule.push({
        date: isoDateUtc(nowMs),
        tsMs: nowMs,
        kind: "uncancel",
        source: rec.input.source,
        cycleLabel: `${isoDateUtc(rec.c0.cycle.startMs)}..${isoDateUtc(rec.c0.cycle.endMs)}`,
        resetCount: rec.c1?.resetCount ?? null,
        runwayHours: rec.c1 ? Math.round(rec.c1.lastResetRunwayHours) : null,
        costPerReset: rec.m1?.costPerReset ?? null,
        activeAfter: countActive(),
        note: rec.plannedFutureExitMs
          ? `uncancel now -> hold to ${isoDateUtc(rec.plannedFutureExitMs)}`
          : "uncancel now -> keep active",
      });
    }
    if (s.active && rec.c0 && s.endsAtMs === rec.c0.cycle.endMs) {
      plannedTotalCost += rec.input.monthlyCostUsd;
      plannedTotalUsableResets += rec.c0.effectiveResets;
      plannedCyclesCount += 1;
      if (rec.c0.resetCount >= 5) plannedFiveResetCycles += 1;
      maybeAddExpirySprint(rec.input, rec.c0.cycle.startMs, rec.c0.cycle.endMs, true);
    }
  }

  const startDayMs = Date.UTC(
    new Date(nowMs).getUTCFullYear(),
    new Date(nowMs).getUTCMonth(),
    new Date(nowMs).getUTCDate(),
    0,
    0,
    0,
    0,
  );
  const horizonEndMs = startDayMs + horizonDays * DAY_MS;

  for (let dayMs = startDayMs; dayMs <= horizonEndMs; dayMs += DAY_MS) {
    // 1. Process expirations occurring on this UTC day.
    for (const s of slots) {
      if (s.active && s.endsAtMs !== null && s.endsAtMs <= dayMs && s.endsAtMs > nowMs) {
        s.active = false;
        s.availableFromMs = s.endsAtMs;
        s.cycleStartMs = null;
        s.endsAtMs = null;
        if (floatingReset) s.resetAnchorMs = null;
        schedule.push({
          date: isoDateUtc(dayMs),
          tsMs: dayMs,
          kind: "expires",
          source: s.rec.input.source,
          cycleLabel: "-",
          resetCount: null,
          runwayHours: null,
          costPerReset: null,
          activeAfter: countActive(),
          note: "billing cycle ends (slot enters rotation pool)",
        });
      }
    }

    // 2. Process ongoing accounts rolling into a new billing cycle:
    //    if the new cycle is a 5-reset cycle (and next cycle after it is 4-reset), schedule a cancel!
    for (const s of slots) {
      if (!s.active || s.endsAtMs !== null) continue;
      const curCycle = billingCycleFor(dayMs, s.billingDay);
      if (s.cycleStartMs !== null && curCycle.startMs > s.cycleStartMs) {
        charges.push({ source: s.rec.input.source, date: curCycle.key, kind: "renewal" });
        if (s.resetAnchorMs === null) {
          s.cycleStartMs = curCycle.startMs;
          continue;
        }
        // Previous ongoing cycle finished without expiring (full resets used across boundary).
        const prevCycle = billingCycleFor(s.cycleStartMs, s.billingDay);
        const prevResets = resetsInRange(prevCycle.startMs, prevCycle.endMs, s.resetAnchorMs).length;
        plannedTotalCost += s.rec.input.monthlyCostUsd;
        plannedTotalUsableResets += prevResets;
        plannedCyclesCount += 1;
        if (prevResets >= 5) plannedFiveResetCycles += 1;

        s.cycleStartMs = curCycle.startMs;
        const cNow = evaluateCycle(
          curCycle,
          s.resetAnchorMs,
          s.rec.input.monthlyCostUsd,
          drainCurve,
          s.rec.input.upgradeTimeOfDayMs,
          s.rec.input.fiveHourSharePct ?? null,
        );
        const cNext = evaluateCycle(
          nextCycleOf(curCycle, s.billingDay),
          s.resetAnchorMs,
          s.rec.input.monthlyCostUsd,
          drainCurve,
          s.rec.input.upgradeTimeOfDayMs,
          s.rec.input.fiveHourSharePct ?? null,
        );
        const mNext = evaluateMarginal(cNow, [cNext], s.rec.input.monthlyCostUsd);
        const acctSteady = s.rec.input.monthlyCostUsd / STEADY_WEEKS_PER_MONTH;

        const isCleanFiveExit =
          cNow.resetCount >= 5 && cNow.exitCostPerReset < acctSteady && mNext.costPerReset >= acctSteady - 0.5;

        if ((rotation || isCleanFiveExit) && s.cancelEmittedForEndMs !== curCycle.endMs) {
          s.endsAtMs = curCycle.endMs;
          s.cancelEmittedForEndMs = curCycle.endMs;
          plannedTotalCost += s.rec.input.monthlyCostUsd;
          plannedTotalUsableResets += cNow.effectiveResets;
          plannedCyclesCount += 1;
          plannedFiveResetCycles += 1;
          schedule.push({
            date: isoDateUtc(dayMs),
            tsMs: dayMs,
            kind: "cancel",
            source: s.rec.input.source,
            cycleLabel: `${isoDateUtc(curCycle.startMs)}..${isoDateUtc(curCycle.endMs)}`,
            resetCount: cNow.resetCount,
            runwayHours: Math.round(cNow.lastResetRunwayHours),
            costPerReset: cNow.exitCostPerReset,
            activeAfter: countActive(),
            note: `entered 5-reset cycle -> cancel to end ${isoDateUtc(curCycle.endMs)}`,
          });
          maybeAddExpirySprint(s.rec.input, curCycle.startMs, curCycle.endMs, false);
        }
      }
    }

    // 3. Consider resubscribing lapsed slots on optimal 5-reset anchor dates.
    //    We activate a lapsed slot on `dayMs` when:
    //      - active count is below `targetMin`, OR
    //      - active count is below `targetMax` AND either an active slot expires within 7d
    //        or the slot starts a clean 5-reset cycle ($<= steady - $4) that improves stagger.
    const chooseWindow = () => {
      if (purchasesByDay) {
        const today = purchasesByDay.get((dayMs - startDayMs) / DAY_MS);
        for (const purchase of today ?? []) {
          const slot = slots.find((s) => s.rec.input === purchase.account);
          // Ongoing renewals are already charged in step 2.
          if (slot && !slot.active) return { slot, win: purchase.window };
        }
        return null;
      }
      const curActive = countActive();
      if (curActive >= targetMax) return null;
      const expiringSoon = slots.filter(
        (s) => s.active && s.endsAtMs !== null && s.endsAtMs > dayMs && s.endsAtMs <= dayMs + 7 * DAY_MS,
      ).length;
      const projectedShortfall = curActive - expiringSoon < targetMin;
      const needsFill = curActive < targetMin || projectedShortfall || curActive < targetMax;
      if (!needsFill) return null;

      const activePhases = slots
        .filter((s) => s.active)
        .map((s) => resetPhaseHoursFromMonday(s.resetAnchorMs))
        .filter((h): h is number => h !== null);

      const eligible: { slot: SimSlot; win: ResubscribeWindow; score: number }[] = [];
      for (const s of slots) {
        if (s.active || (!floatingReset && s.resetAnchorMs === null)) continue;
        if (s.availableFromMs > dayMs + DAY_MS) continue;
        // Evaluate starting specifically on `dayMs` (or `nowMs` if dayMs is today).
        const startCheck = Math.max(dayMs, s.availableFromMs, nowMs);
        if (startCheck >= dayMs + DAY_MS) continue;

        // When already below targetMin, look at most 6 days ahead so a March 5-reset
        // window 12 days away doesn't starve the pool down to 2 active accounts in mid-Feb.
        // For top-ups, budget enough to maintain the minimum even when the
        // regular planner would wait a few days for a cheaper window.
        const coverToday = opts.billingForecast && curActive < targetMin;
        const lookaheadDays = coverToday ? 0 : curActive < targetMin ? 6 : 14;
        const win = findBestResubscribeWindow(
          startCheck,
          s.resetAnchorMs,
          s.rec.input.monthlyCostUsd,
          drainCurve,
          lookaheadDays,
          {
            allowTwoMonthBridge: true,
            fiveHourSharePct: s.rec.input.fiveHourSharePct,
            resetsOnResubscribe: floatingReset,
            preferredStaggerAgainst:
              floatingReset && curActive >= targetMin && activePhases.length > 0 ? activePhases : undefined,
          },
        );
        if (!win) continue;
        // Only trigger on the exact date `win` recommends!
        if (win.startDate !== isoDateUtc(dayMs)) continue;

        const acctSteady = s.rec.input.monthlyCostUsd / STEADY_WEEKS_PER_MONTH;
        const isCleanFive = win.months === 1 && win.resetCount >= 5 && win.costPerReset < acctSteady - 1.0;
        const isGoodBridge = win.months === 2 && win.resetCount >= 9 && win.costPerReset < acctSteady;

        // Above targetMin (filling up to targetMax), only resubscribe for genuine 5-reset 1-month deals!
        if (!isCleanFive && curActive >= targetMin) continue;
        // Below targetMin: allow a 2-month 9-reset ($44.44) Feb bridge, but avoid $50 4-reset traps unless severely short.
        if (!coverToday && !isCleanFive && !isGoodBridge && curActive >= targetMin - 1) continue;

        const candidateAnchorMs = floatingReset ? win.resets[0]! : s.resetAnchorMs;
        const gapBonus = marginalGapReduction(activePhases, resetPhaseHoursFromMonday(candidateAnchorMs));
        const score = (100 - win.costPerReset) * 10 + gapBonus;
        eligible.push({ slot: s, win, score });
      }

      eligible.sort((a, b) => b.score - a.score || a.slot.rec.input.source.localeCompare(b.slot.rec.input.source));
      return eligible[0];
    };
    const checkResubscribe = () => {
      const chosen = chooseWindow();
      if (!chosen) return false;
      const s = chosen.slot;
      const w = chosen.win;

      s.active = true;
      s.billingDay = new Date(w.startMs).getUTCDate();
      s.cycleStartMs = Date.UTC(new Date(w.startMs).getUTCFullYear(), new Date(w.startMs).getUTCMonth(), s.billingDay);
      s.endsAtMs = w.endMs;
      s.cancelEmittedForEndMs = w.endMs;
      if (floatingReset) s.resetAnchorMs = w.resets[0]!;

      charges.push({ source: s.rec.input.source, date: w.startDate, kind: "resubscribe" });
      if (w.months === 2) {
        const renewal = addOneBillingMonthUtc(w.startMs);
        if (renewal <= horizonEndMs) {
          charges.push({ source: s.rec.input.source, date: isoDateUtc(renewal), kind: "renewal" });
        }
      }

      plannedTotalCost += w.months * s.rec.input.monthlyCostUsd;
      plannedTotalUsableResets += w.effectiveResets;
      plannedCyclesCount += w.months;
      if (w.resetCount >= 5 * w.months || (w.months === 2 && w.resetCount >= 9)) {
        plannedFiveResetCycles += 1;
      }

      const seamless = w.startMs - s.availableFromMs < WEEK_MS && w.missedWeeklyResets === 0;
      const cancelInstr =
        w.months === 2
          ? `resubscribe${w.beforeResetLabel ? ` (${w.beforeResetLabel})` : ""} -> 2-mo bridge, cancel in mo 2 -> ends ${w.endDate}`
          : `resubscribe${w.beforeResetLabel ? ` (${w.beforeResetLabel})` : ""} + cancel immediately -> ends ${w.endDate}${seamless ? " (0 missed resets)" : ""}`;

      schedule.push({
        date: w.startDate,
        tsMs: w.startMs,
        kind: "resubscribe",
        source: s.rec.input.source,
        cycleLabel: `${w.startDate}..${w.endDate}`,
        resetCount: w.resetCount,
        runwayHours: Math.round(w.lastResetRunwayHours),
        costPerReset: w.costPerReset,
        activeAfter: countActive(),
        note: cancelInstr,
      });
      maybeAddExpirySprint(
        s.resetAnchorMs !== s.rec.input.resetAnchorMs
          ? { ...s.rec.input, resetAnchorMs: s.resetAnchorMs }
          : s.rec.input,
        w.startMs,
        w.endMs,
        false,
      );
      return true;
    };

    while (checkResubscribe()) {
      // May activate more than one lapsed slot on the same day if needed.
    }
    minActive = Math.min(minActive, countActive());
  }

  // Compute stagger now vs after immediate actions / steady-state kept set.
  const nowActiveRecs = recs.filter((r) => r.state !== "lapsed");
  const staggerNow = computeStagger(
    nowActiveRecs.map((r) => resetPhaseHoursFromMonday(r.input.resetAnchorMs)).filter((h): h is number => h !== null),
    nowActiveRecs.filter((r) => r.input.resetAnchorMs !== null).map((r) => formatResetPhase(r.input.resetAnchorMs)),
  );
  const endActiveSlots = slots.filter((s) => s.active);
  const staggerTarget = computeStagger(
    endActiveSlots.map((s) => resetPhaseHoursFromMonday(s.resetAnchorMs)).filter((h): h is number => h !== null),
    endActiveSlots.filter((s) => s.resetAnchorMs !== null).map((s) => formatResetPhase(s.resetAnchorMs)),
  );

  // Warnings: real-anchor cutoffs, demand vs target mismatch, February 28-day warning.
  const warnings: string[] = [];
  for (const r of recs) {
    if (r.cutoffNote && (r.action === "cancel" || r.action === "keep-cancelled")) {
      warnings.push(r.cutoffNote);
    }
  }
  if (rotation) {
    const { firstBreach, longestGapDays, availableUsd } = rotation.estimate;
    if (firstBreach)
      warnings.push(
        `Coverage below ${targetMin} exceeds the gap limit on ${firstBreach} with a longest gap of ${longestGapDays} days. Purchases must fit the budget and provide five usable resets.`,
      );
    if (availableUsd < 0) warnings.push(`Paid terms exceed the available budget by $${(-availableUsd).toFixed(2)}.`);
    if (!floatingReset && sortedInputs.some((a) => a.resetAnchorMs === null))
      warnings.push("Missing weekly reset history prevents new purchases for those accounts.");
  } else if (opts.target) {
    const slotAdvice = recommendedSlotsForTarget(opts.target.min, opts.target.max);
    if (slotAdvice) {
      if (sortedInputs.length < slotAdvice.minSlots) {
        const range =
          slotAdvice.minSlots === slotAdvice.idealSlots
            ? `${slotAdvice.minSlots}`
            : `${slotAdvice.minSlots}–${slotAdvice.idealSlots}`;
        const addMin = slotAdvice.minSlots - sortedInputs.length;
        const addMax = slotAdvice.idealSlots - sortedInputs.length;
        const addLabel = addMin === addMax ? `+${addMin}` : `+${addMin} to +${addMax}`;
        warnings.push(
          `Target ${opts.target.min}-${opts.target.max} active needs ${range} total slots (${addLabel} over your ${sortedInputs.length}) for 5-reset rotation.`,
        );
      }
      if (slotAdvice.needsOverlapBand) {
        warnings.push(
          `Target ${opts.target.min}-${opts.target.max} leaves no overlap room; raise max to ${opts.target.min + 1} so replacements can pre-activate on 5-reset dates before expiry.`,
        );
      }
    }
  }
  if (drainCurve.avgWeeklyDemand !== null && drainCurve.avgWeeklyDemand > targetMax * 1.15) {
    warnings.push(
      `Recent team demand (~${drainCurve.avgWeeklyDemand.toFixed(1)} quota-wks/wk) exceeds target ${targetMin === targetMax ? targetMin : `${targetMin}-${targetMax}`} active accounts.`,
    );
  }
  // Check if horizon overlaps February (non-leap 28d month where new 1-month subs can only get 4 resets).
  const startDateObj = new Date(startDayMs);
  const endDateObj = new Date(horizonEndMs);
  for (let y = startDateObj.getUTCFullYear(); y <= endDateObj.getUTCFullYear(); y++) {
    const febStart = Date.UTC(y, 1, 1);
    const febEnd = Date.UTC(y, 2, 1);
    if (daysInUtcMonth(y, 1) === 28 && febStart < horizonEndMs && febEnd > startDayMs) {
      warnings.push(
        `Feb ${y} is 28 days (4.00 wks): any 1-month resubscribe starting Feb 1–28 yields at most 4 resets ($${(refCost / 4).toFixed(2)}/reset); prefer anchoring by Jan 28–29 or waiting until Mar 1.`,
      );
    }
  }

  const accountRecs: AccountRecommendation[] = recs.map((r) => ({
    source: r.input.source,
    plan: r.input.plan,
    monthlyCostUsd: r.input.monthlyCostUsd,
    billingDay: r.input.billingDay,
    billingDayInferred: r.input.billingDayInferred,
    upgradeTimeOfDayMs: r.input.upgradeTimeOfDayMs,
    state: r.state,
    resetLabel: floatingReset && r.state === "lapsed" ? "on resub" : formatResetPhase(r.input.resetAnchorMs),
    resetPhaseHours: floatingReset && r.state === "lapsed" ? null : resetPhaseHoursFromMonday(r.input.resetAnchorMs),
    endsDate: r.input.endsAtMs !== null ? isoDateUtc(r.input.endsAtMs) : null,
    currentCycle: r.c0,
    nextCycle: r.c1,
    marginal1: r.m1,
    marginal2: r.m2,
    nextResubscribe: r.nextResub,
    action: r.action,
    reason: r.reason,
    cutoffNote: r.cutoffNote,
  }));

  charges.sort((a, b) => a.date.localeCompare(b.date) || a.source.localeCompare(b.source));
  schedule.sort((a, b) => a.tsMs - b.tsMs || a.source.localeCompare(b.source));
  burnSprints.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.source.localeCompare(b.source));

  return {
    provider,
    nowIso: new Date(nowMs).toISOString(),
    horizonDays,
    totalSlots: sortedInputs.length,
    currentActive,
    targetMin,
    targetMax,
    steadyCostPerReset,
    drainCurve: {
      source: drainCurve.source,
      lookbackDays: drainCurve.lookbackDays,
      avgPctPerHour: drainCurve.avgPctPerHour,
      avgWeeklyDemand: drainCurve.avgWeeklyDemand,
      tokensPerQuotaWeek:
        drainCurve.tokensPerQuotaWeek !== null
          ? drainCurve.tokensPerQuotaWeek *
            (opts.usageMultipliers ? usageMultiplierAt(opts.usageMultipliers, provider, nowMs) : 1)
          : null,
    },
    accounts: accountRecs,
    schedule,
    charges,
    minActive,
    ...(rotation ? { budget: rotation.estimate } : {}),
    burnSprints,
    plannedCostPerReset: plannedTotalUsableResets > 0 ? plannedTotalCost / plannedTotalUsableResets : null,
    plannedCyclesCount,
    plannedFiveResetCycles,
    staggerNow,
    staggerTarget,
    warnings,
  };
}

// ------------------------------------------------------------ 5-hour session cap

const FIVE_HOUR_ROUND_MS = 10 * MINUTE_MS;
const FIVE_HOUR_MIN_SESSION_USE = 25;
const FIVE_HOUR_RECENT_WINDOW_MS = 48 * HOUR_MS;
const FIVE_HOUR_LOOKBACK_MS = 7 * DAY_MS;
const FIVE_HOUR_ACTIVE_TOLERANCE_MS = 15 * MINUTE_MS;

function medianNumber(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Measures the share of weekly quota (0..100%) that one full 5-hour window allows,
 * mirroring CLIProxyAPI's `quotaHistorySessionShare`: pairs five_hour and seven_day
 * samples collected at the same timestamp, groups by rounded 5h reset, and takes the
 * median over recent (<=48h) sessions that grew by >=25% within one weekly window.
 */
export function measureFiveHourSharePct(
  fiveHourSamples: readonly QuotaPoint[],
  sevenDaySamples: readonly QuotaPoint[],
  nowMs: number,
): number | null {
  if (fiveHourSamples.length === 0 || sevenDaySamples.length === 0) return null;
  const sevenByTs = new Map<number, QuotaPoint>();
  for (const s of sevenDaySamples) sevenByTs.set(s.tsMs, s);

  const sessions = new Map<
    number,
    {
      first5: number;
      last5: number;
      first7: number;
      last7: number;
      weeklyKey: number;
      sameWeek: boolean;
      lastTs: number;
    }
  >();
  for (const f of fiveHourSamples) {
    if (f.resetAtMs === null || f.resetAtMs <= 0) continue;
    const w = sevenByTs.get(f.tsMs);
    if (!w || w.resetAtMs === null || w.resetAtMs <= 0) continue;
    const key = Math.round(f.resetAtMs / FIVE_HOUR_ROUND_MS);
    const weeklyKey = Math.round(w.resetAtMs / FIVE_HOUR_ROUND_MS);
    let entry = sessions.get(key);
    if (!entry) {
      entry = {
        first5: f.usedPct,
        last5: f.usedPct,
        first7: w.usedPct,
        last7: w.usedPct,
        weeklyKey,
        sameWeek: true,
        lastTs: f.tsMs,
      };
      sessions.set(key, entry);
    } else {
      if (weeklyKey !== entry.weeklyKey) entry.sameWeek = false;
      entry.last5 = f.usedPct;
      entry.last7 = w.usedPct;
      entry.lastTs = f.tsMs;
    }
  }

  const ordered = [...sessions.values()].sort((a, b) => a.lastTs - b.lastTs);
  const recentCutoff = nowMs - FIVE_HOUR_RECENT_WINDOW_MS;
  const recent: number[] = [];
  let latest: number | null = null;
  for (const s of ordered) {
    const use5 = s.last5 - s.first5;
    const use7 = s.last7 - s.first7;
    if (!s.sameWeek || use5 < FIVE_HOUR_MIN_SESSION_USE || use7 < 0) continue;
    const share = Math.min(100, (100 * use7) / use5);
    if (share <= 0) continue;
    latest = share;
    if (s.lastTs >= recentCutoff) recent.push(share);
  }
  if (recent.length > 0) return Math.round(medianNumber(recent) * 100) / 100;
  return latest !== null ? Math.round(latest * 100) / 100 : null;
}

/**
 * Computes the maximum weekly quota percentage burnable during `[startMs, endMs)`
 * under 5-hour session limits and single-account burn-rate limits, and any
 * guaranteed unburnable ("lost") percentage.
 */
export function computeFiveHourBurnCap(opts: {
  quotaPct: number;
  startMs: number;
  endMs: number;
  nowMs: number;
  fiveHourSharePct?: number | null;
  latestFiveHourUsedPct?: number | null;
  latestFiveHourResetAtMs?: number | null;
  currentBurnPctPerHour?: number | null;
}): {
  sessionCapPctPerHour: number | null;
  maxBurnablePct: number | null;
  lostPct: number;
} {
  const quotaPct = Math.max(0, Math.min(100, opts.quotaPct));
  const share =
    opts.fiveHourSharePct !== null &&
    opts.fiveHourSharePct !== undefined &&
    Number.isFinite(opts.fiveHourSharePct) &&
    opts.fiveHourSharePct > 0
      ? opts.fiveHourSharePct
      : null;
  const sessionCapPctPerHour = share !== null ? Math.round((share / 5) * 10) / 10 : null;
  const runwayMs = Math.max(0, opts.endMs - opts.startMs);
  if (runwayMs <= 0) {
    return {
      sessionCapPctPerHour,
      maxBurnablePct: share !== null || quotaPct > 0 ? 0 : null,
      lostPct: quotaPct,
    };
  }

  const activeNow = opts.startMs <= opts.nowMs && opts.nowMs < opts.endMs;
  const liveBurn =
    activeNow &&
    opts.currentBurnPctPerHour !== null &&
    opts.currentBurnPctPerHour !== undefined &&
    Number.isFinite(opts.currentBurnPctPerHour)
      ? Math.max(0, opts.currentBurnPctPerHour)
      : 0;
  const maxRatePctPerHour = Math.max(MAX_SINGLE_ACCOUNT_BURN_PCT_PER_HOUR, liveBurn);

  let capPct: number;
  if (
    share !== null &&
    activeNow &&
    opts.latestFiveHourResetAtMs !== null &&
    opts.latestFiveHourResetAtMs !== undefined &&
    opts.latestFiveHourResetAtMs > opts.nowMs &&
    opts.latestFiveHourUsedPct !== null &&
    opts.latestFiveHourUsedPct !== undefined
  ) {
    const firstWindowHours = Math.max(0, Math.min(opts.endMs, opts.latestFiveHourResetAtMs) - opts.nowMs) / HOUR_MS;
    const firstRoom = (share * Math.max(0, 100 - opts.latestFiveHourUsedPct)) / 100;
    const firstBurnable = Math.min(firstRoom, firstWindowHours * maxRatePctPerHour);
    const afterMs = Math.max(0, opts.endMs - opts.latestFiveHourResetAtMs);
    const afterBurnable = afterMs > 0 ? maxBurnablePctForRunway(afterMs, share, maxRatePctPerHour) : 0;
    capPct = Math.min(100, firstBurnable + afterBurnable);
  } else {
    const effectiveRunwayMs = activeNow ? Math.max(0, opts.endMs - opts.nowMs) : runwayMs;
    capPct = maxBurnablePctForRunway(effectiveRunwayMs, share, maxRatePctPerHour);
  }

  const maxBurnablePct = Math.min(quotaPct, capPct);
  const lostPct = Math.max(0, quotaPct - maxBurnablePct);
  return {
    sessionCapPctPerHour,
    maxBurnablePct: share !== null || lostPct > 0 ? maxBurnablePct : null,
    lostPct,
  };
}

// ------------------------------------------------------------ DB loader

export async function buildSubscriptionPlans(
  sql: Db,
  opts: {
    provider?: string | null;
    forecast?: { inputs: SubscriptionInputs; subscriptions: readonly AdminSubscription[] };
    inputs?: Promise<SubscriptionInputs>;
    paidHistory?: Promise<readonly AccountSummary[]> | readonly AccountSummary[];
    target?: TargetRange | SubscriptionTargets | null;
    horizonDays?: number;
    nowMs?: number;
  } = {},
): Promise<ProviderPlan[]> {
  const nowMs = opts.nowMs ?? Date.now();
  const providerFilter = opts.provider?.trim().toLowerCase() || null;

  const usageMultipliers = await loadUsageMultipliers(sql);

  const inputs = opts.forecast?.inputs ?? (await (opts.inputs ?? loadSubscriptionInputs(sql)));
  const { subRows, sampleRows } = inputs;
  // Both reminder and card paths use the same paid dates, including lapsed
  // periods. Don't add a history lookup for existing range-only installations.
  const hasBudgets = opts.target && ("budget" in opts.target || Object.values(opts.target).some((t) => t?.budget));
  const paidHistory = hasBudgets
    ? await (opts.paidHistory ??
        listSubscriptions(sql, nowMs, {
          inputs: Promise.resolve(inputs),
          includeHistoryOnly: true,
          includeEventStats: false,
        }))
    : [];
  const budgetAccounts = new Map(paidHistory.map((s) => [`${s.provider.toLowerCase()}\0${s.source}`, s]));
  const forecastByKey =
    opts.forecast && new Map(opts.forecast.subscriptions.map((s) => [`${s.provider.toLowerCase()}\0${s.source}`, s]));

  const fiveHourSinceIso = new Date(nowMs - FIVE_HOUR_LOOKBACK_MS).toISOString();
  const fiveHourRows = await sql<Record<string, unknown>[]>`
    select provider, source, ts, used_pct::float8 as used_pct, reset_at, plan
    from quota_samples
    where window_id = 'five_hour'
      and ts >= ${fiveHourSinceIso}
    order by provider, source, ts`;

  // Group samples by (provider, source)
  const samplesByKey = new Map<string, QuotaPoint[]>();
  const fiveHourByKey = new Map<string, QuotaPoint[]>();
  const providersSeen = new Set<string>();
  for (const r of sampleRows) {
    const p = String(r.provider).trim().toLowerCase();
    const s = String(r.source).trim();
    if (!p || !s) continue;
    if (providerFilter && providerFilter !== "all" && p !== providerFilter) continue;
    providersSeen.add(p);
    const key = `${p}\0${s}`;
    let list = samplesByKey.get(key);
    if (!list) samplesByKey.set(key, (list = []));
    list.push({
      tsMs: toMs(r.ts),
      usedPct: num(r.used_pct),
      resetAtMs: toMsOrNull(r.reset_at),
      plan: r.plan ? String(r.plan) : null,
    });
  }
  for (const r of fiveHourRows) {
    const p = String(r.provider).trim().toLowerCase();
    const s = String(r.source).trim();
    if (!p || !s) continue;
    if (providerFilter && providerFilter !== "all" && p !== providerFilter) continue;
    const key = `${p}\0${s}`;
    let list = fiveHourByKey.get(key);
    if (!list) fiveHourByKey.set(key, (list = []));
    list.push({
      tsMs: toMs(r.ts),
      usedPct: num(r.used_pct),
      resetAtMs: toMsOrNull(r.reset_at),
      plan: r.plan ? String(r.plan) : null,
    });
  }

  const subsByKey = new Map<string, Record<string, unknown>>();
  for (const r of subRows) {
    const p = String(r.provider).trim().toLowerCase();
    const s = String(r.source).trim();
    if (!p || !s) continue;
    if (providerFilter && providerFilter !== "all" && p !== providerFilter) continue;
    providersSeen.add(p);
    subsByKey.set(`${p}\0${s}`, r);
  }

  // Group accounts by provider.
  const inputsByProvider = new Map<string, PlanAccountInput[]>();
  const endsAtByKey = new Map<string, number | null>();
  const planByKey = new Map<string, string | null>();
  const allKeys = new Set([...samplesByKey.keys(), ...subsByKey.keys()]);
  for (const key of allKeys) {
    const [provider, source] = key.split("\0") as [string, string];
    const sub = subsByKey.get(key);

    const budgetAccount = resolveProviderTarget(opts.target, provider)?.budget ? budgetAccounts.get(key) : undefined;
    if (budgetAccount?.historyOnly) continue;
    const forecast = budgetAccount ?? forecastByKey?.get(key);
    if (forecastByKey && (!forecast || !resolveProviderTarget(opts.target, provider))) continue;
    const rawSamples = samplesByKey.get(key) ?? [];
    const clean = filterGlitchSamples(rawSamples);
    const segments = extractTierSegments(clean, provider);
    const explicitBillingDay =
      sub && sub.billing_day !== null && sub.billing_day !== undefined ? num(sub.billing_day) : null;
    const subUpdatedAtMs = sub ? toMsOrNull(sub.updated_at) : null;
    const cancelledAtMs = sub ? toMsOrNull(sub.cancelled_at) : null;
    const { billingDay, inferredFromUpgrade } = resolveEffectiveBillingDay(
      provider,
      explicitBillingDay,
      subUpdatedAtMs,
      segments,
      cancelledAtMs,
    );
    const effectiveDay = (forecast ? forecast.billingDay : billingDay) ?? 1;
    const endsAtMs = subscriptionEndsAtMs(cancelledAtMs, effectiveDay);
    endsAtByKey.set(key, endsAtMs);

    let upgradeTimeOfDayMs: number | null = null;
    if (inferredFromUpgrade) {
      let latestUpgradeMs: number | null = null;
      for (const seg of segments) {
        if (seg.isUpgrade && (cancelledAtMs === null || seg.startMs <= cancelledAtMs)) latestUpgradeMs = seg.startMs;
      }
      if (latestUpgradeMs !== null) {
        const d = new Date(latestUpgradeMs);
        upgradeTimeOfDayMs = d.getUTCHours() * HOUR_MS + d.getUTCMinutes() * MINUTE_MS + d.getUTCSeconds() * 1000;
      }
    }

    let latestPlan: string | null = null;
    for (const pt of clean) {
      const pl = canonicalPlan(provider, pt.plan);
      if (pl && pl !== "max") latestPlan = pl;
    }
    const rawExplicitPlan = sub?.plan ? String(sub.plan) : null;
    const rawExplicitCost = sub ? numOrNull(sub.monthly_cost_usd) : null;
    const { explicitPlan: effectiveExplicitPlan, explicitMonthlyCost: effectiveExplicitCost } =
      resolveEffectivePlanOverride(rawExplicitPlan, rawExplicitCost, subUpdatedAtMs, segments);
    const explicitPlan = canonicalPlan(provider, effectiveExplicitPlan) || null;
    const plan =
      (forecast?.plan ? canonicalPlan(provider, forecast.plan) || null : null) ??
      (explicitPlan || latestPlan || canonicalPlan(provider, clean[clean.length - 1]?.plan) || null);
    planByKey.set(key, plan);
    const monthlyCostUsd = forecast
      ? forecast.monthlyCostUsd
      : (effectiveExplicitCost ?? defaultPlanMonthlyCost(provider, plan));
    if (monthlyCostUsd === null || monthlyCostUsd <= 0) continue;

    let resetAnchorMs: number | null = null;
    for (let i = clean.length - 1; i >= 0; i--) {
      if (clean[i]!.resetAtMs !== null) {
        resetAnchorMs = snapResetMs(clean[i]!.resetAtMs!);
        break;
      }
    }
    const latest = clean[clean.length - 1];
    const fiveHourSamples = fiveHourByKey.get(key) ?? [];
    const latestFiveHour = fiveHourSamples[fiveHourSamples.length - 1] ?? null;
    const isFiveHourLimited =
      latest !== undefined &&
      latestFiveHour !== null &&
      latestFiveHour.tsMs >= latest.tsMs - FIVE_HOUR_ACTIVE_TOLERANCE_MS;
    const measuredShare = isFiveHourLimited ? measureFiveHourSharePct(fiveHourSamples, clean, nowMs) : null;

    let list = inputsByProvider.get(provider);
    if (!list) inputsByProvider.set(provider, (list = []));
    list.push({
      provider,
      source,
      plan,
      monthlyCostUsd,
      billingDay: effectiveDay,
      billingDayInferred: inferredFromUpgrade,
      upgradeTimeOfDayMs,
      cancelledAtMs,
      endsAtMs,
      resetAnchorMs,
      latestUsedPct: latest ? latest.usedPct : null,
      latestSampleMs: latest ? latest.tsMs : null,
      fiveHourSharePct: isFiveHourLimited ? measuredShare : null,
      latestFiveHourUsedPct: isFiveHourLimited && latestFiveHour ? latestFiveHour.usedPct : null,
      latestFiveHourResetAtMs: isFiveHourLimited && latestFiveHour ? latestFiveHour.resetAtMs : null,
    });
  }

  // Last-hour pool burn, computed exactly like the board's "Burn · last hour" card (same 14-day sample window).
  const poolSampleFromMs = nowMs - POOL_SAMPLE_LOOKBACK_MS;
  const poolInputs: PoolAccountInput[] = [];
  for (const key of allKeys) {
    const [provider, source] = key.split("\0") as [string, string];
    const sub = subsByKey.get(key);
    const resolvedPlan = planByKey.get(key);
    poolInputs.push({
      provider,
      source,
      explicitPlan: resolvedPlan !== undefined ? resolvedPlan : sub?.plan ? String(sub.plan) : null,
      endsAtMs: endsAtByKey.get(key) ?? null,
      ...(resolvedPlan === undefined ? { subUpdatedAtMs: sub ? toMsOrNull(sub.updated_at) : null } : {}),
      samples: (samplesByKey.get(key) ?? []).filter((pt) => pt.tsMs >= poolSampleFromMs),
    });
  }
  const liveBurn = currentPoolBurnRates(poolInputs, nowMs);
  for (const [provider, accounts] of inputsByProvider) {
    const rates = liveBurn.get(provider);
    for (const acc of accounts) acc.currentBurnPctPerHour = rates?.get(acc.source) ?? null;
  }

  // Idle 5h-limited accounts borrow the median measured 5h share of sibling accounts on the same (provider, plan) or provider.
  for (const [provider, accounts] of inputsByProvider) {
    const byPlan = new Map<string, number[]>();
    const allProvider: number[] = [];
    for (const acc of accounts) {
      if (acc.fiveHourSharePct !== null && acc.fiveHourSharePct !== undefined && acc.fiveHourSharePct > 0) {
        allProvider.push(acc.fiveHourSharePct);
        const pk = acc.plan ?? "";
        let list = byPlan.get(pk);
        if (!list) byPlan.set(pk, (list = []));
        list.push(acc.fiveHourSharePct);
      }
    }
    if (allProvider.length === 0) continue;
    for (const acc of accounts) {
      if (acc.latestFiveHourUsedPct === null || acc.latestFiveHourUsedPct === undefined) continue;
      if (acc.fiveHourSharePct !== null && acc.fiveHourSharePct !== undefined && acc.fiveHourSharePct > 0) continue;
      const peers = byPlan.get(acc.plan ?? "") ?? allProvider;
      acc.fiveHourSharePct = Math.round(medianNumber(peers.length > 0 ? peers : allProvider) * 100) / 100;
    }
    void provider;
  }

  // Choose providers to plan: explicit filter, else default to providers with >= 2 accounts (or all if none have >= 2),
  // plus any provider with a rotation budget or an ending usage-multiplier promo.
  let providers = [...inputsByProvider.keys()].sort();
  if (!providerFilter) {
    const hasMultiple = (p: string) => (inputsByProvider.get(p)?.length ?? 0) >= 2;
    const hasEndingPromo = (p: string) => endingUsagePromosFor(usageMultipliers, p, nowMs, nowMs + WEEK_MS).length > 0;
    if (providers.some(hasMultiple))
      providers = providers.filter(
        (p) => hasMultiple(p) || resolveProviderTarget(opts.target, p)?.budget || hasEndingPromo(p),
      );
  }

  // Pull hourly burn curve per provider over the last 21 days.
  const lookbackStartIso = new Date(nowMs - BURN_LOOKBACK_DAYS * DAY_MS).toISOString();
  const plans: ProviderPlan[] = [];
  for (const provider of providers) {
    const accounts = inputsByProvider.get(provider) ?? [];
    if (accounts.length === 0) continue;

    // Prefer the 15m rollup table (fast ~10ms), falling back to raw events when empty.
    // Normalize historical tokens by usage_multiplier so the baseline rate represents 1x,
    // then planProviderSubscriptions scales each sprint window by its active multiplier.
    let burnRows = await sql<Record<string, unknown>[]>`
      select date_trunc('hour', bucket_utc at time zone 'UTC') as hr,
             coalesce(sum(quota_weeks), 0)::float8 * 100.0 as pct,
             coalesce(sum(total_tokens / usage_multiplier), 0)::float8 as tokens,
             coalesce(sum(quota_weeks), 0)::float8 as qw
      from events_bucket_rollup
      where lower(provider) = ${provider}
        and bucket_utc >= ${lookbackStartIso}
        and has_quota
      group by 1
      order by 1`;

    if (burnRows.length === 0) {
      burnRows = await sql<Record<string, unknown>[]>`
        select date_trunc('hour', ts at time zone 'UTC') as hr,
               coalesce(sum(quota_weeks), 0)::float8 * 100.0 as pct,
               coalesce(sum(total_tokens / usage_multiplier_at(provider, ts)), 0)::float8 as tokens,
               coalesce(sum(quota_weeks), 0)::float8 as qw
        from events
        where lower(provider) = ${provider}
          and ts >= ${lookbackStartIso}
          and quota_weeks is not null
        group by 1
        order by 1`;
    }

    // Count the whole meter for capacity, including quota outside proxy spend.
    if (provider === "codex") {
      const gaps = await sql<Record<string, unknown>[]>`
        select date_trunc('hour', ts at time zone 'UTC') as hr,
               sum(points) as pct, 0 as tokens, sum(points)/100 as qw
        from codex_quota_gaps
        where ts >= ${lookbackStartIso}
        group by 1`;
      burnRows.push(...gaps);
    }

    const hourlySeries: number[] = [];
    let totalTokensSum = 0;
    let totalQwSum = 0;
    if (burnRows.length > 0) {
      const byHr = new Map<number, number>();
      let minHr = Infinity;
      let maxHr = -Infinity;
      for (const r of burnRows) {
        // `date_trunc('hour', ts at time zone 'UTC')` returns timestamp without tz in UTC.
        const raw =
          r.hr instanceof Date
            ? r.hr.getTime()
            : Date.parse(String(r.hr).endsWith("Z") ? String(r.hr) : `${String(r.hr)}Z`);
        if (!Number.isFinite(raw)) continue;
        const h = Math.floor(raw / HOUR_MS) * HOUR_MS;
        byHr.set(h, (byHr.get(h) ?? 0) + num(r.pct));
        totalTokensSum += num(r.tokens);
        totalQwSum += num(r.qw);
        if (h < minHr) minHr = h;
        if (h > maxHr) maxHr = h;
      }
      if (Number.isFinite(minHr) && Number.isFinite(maxHr)) {
        for (let t = minHr; t <= maxHr; t += HOUR_MS) {
          hourlySeries.push(byHr.get(t) ?? 0);
        }
      }
    }

    const tokensPerQuotaWeek = totalQwSum > 0.1 && totalTokensSum > 0 ? totalTokensSum / totalQwSum : null;
    const drainCurve = buildDrainCurve(hourlySeries, BURN_LOOKBACK_DAYS, tokensPerQuotaWeek);
    plans.push(
      planProviderSubscriptions(provider, accounts, drainCurve, {
        nowMs,
        billingForecast: !!opts.forecast,
        paidHistory: paidHistory.filter((s) => s.provider.toLowerCase() === provider),
        target: resolveProviderTarget(opts.target, provider),
        horizonDays: opts.horizonDays,
        usageMultipliers,
      }),
    );
  }

  return plans;
}

// ------------------------------------------------------------ board UI projection

const BOARD_REMINDER_HORIZON_DAYS = 30;
const BOARD_SPRINT_HORIZON_DAYS = 30;

/**
 * Projects full provider plans into compact, UI-ready `burnSprints` and
 * actionable `reminders` for `Board` (GET /api/board).
 */
export function extractBoardSubscriptionOps(
  plans: readonly ProviderPlan[],
  nowMs: number,
  providersFilter: readonly string[] | null = null,
): { burnSprints: BurnSprintAlert[]; reminders: SubscriptionReminder[] } {
  const filterSet =
    providersFilter && providersFilter.length > 0 ? new Set(providersFilter.map((p) => p.trim().toLowerCase())) : null;

  const todayUtcMs = Date.UTC(
    new Date(nowMs).getUTCFullYear(),
    new Date(nowMs).getUTCMonth(),
    new Date(nowMs).getUTCDate(),
  );
  const sprintCutoffMs = nowMs + BOARD_SPRINT_HORIZON_DAYS * DAY_MS;
  const reminderCutoffMs = todayUtcMs + (BOARD_REMINDER_HORIZON_DAYS + 1) * DAY_MS;

  const burnSprints: BurnSprintAlert[] = [];
  const reminders: SubscriptionReminder[] = [];

  for (const plan of plans) {
    if (filterSet && !filterSet.has(plan.provider.toLowerCase())) continue;

    for (const b of plan.burnSprints) {
      if (b.endMs <= nowMs || b.startMs > sprintCutoffMs) continue;
      const cutoffHint =
        b.realAnchorRunwayHours !== null && b.realAnchorRunwayHours - b.runwayHours >= 6
          ? `${Math.round(b.runwayHours)}h worst case, estimated ${Math.round(b.realAnchorRunwayHours)}h`
          : null;
      burnSprints.push({
        provider: plan.provider,
        account: b.source,
        kind: b.kind,
        promoMultiplier: b.promoMultiplier,
        severity: b.severity,
        startAt: b.startIso,
        endAt: b.endIso,
        activeNow: b.startMs <= nowMs && nowMs < b.endMs,
        quotaPct: b.quotaPct,
        runwayHours: b.runwayHours,
        requiredPctPerHour: b.requiredPctPerHour,
        normalPctPerHour: b.normalPctPerHour,
        paceMultiplier: b.paceMultiplier,
        backlogPct: b.backlogPct,
        requiredTokens: b.requiredTokens,
        requiredTokensPerHour: b.requiredTokensPerHour,
        backlogTokens: b.backlogTokens,
        atRiskUsd: b.atRiskUsd,
        sessionCapPctPerHour: b.sessionCapPctPerHour,
        maxBurnablePct: b.maxBurnablePct,
        lostPct: b.lostPct,
        lostTokens: b.lostTokens,
        lostUsd: b.lostUsd,
        cutoffHint,
      });
    }

    for (const step of plan.schedule) {
      if (step.kind === "expires") continue;
      if (step.tsMs >= reminderCutoffMs) continue;

      const stepDayMs = Date.parse(`${step.date}T00:00:00Z`);
      const daysOut = Math.max(0, Math.round((stepDayMs - todayUtcMs) / DAY_MS));
      const urgency: SubscriptionReminder["urgency"] = daysOut === 0 ? "now" : daysOut <= 7 ? "soon" : "upcoming";

      const rangeParts = step.cycleLabel.includes("..") ? step.cycleLabel.split("..") : [];
      const endsDate = rangeParts.length === 2 ? rangeParts[1]! : null;
      const timingMatch = /\((before [^)]+)\)/.exec(step.note);
      const timingHint = timingMatch ? timingMatch[1]! : null;

      const resetPart =
        step.resetCount !== null && step.costPerReset !== null
          ? `${step.resetCount} resets ($${step.costPerReset.toFixed(2)}/reset)`
          : step.costPerReset !== null
            ? `$${step.costPerReset.toFixed(2)}/reset`
            : null;

      let title: string;
      let detail: string;
      if (step.kind === "cancel") {
        title = `Cancel ${step.source}`;
        detail = [endsDate ? `Ends ${endsDate}` : null, resetPart].filter(Boolean).join(" · ") || step.note;
      } else if (step.kind === "resubscribe") {
        title = `Resubscribe ${step.source}`;
        const isBridge = step.note.includes("2-mo bridge");
        const prefix = isBridge
          ? endsDate
            ? `2-mo bridge -> ${endsDate}`
            : "2-mo bridge"
          : endsDate
            ? `Resubscribe & cancel for ${endsDate}`
            : "Resubscribe & cancel";
        detail = [prefix, resetPart].filter(Boolean).join(" · ");
      } else {
        title = `Keep ${step.source} active`;
        detail = [step.note.replaceAll("->", "→"), resetPart].filter(Boolean).join(" · ");
      }

      reminders.push({
        id: `${plan.provider}:${step.kind}:${step.source}:${step.date}`,
        provider: plan.provider,
        account: step.source,
        action: step.kind,
        urgency,
        dueDate: step.date,
        title,
        detail,
        endsDate,
        resetCount: step.resetCount,
        costPerReset: step.costPerReset !== null ? Math.round(step.costPerReset * 100) / 100 : null,
        timingHint,
      });
    }
  }

  burnSprints.sort(
    (a, b) =>
      Date.parse(a.startAt) - Date.parse(b.startAt) ||
      Date.parse(a.endAt) - Date.parse(b.endAt) ||
      a.account.localeCompare(b.account),
  );
  reminders.sort(
    (a, b) =>
      a.dueDate.localeCompare(b.dueDate) || a.action.localeCompare(b.action) || a.account.localeCompare(b.account),
  );

  return { burnSprints, reminders };
}

/** Loads subscription plans from Postgres and projects them to `Board` reminders and burn sprints. */
export async function buildBoardSubscriptionOps(
  sql: Db,
  opts: {
    nowMs?: number;
    providers?: readonly string[] | null;
    inputs?: Promise<SubscriptionInputs>;
    paidHistory?: Promise<readonly AccountSummary[]>;
    target?: TargetRange | SubscriptionTargets | null;
  } = {},
): Promise<{ burnSprints: BurnSprintAlert[]; reminders: SubscriptionReminder[] }> {
  const nowMs = opts.nowMs ?? Date.now();
  // If `target` names specific providers (e.g. `claude:5-6` without a `*` wildcard),
  // scope board reminders/sprints to those providers so intentionally winding-down
  // providers aren't pushed back toward a rotation target.
  let targetProviders: string[] | null = null;
  if (opts.target && !("min" in opts.target)) {
    const keys = Object.keys(opts.target);
    if (keys.length > 0 && !keys.includes("*")) {
      targetProviders = keys;
    }
  }
  const effectiveProviders =
    opts.providers && opts.providers.length > 0
      ? targetProviders
        ? opts.providers.filter((p) => targetProviders!.includes(p.toLowerCase()))
        : [...opts.providers]
      : targetProviders;
  if (effectiveProviders !== null && effectiveProviders.length === 0) {
    return { burnSprints: [], reminders: [] };
  }

  const plans = await buildSubscriptionPlans(sql, {
    provider: effectiveProviders && effectiveProviders.length === 1 ? effectiveProviders[0]! : "all",
    target: opts.target ?? null,
    horizonDays: 60,
    inputs: opts.inputs,
    paidHistory: opts.paidHistory,
    nowMs,
  });
  return extractBoardSubscriptionOps(plans, nowMs, effectiveProviders);
}
