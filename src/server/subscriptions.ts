// Subscription-based real cost accounting.
//
// Translates flat monthly subscription costs (Claude Max/Pro, Codex Pro/Plus, ...)
// into per-event subscription spend:
//
//   1. Billing-cycle supply: each account's monthly price is divided by the
//      effective weekly quotas supplied during its billing cycle (exact calendar
//      days / 7, plus any mid-window bonus resets or early resets observed in
//      quota history).
//   2. Quota attribution: for each account, observed weekly quota increments
//      (from per-event response headers merged with CLIProxyAPI's quota history)
//      are split across the events that caused each tick, weighted by empirical
//      per-model API cost multipliers fitted from observed 5% quota bins.
//      For Codex, use the forwarded speed to estimate proxy consumption
//      and separate unexplained quota before charging eligible events.
//   3. Persistence: `quota_weeks` and `sub_cost_usd` are written back onto
//      `events` so board queries and POST /api/sql stay fast and consistent.

import { canUncancel } from "../shared/api.ts";
import { CodexAttribution, type CodexAccount, type CodexHistory } from "./codex-attribution.ts";
import { CodexMeter } from "./codex-meter.ts";
import { getMeta, num, numOrNull, setMeta, type Db } from "./db.ts";
import { UsageError } from "./keys.ts";
import type { ProxyClient, QuotaHistoryAccount, QuotaHistoryResponse } from "./proxy.ts";
import { ensureRollupsFresh, ROLLUP_API_COST_SQL } from "./rollups.ts";
import { loadSubscriptionPeriods, periodAt, setPeriodStart, type SubscriptionPeriod } from "./subscription-periods.ts";
import { loadUsageMultipliers, usageMultiplierFnFor, type UsageMultiplierWindow } from "./usage-multipliers.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const WEEK_MS = 7 * DAY_MS;

/** Two reset timestamps within this window are the same scheduled reset (handles jitter). */
const RESET_MERGE_MS = 10 * 60_000;
/** Minimum downward drop (percentage points) treated as a real reset rather than API/header noise. */
const RESET_DROP_THRESHOLD = 5.0;
/** A reset_at shift must occur at least this early before prev_reset_at to count as an early reset. */
const EARLY_RESET_MARGIN_MS = HOUR_MS;
/** Stale in-flight responses may carry pre-reset utilization for a short window after a mid-window reset. */
const STALE_POST_RESET_MS = 60_000;
/** Max span of a transient wrong-pool / phantom-reset glitch before the real window resumes. */
const GLITCH_REVERT_WINDOW_MS = 45 * 60_000;
/** Max lag between a plan-less event header showing a tier-upgrade drop and the next quota poll carrying the new plan. */
const TIER_CHANGE_LOOKAHEAD_MS = 15 * 60_000;
/** Maximum pull range accepted by CLIProxyAPI /v8/management/quota/history. */
const PROXY_HISTORY_MAX_DAYS = 45;
/** Overlap window on incremental quota history syncs (avoids re-upserting 48h of unchanged rows every 5m). */
const PROXY_HISTORY_OVERLAP_MS = 2 * HOUR_MS;
const LAST_SYNC_KEY = "subscriptions.quota_synced_at";
const APPLIED_WEIGHTS_KEY = "subscriptions.applied_weights_v1";
const SEVEN_DAY_WINDOW = "seven_day";
/** Debounce window for collector-triggered incremental subscription updates. */
const NUDGE_DEBOUNCE_MS = 60_000;
/** Keep checkpoints at least this far behind now so transient drops / late headers never cross them. */
const CHECKPOINT_SAFETY_MS = 2 * 60_000;
/** How often the background daemon checks whether newly fitted rolling model weights drifted materially. */
const WEIGHT_REFIT_INTERVAL_MS = HOUR_MS;
/** Minimum relative drift in fitted weights before updating the active epoch in the daemon. */
const WEIGHT_DRIFT_THRESHOLD = 0.02;
/** Weekly UTC epochs keep closed historical epochs frozen while new epochs adapt to model/quota shifts. */
const WEIGHT_EPOCH_MS = WEEK_MS;
/** Trailing lookback window used to fit per-epoch model weights. */
const WEIGHT_WINDOW_MS = 14 * DAY_MS;
/** Exponential recency half-life within the rolling weight window (newer chunks weigh more than 2-week-old chunks). */
const WEIGHT_HALF_LIFE_MS = 7 * DAY_MS;
/** Minimum interior ~5% quota chunks required before fitting relative per-model multipliers. */
const WEIGHT_MIN_CHUNKS = 6;
/** Recent event fetch span for lightweight periodic weight-drift checks (covers active epoch + full 14d lookback). */
const WEIGHT_LOOKBACK_FETCH_MS = WEIGHT_WINDOW_MS + WEIGHT_EPOCH_MS;
/** Schema tag embedded in `subscriptions.applied_weights_v1` so upgrades invalidate pre-multiplier cached weights. */
const APPLIED_WEIGHTS_SCHEMA = "rolling-14d-v2";
/** Anti-churn thresholds for events still inside an open (un-ticked) trailing batch. */
const TRAILING_QUOTA_EPSILON = 1e-4;
const TRAILING_COST_EPSILON = 0.005;

/** Default monthly USD price for known OAuth subscription plans when not explicitly overridden. */
const DEFAULT_PLAN_PRICES: Record<string, Record<string, number>> = {
  claude: {
    max20: 200,
    max5: 100,
    max: 200,
    pro: 20,
  },
  codex: {
    promax: 500,
    pro: 200,
    prolite: 100,
    team: 30,
    plus: 20,
  },
  antigravity: {
    ultra: 200,
    pro: 20,
    free: 0,
  },
};

const CODEX_PLAN_ALIASES: Record<string, string> = {
  promax: "promax",
  "pro-max": "promax",
  pro_max: "promax",
  pro500: "promax",
  "pro-500": "promax",
  pro_500: "promax",
  prolite: "prolite",
  "pro-lite": "prolite",
  pro_lite: "prolite",
  pro100: "prolite",
  "pro-100": "prolite",
  pro_100: "prolite",
  self_serve_business_prolite: "prolite",
};

/** Normalizes plan aliases (e.g. Codex `pro_max`/`pro500` -> `promax`, `pro_lite` -> `prolite`). */
export function canonicalPlan(provider: string | null | undefined, plan: string | null | undefined): string {
  const pl = (plan ?? "").trim().toLowerCase();
  if (!pl) return "";
  const p = (provider ?? "").trim().toLowerCase();
  if (!p || p === "codex") {
    const mapped = CODEX_PLAN_ALIASES[pl];
    if (mapped) return mapped;
  }
  return pl;
}

/** Preserves full millisecond precision when Bun SQL returns Date instances. */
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

export function defaultPlanMonthlyCost(provider: string, plan: string | null | undefined): number | null {
  if (!plan) return null;
  const p = provider.trim().toLowerCase();
  const pl = canonicalPlan(p, plan);
  const price = DEFAULT_PLAN_PRICES[p]?.[pl];
  return price === undefined ? null : price;
}

/** True when two plan strings represent a real tier change rather than a label refinement (max -> max20). */
export function isPlanTierChange(
  prevPlan: string | null | undefined,
  nextPlan: string | null | undefined,
  provider?: string | null,
): boolean {
  const a = canonicalPlan(provider, prevPlan);
  const b = canonicalPlan(provider, nextPlan);
  if (!a || !b || a === b) return false;
  if (a === "max" && (b === "max5" || b === "max20")) return false;
  if (b === "max" && (a === "max5" || a === "max20")) return false;
  return true;
}

// ------------------------------------------------------------ billing cycles

export interface BillingCycle {
  /** ISO date of cycle start (UTC), e.g. "2026-11-18". */
  key: string;
  startMs: number;
  endMs: number;
  days: number;
  scheduledWeeks: number;
}

function daysInUtcMonth(year: number, monthIndex: number): number {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

function cycleAnchorMs(year: number, monthIndex: number, billingDay: number): number {
  const clamped = Math.min(billingDay, daysInUtcMonth(year, monthIndex));
  return Date.UTC(year, monthIndex, clamped, 0, 0, 0, 0);
}

/**
 * Returns the UTC billing cycle `[startMs, endMs)` containing `tsMs`.
 * `billingDay` is 1..31 (null defaults to 1, i.e. calendar month). Days past
 * a short month's end (e.g. 31 in February) clamp to the last day of that month.
 */
export function billingCycleFor(tsMs: number, billingDay: number | null): BillingCycle {
  const day = billingDay !== null && billingDay >= 1 && billingDay <= 31 ? Math.trunc(billingDay) : 1;
  const d = new Date(tsMs);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const thisAnchor = cycleAnchorMs(y, m, day);
  let startMs: number;
  let endMs: number;
  if (tsMs >= thisAnchor) {
    startMs = thisAnchor;
    const nextY = m === 11 ? y + 1 : y;
    const nextM = m === 11 ? 0 : m + 1;
    endMs = cycleAnchorMs(nextY, nextM, day);
  } else {
    endMs = thisAnchor;
    const prevY = m === 0 ? y - 1 : y;
    const prevM = m === 0 ? 11 : m - 1;
    startMs = cycleAnchorMs(prevY, prevM, day);
  }
  const days = (endMs - startMs) / DAY_MS;
  return {
    key: new Date(startMs).toISOString().slice(0, 10),
    startMs,
    endMs,
    days,
    scheduledWeeks: days / 7,
  };
}

/**
 * Derives the exclusive UTC end timestamp of a cancelled subscription's final
 * paid billing cycle. Returns `null` when the subscription is not cancelled.
 */
export function subscriptionEndsAtMs(
  cancelledAtMs: number | null | undefined,
  billingDay: number | null,
): number | null {
  if (cancelledAtMs === null || cancelledAtMs === undefined || !Number.isFinite(cancelledAtMs)) return null;
  return billingCycleFor(cancelledAtMs, billingDay).endMs;
}

// ------------------------------------------------------------ reset & cycle analysis

export interface QuotaPoint {
  tsMs: number;
  usedPct: number;
  resetAtMs: number | null;
  plan?: string | null;
}

export interface DetectedReset {
  tsMs: number;
  kind: "mid-window" | "early" | "upgrade";
  fromPct: number;
  toPct: number;
  bonusWeeks: number;
  cycleKey: string;
}

export interface TierSegment {
  plan: string;
  /** Timestamp when this tier started (first sample on this tier, or upgrade transition timestamp). */
  startMs: number;
  /** Timestamp when a later tier replaced this one, or null for the latest/active tier. */
  endMs: number | null;
  /** Next weekly reset timestamp observed when this tier began. */
  startResetAtMs: number | null;
  /** Weekly utilization observed at the first point of this tier. */
  startUsedPct: number;
  /** True when this segment began via an upgrade to a higher monthly-cost tier. */
  isUpgrade: boolean;
  /** True when weekly utilization reset upon entering this tier. */
  resetOnStart: boolean;
}

export interface CyclePricing {
  cycle: BillingCycle;
  plan: string | null;
  monthlyCostUsd: number | null;
  bonusWeeks: number;
  effectiveWeeks: number;
  costPerWeek: number | null;
  resets: DetectedReset[];
}

function isTransientDrop(points: readonly QuotaPoint[], index: number, highWater: number): boolean {
  const cur = points[index]!;
  for (let j = index + 1; j < points.length && j <= index + 5; j++) {
    const nxt = points[j]!;
    if (nxt.tsMs - cur.tsMs > STALE_POST_RESET_MS) break;
    if (nxt.usedPct >= highWater - 1.0) return true;
    if (nxt.usedPct <= cur.usedPct + 2.0) return false;
  }
  return false;
}

/**
 * Strips short-lived phantom-reset / wrong-pool glitches from chronological quota
 * samples — e.g. an Antigravity fallback poll to `cloudcode-pa` reporting `usedPct=0`
 * and `resetAt=now+7d` right between two genuine `daily-cloudcode-pa` reads at
 * `usedPct=36%` with the real reset timestamp.
 *
 * A run of 1–3 dipped points (<= 45 min) is dropped only when a following sample
 * unambiguously reverts to both the pre-drop `resetAt` (±10 min) and pre-drop
 * utilization (`>= hw - 2`), so genuine resets and tier upgrades are never touched.
 */
function ensureSortedByTs<T extends QuotaPoint>(points: readonly T[]): readonly T[] {
  for (let i = 1; i < points.length; i++) {
    if (points[i]!.tsMs < points[i - 1]!.tsMs) {
      return [...points].sort((a, b) => a.tsMs - b.tsMs);
    }
  }
  return points;
}

export function filterGlitchSamples<T extends QuotaPoint>(points: readonly T[]): T[] {
  const sorted = ensureSortedByTs(points);
  if (sorted.length < 3) return [...sorted];
  const out: T[] = [];
  let hw: number | null = null;
  let curResetAtMs: number | null = null;

  for (let i = 0; i < sorted.length; i++) {
    const p = sorted[i]!;
    const drop = hw !== null ? hw - p.usedPct : 0;

    if (hw !== null && drop >= RESET_DROP_THRESHOLD) {
      let revertIdx = -1;
      for (let j = i + 1; j < sorted.length && j <= i + 4; j++) {
        const nxt = sorted[j]!;
        const span = nxt.tsMs - p.tsMs;
        if (span > GLITCH_REVERT_WINDOW_MS) break;
        const usedReverted = nxt.usedPct >= hw - 2.0;
        const resetReverted =
          curResetAtMs !== null && nxt.resetAtMs !== null
            ? Math.abs(nxt.resetAtMs - curResetAtMs) <= RESET_MERGE_MS
            : span <= STALE_POST_RESET_MS;
        if (usedReverted && resetReverted) {
          revertIdx = j;
          break;
        }
      }
      if (revertIdx !== -1) {
        i = revertIdx - 1;
        continue;
      }
    }

    out.push(p);
    const raAdvanced = curResetAtMs !== null && p.resetAtMs !== null && p.resetAtMs > curResetAtMs + RESET_MERGE_MS;
    if (raAdvanced) {
      hw = p.usedPct;
      curResetAtMs = p.resetAtMs;
    } else if (hw !== null && drop >= RESET_DROP_THRESHOLD) {
      hw = p.usedPct;
      if (p.resetAtMs !== null) curResetAtMs = p.resetAtMs;
    } else {
      hw = hw === null ? p.usedPct : Math.max(hw, p.usedPct);
      if (curResetAtMs === null && p.resetAtMs !== null) curResetAtMs = p.resetAtMs;
    }
  }
  return out;
}

function nextKnownPlan(points: readonly QuotaPoint[], index: number, maxLookaheadMs: number): string {
  const curTs = points[index]!.tsMs;
  for (let j = index + 1; j < points.length; j++) {
    const nxt = points[j]!;
    if (nxt.tsMs - curTs > maxLookaheadMs) break;
    const pl = nxt.plan?.trim().toLowerCase();
    if (pl) return pl;
  }
  return "";
}

/**
 * Extracts chronological tier segments (e.g. `pro -> max5 -> max20`) from
 * glitch-filtered quota observations, ignoring label refinements like
 * `max -> max20` and using plan lookahead for plan-less event headers that
 * precede a tier-upgrade poll.
 */
export function extractTierSegments(
  points: readonly QuotaPoint[],
  provider: string,
  opts?: { samplesAlreadyCleaned?: boolean },
): TierSegment[] {
  const sorted = opts?.samplesAlreadyCleaned ? points : filterGlitchSamples(points);
  const segments: TierSegment[] = [];
  let hw: number | null = null;
  let curResetAtMs: number | null = null;
  let lastPlan = "";
  let lastMidResetAtMs = -Infinity;
  let lastPreResetHw = 0;

  for (let i = 0; i < sorted.length; i++) {
    const p = sorted[i]!;
    const pPlan = canonicalPlan(provider, p.plan);

    if (curResetAtMs !== null && p.resetAtMs !== null && p.resetAtMs < curResetAtMs - RESET_MERGE_MS) {
      if (pPlan) lastPlan = pPlan;
      continue;
    }
    if (
      p.tsMs - lastMidResetAtMs <= STALE_POST_RESET_MS &&
      hw !== null &&
      p.usedPct >= lastPreResetHw - 2 &&
      p.usedPct > hw + 10
    ) {
      if (pPlan) lastPlan = pPlan;
      continue;
    }

    const raAdvanced = curResetAtMs !== null && p.resetAtMs !== null && p.resetAtMs > curResetAtMs + RESET_MERGE_MS;
    const drop = hw !== null ? hw - p.usedPct : 0;
    const inferredPlan =
      pPlan ||
      (drop >= RESET_DROP_THRESHOLD && lastPlan
        ? canonicalPlan(provider, nextKnownPlan(sorted, i, TIER_CHANGE_LOOKAHEAD_MS))
        : "");
    const nonTransientDrop = hw !== null && drop >= RESET_DROP_THRESHOLD && !isTransientDrop(sorted, i, hw);

    if (inferredPlan) {
      if (segments.length === 0) {
        segments.push({
          plan: inferredPlan,
          startMs: p.tsMs,
          endMs: null,
          startResetAtMs: p.resetAtMs,
          startUsedPct: p.usedPct,
          isUpgrade: false,
          resetOnStart: false,
        });
      } else {
        const cur = segments[segments.length - 1]!;
        if (isPlanTierChange(cur.plan, inferredPlan, provider)) {
          // Only trigger a tier transition on a plan-less point if the drop is genuine (not transient).
          if (pPlan || raAdvanced || nonTransientDrop) {
            cur.endMs = p.tsMs;
            const prevCost = defaultPlanMonthlyCost(provider, cur.plan);
            const nextCost = defaultPlanMonthlyCost(provider, inferredPlan);
            const isUpgrade = prevCost !== null && nextCost !== null && nextCost > prevCost;
            const resetOnStart = drop >= RESET_DROP_THRESHOLD || p.usedPct <= 10;
            segments.push({
              plan: inferredPlan,
              startMs: p.tsMs,
              endMs: null,
              startResetAtMs: p.resetAtMs,
              startUsedPct: p.usedPct,
              isUpgrade,
              resetOnStart,
            });
          }
        } else if (cur.plan === "max" && inferredPlan !== "max") {
          cur.plan = inferredPlan;
        }
      }
    }

    if (raAdvanced) {
      hw = p.usedPct;
      curResetAtMs = p.resetAtMs;
      if (inferredPlan) lastPlan = inferredPlan;
    } else if (nonTransientDrop) {
      lastMidResetAtMs = p.tsMs;
      lastPreResetHw = hw!;
      hw = p.usedPct;
      if (inferredPlan) lastPlan = inferredPlan;
    } else {
      hw = hw === null ? p.usedPct : Math.max(hw, p.usedPct);
      if (curResetAtMs === null && p.resetAtMs !== null) curResetAtMs = p.resetAtMs;
      if (pPlan) lastPlan = pPlan;
    }
  }
  return segments;
}

/**
 * Resolves the effective billing day for an account. When a subscription tier
 * upgrade occurred (e.g. Claude Pro -> Max5 -> Max20), Stripe/Anthropic resets
 * the billing anchor to the upgrade date; we adopt that date automatically
 * unless an explicit `billing_day` was saved *after* the upgrade.
 */
export function resolveEffectiveBillingDay(
  provider: string,
  explicitBillingDay: number | null,
  subUpdatedAtMs: number | null,
  segments: readonly TierSegment[],
  cancelledAtMs?: number | null,
): { billingDay: number | null; inferredFromUpgrade: boolean } {
  // Codex restarts weekly quota on upgrade but retains the monthly renewal date.
  if (provider === "codex") return { billingDay: explicitBillingDay, inferredFromUpgrade: false };
  let latestUpgradeTsMs: number | null = null;
  for (const seg of segments) {
    // Activity after cancellation (including a restart) cannot move the
    // renewal date of the term that was cancelled.
    if (seg.isUpgrade && (cancelledAtMs == null || seg.startMs <= cancelledAtMs)) latestUpgradeTsMs = seg.startMs;
  }
  if (latestUpgradeTsMs !== null) {
    const explicitlySetAfterUpgrade =
      explicitBillingDay !== null && subUpdatedAtMs !== null && subUpdatedAtMs > latestUpgradeTsMs;
    if (!explicitlySetAfterUpgrade) {
      return { billingDay: new Date(latestUpgradeTsMs).getUTCDate(), inferredFromUpgrade: true };
    }
  }
  return { billingDay: explicitBillingDay, inferredFromUpgrade: false };
}

/**
 * Resolves explicit `plan` / `monthly_cost_usd` overrides against observed tier
 * upgrades. When a subscription upgraded *after* the stored row was last edited
 * (e.g. Codex `pro` $200 saved earlier, then upgraded to `promax` $500), the
 * stale pre-upgrade override yields automatically to the new tier's plan and
 * default monthly price.
 */
export function resolveEffectivePlanOverride(
  explicitPlan: string | null,
  explicitMonthlyCost: number | null,
  subUpdatedAtMs: number | null,
  segments: readonly TierSegment[],
): { explicitPlan: string | null; explicitMonthlyCost: number | null } {
  let latestUpgradeTsMs: number | null = null;
  for (const seg of segments) {
    if (seg.isUpgrade) latestUpgradeTsMs = seg.startMs;
  }
  if (latestUpgradeTsMs !== null && subUpdatedAtMs !== null && subUpdatedAtMs < latestUpgradeTsMs) {
    return { explicitPlan: null, explicitMonthlyCost: null };
  }
  return { explicitPlan, explicitMonthlyCost };
}

/** Computes total weekly quota burned (sum of positive utilization deltas / 100) within `[startMs, endMs)`. */
function computeBurnedWeeksInRange(
  sorted: readonly QuotaPoint[],
  startMs: number,
  endMs: number,
  resetAtStart: boolean,
): number {
  let hw: number | null = resetAtStart ? 0 : null;
  let curResetAtMs: number | null = null;
  let lastMidResetAtMs = -Infinity;
  let lastPreResetHw = 0;
  let burned = 0;

  for (let i = 0; i < sorted.length; i++) {
    const p = sorted[i]!;
    if (p.tsMs >= endMs) break;
    if (p.tsMs < startMs) {
      if (!resetAtStart) {
        hw = p.usedPct;
        if (p.resetAtMs !== null) curResetAtMs = p.resetAtMs;
      }
      continue;
    }
    if (curResetAtMs !== null && p.resetAtMs !== null && p.resetAtMs < curResetAtMs - RESET_MERGE_MS) continue;
    if (
      p.tsMs - lastMidResetAtMs <= STALE_POST_RESET_MS &&
      hw !== null &&
      p.usedPct >= lastPreResetHw - 2 &&
      p.usedPct > hw + 10
    )
      continue;

    const raAdvanced = curResetAtMs !== null && p.resetAtMs !== null && p.resetAtMs > curResetAtMs + RESET_MERGE_MS;
    const drop = hw !== null ? hw - p.usedPct : 0;

    if (raAdvanced) {
      if (p.usedPct > 0) burned += p.usedPct / 100;
      hw = p.usedPct;
      curResetAtMs = p.resetAtMs;
    } else if (hw !== null && drop >= RESET_DROP_THRESHOLD && !isTransientDrop(sorted, i, hw)) {
      lastMidResetAtMs = p.tsMs;
      lastPreResetHw = hw;
      hw = p.usedPct;
    } else {
      if (hw === null) {
        hw = p.usedPct;
      } else if (p.usedPct > hw) {
        burned += (p.usedPct - hw) / 100;
        hw = p.usedPct;
      }
      if (curResetAtMs === null && p.resetAtMs !== null) curResetAtMs = p.resetAtMs;
    }
  }
  return burned;
}

/**
 * Resolves the effective plan for a point, preferring specific tiers (`max20`,
 * `max5`) over the legacy generic `"max"` label when later samples clarified it.
 */
function resolvePlanTimeline(
  points: readonly QuotaPoint[],
  fallbackPlan: string | null,
  provider?: string,
): string | null {
  let latestSpecific: string | null = null;
  for (const p of points) {
    const pl = canonicalPlan(provider, p.plan);
    if (pl && pl !== "max") latestSpecific = pl;
  }
  const fallback = canonicalPlan(provider, fallbackPlan);
  return latestSpecific || fallback || null;
}

/**
 * Walks an account's merged chronological weekly quota observations to detect
 * mid-window bonus resets (e.g. Claude full-reset / Fable givebacks) and early
 * resets (e.g. Codex resetting before its 7-day deadline), and computes the
 * exact cost per 100% weekly quota for each billing cycle.
 */
export function analyzeBillingCycles(
  points: readonly QuotaPoint[],
  opts: {
    provider: string;
    billingDay: number | null;
    explicitMonthlyCost: number | null;
    explicitPlan: string | null;
    samplesAlreadyCleaned?: boolean;
    segments?: readonly TierSegment[];
  },
): Map<string, CyclePricing> {
  const sorted = opts.samplesAlreadyCleaned ? points : filterGlitchSamples(points);
  const segments = opts.segments ?? extractTierSegments(sorted, opts.provider, { samplesAlreadyCleaned: true });
  const resolvedFallback = resolvePlanTimeline(sorted, opts.explicitPlan, opts.provider);

  const cycleBonuses = new Map<string, { cycle: BillingCycle; resets: DetectedReset[]; plan: string | null }>();
  const touchCycle = (tsMs: number, plan: string | null) => {
    const cycle = billingCycleFor(tsMs, opts.billingDay);
    let entry = cycleBonuses.get(cycle.key);
    if (!entry) {
      entry = { cycle, resets: [], plan };
      cycleBonuses.set(cycle.key, entry);
    } else if (plan && (!entry.plan || entry.plan === "max")) {
      entry.plan = plan;
    } else if (plan && plan !== "max") {
      entry.plan = plan;
    }
    return entry;
  };

  let hw: number | null = null;
  let curResetAtMs: number | null = null;
  let lastPlan = "";
  let lastMidResetAtMs = -Infinity;
  let lastPreResetHw = 0;

  for (let i = 0; i < sorted.length; i++) {
    const p = sorted[i]!;
    const pPlan = canonicalPlan(opts.provider, p.plan);
    const effectivePlan =
      pPlan === "max" && resolvedFallback?.startsWith("max") ? resolvedFallback : pPlan || lastPlan || resolvedFallback;
    touchCycle(p.tsMs, effectivePlan);

    // Ignore stale in-flight headers from an older window.
    if (curResetAtMs !== null && p.resetAtMs !== null && p.resetAtMs < curResetAtMs - RESET_MERGE_MS) {
      if (pPlan) lastPlan = pPlan;
      continue;
    }
    // Ignore a single stale bounce-back right after a mid-window reset.
    if (
      p.tsMs - lastMidResetAtMs <= STALE_POST_RESET_MS &&
      hw !== null &&
      p.usedPct >= lastPreResetHw - 2 &&
      p.usedPct > hw + 10
    ) {
      if (pPlan) lastPlan = pPlan;
      continue;
    }

    const raAdvanced = curResetAtMs !== null && p.resetAtMs !== null && p.resetAtMs > curResetAtMs + RESET_MERGE_MS;
    const drop = hw !== null ? hw - p.usedPct : 0;
    const inferredPlan =
      pPlan ||
      (drop >= RESET_DROP_THRESHOLD && lastPlan
        ? canonicalPlan(opts.provider, nextKnownPlan(sorted, i, TIER_CHANGE_LOOKAHEAD_MS))
        : "");
    const tierChanged = isPlanTierChange(lastPlan, inferredPlan, opts.provider);

    if (raAdvanced) {
      if (
        drop >= RESET_DROP_THRESHOLD &&
        !tierChanged &&
        curResetAtMs !== null &&
        p.tsMs < curResetAtMs - EARLY_RESET_MARGIN_MS
      ) {
        const elapsedFrac = Math.max(0, 1 - (curResetAtMs - p.tsMs) / WEEK_MS);
        const bonusWeeks = Math.max(0, drop / 100 - elapsedFrac);
        if (bonusWeeks >= 0.03) {
          const entry = touchCycle(p.tsMs, effectivePlan);
          entry.resets.push({
            tsMs: p.tsMs,
            kind: "early",
            fromPct: hw!,
            toPct: p.usedPct,
            bonusWeeks,
            cycleKey: entry.cycle.key,
          });
        }
      }
      hw = p.usedPct;
      curResetAtMs = p.resetAtMs;
      if (tierChanged && !pPlan) lastPlan = inferredPlan;
    } else if (hw !== null && drop >= RESET_DROP_THRESHOLD) {
      if (!isTransientDrop(sorted, i, hw)) {
        if (!tierChanged) {
          const entry = touchCycle(p.tsMs, effectivePlan);
          entry.resets.push({
            tsMs: p.tsMs,
            kind: "mid-window",
            fromPct: hw,
            toPct: p.usedPct,
            bonusWeeks: drop / 100,
            cycleKey: entry.cycle.key,
          });
        } else if (!pPlan) {
          lastPlan = inferredPlan;
        }
        lastMidResetAtMs = p.tsMs;
        lastPreResetHw = hw;
        hw = p.usedPct;
      }
    } else {
      hw = hw === null ? p.usedPct : Math.max(hw, p.usedPct);
      if (curResetAtMs === null && p.resetAtMs !== null) curResetAtMs = p.resetAtMs;
    }
    if (pPlan) lastPlan = pPlan;
  }

  // Credit short first-week quota gained when a tier upgrade resets utilization
  // while preserving an existing soon-expiring `reset_at` (e.g. upgrading to
  // Max20 with 10h left before the weekly reset yields +0.94 extra Max20 week
  // inside the new billing cycle). Only applied to segments not cut short by a
  // subsequent upgrade inside the same cycle (those are time-prorated instead).
  for (const seg of segments) {
    if (!seg.isUpgrade) continue;
    if (opts.provider === "codex") {
      // The earlier tier is priced separately by buildAccountCostFn. Its
      // reset bonuses must not discount the new tier in the shared cycle.
      const entry = cycleBonuses.get(billingCycleFor(seg.startMs, opts.billingDay).key);
      if (entry) entry.resets = entry.resets.filter((reset) => reset.tsMs >= seg.startMs);
    }
    if (!seg.resetOnStart || seg.startResetAtMs === null) continue;
    const remainingMs = seg.startResetAtMs - seg.startMs;
    if (!(remainingMs > 0 && remainingMs < WEEK_MS - EARLY_RESET_MARGIN_MS)) continue;
    const startCycle = billingCycleFor(seg.startMs, opts.billingDay);
    const targetCycleTs =
      opts.provider !== "codex" && startCycle.endMs - seg.startMs <= DAY_MS ? startCycle.endMs : seg.startMs;
    const targetCycle = billingCycleFor(targetCycleTs, opts.billingDay);
    if (seg.endMs !== null && seg.endMs < targetCycle.endMs) continue;
    const bonusWeeks = Math.max(0, 1 - remainingMs / WEEK_MS);
    if (bonusWeeks >= 0.03) {
      const entry = touchCycle(targetCycleTs, seg.plan);
      entry.resets.push({
        tsMs: seg.startMs,
        kind: "upgrade",
        fromPct: 100,
        toPct: seg.startUsedPct,
        bonusWeeks,
        cycleKey: entry.cycle.key,
      });
    }
  }

  const out = new Map<string, CyclePricing>();
  for (const [key, entry] of cycleBonuses) {
    const bonusWeeks = entry.resets.reduce((s, r) => s + r.bonusWeeks, 0);
    const effectiveWeeks = entry.cycle.scheduledWeeks + bonusWeeks;
    const plan = canonicalPlan(opts.provider, opts.explicitPlan) || entry.plan || resolvedFallback;
    const monthlyCostUsd =
      opts.explicitMonthlyCost !== null ? opts.explicitMonthlyCost : defaultPlanMonthlyCost(opts.provider, plan);
    const costPerWeek = monthlyCostUsd !== null && effectiveWeeks > 0 ? monthlyCostUsd / effectiveWeeks : null;
    out.set(key, {
      cycle: entry.cycle,
      plan,
      monthlyCostUsd,
      bonusWeeks,
      effectiveWeeks,
      costPerWeek,
      resets: entry.resets,
    });
  }
  return out;
}

// ------------------------------------------------------------ empirical model weighting

export interface QuotaChunk {
  /** Timestamp (ms) when this quota chunk closed (optional for synthetic chunks). */
  tsMs?: number;
  dqWeeks: number;
  byModelApiUsd: Map<string, number>;
  /** Effective token volume (input + 0.1*cacheRead + 1.25*cacheWrite + 5*output) for unpriced models like Antigravity. */
  byModelEffTokens?: Map<string, number>;
}

export interface ModelWeights {
  /** Baseline weekly-quota fraction per API list dollar (e.g. 1 / 3000 for Claude Max20). */
  baselineRate: number;
  /** Baseline weekly-quota fraction per effective token (fallback when API list prices are absent, e.g. Antigravity). */
  tokenBaselineRate: number;
  /** Per-model multiplier relative to baselineRate (models absent here use 1.0). */
  multipliers: Map<string, number>;
  /** Per-model multiplier relative to tokenBaselineRate for unpriced/mixed providers (e.g. Antigravity). */
  tokenMultipliers?: Map<string, number>;
}

export interface FitWeightsOptions {
  /** Anchor timestamp (ms) for exponential recency weighting (defaults to latest chunk tsMs when halfLifeMs is set). */
  referenceTsMs?: number;
  /** Exponential half-life (ms) for recency weighting; omit for uniform chunk weights. */
  halfLifeMs?: number;
}

export interface GroupWeightSchedule {
  /** Latest (active) rolling weights used for incremental tail attribution and drift checks. */
  current: ModelWeights;
  /** Frozen per-epoch rolling weights keyed by `Math.floor(tsMs / WEIGHT_EPOCH_MS)`. */
  byEpoch: Map<number, ModelWeights>;
  /** Latest epoch key present in `byEpoch`, or null if no timestamped chunks exist. */
  latestEpoch: number | null;
}

const EMPTY_WEIGHTS: ModelWeights = { baselineRate: 0, tokenBaselineRate: 0, multipliers: new Map() };

function weightEpochOf(tsMs: number): number {
  return Math.floor(tsMs / WEIGHT_EPOCH_MS);
}

/** Solves A * x = b via Gaussian elimination with partial pivoting; returns null if singular. */
function solveLinear(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r]![col]!) > Math.abs(M[pivot]![col]!)) pivot = r;
    }
    if (Math.abs(M[pivot]![col]!) < 1e-12) return null;
    if (pivot !== col) {
      const tmp = M[col]!;
      M[col] = M[pivot]!;
      M[pivot] = tmp;
    }
    const diag = M[col]![col]!;
    for (let c = col; c <= n; c++) M[col]![c]! /= diag;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r]![col]!;
      for (let c = col; c <= n; c++) M[r]![c]! -= factor * M[col]![c]!;
    }
  }
  return M.map((row) => row[n]!);
}

function fitRelativeMultipliers(
  chunks: readonly QuotaChunk[],
  chunkWeights: readonly number[],
  volumeOf: (ch: QuotaChunk) => Map<string, number> | undefined,
  baselineRate: number,
  totalVolume: number,
  modelTotals: ReadonlyMap<string, number>,
): Map<string, number> {
  const multipliers = new Map<string, number>();
  if (baselineRate <= 0 || totalVolume <= 0 || chunks.length < WEIGHT_MIN_CHUNKS) return multipliers;

  // Include models accounting for at least 5% of total (recency-weighted) volume (up to 12 models).
  const major = [...modelTotals.entries()]
    .filter(([, vol]) => vol / totalVolume >= 0.05)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12)
    .map(([m]) => m);

  if (major.length < 2) return multipliers;

  const k = major.length;
  const idxOf = new Map(major.map((m, i) => [m, i]));
  const XtX: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const Xtr: number[] = new Array<number>(k).fill(0);

  for (let c = 0; c < chunks.length; c++) {
    const ch = chunks[c]!;
    const cw = chunkWeights[c] ?? 1;
    if (!(ch.dqWeeks > 0) || !(cw > 0)) continue;
    const byModel = volumeOf(ch);
    if (!byModel || byModel.size === 0) continue;
    const x = new Array<number>(k).fill(0);
    let minorVol = 0;
    for (const [m, vol] of byModel) {
      if (!(vol > 0)) continue;
      const idx = idxOf.get(m);
      if (idx !== undefined) x[idx]! += vol;
      else minorVol += vol;
    }
    // Solve for delta where w_m = baselineRate * (1 + delta_m).
    // Residual: y - baselineRate * (sum(x) + minorVol) = baselineRate * sum(x_m * delta_m).
    const majorSum = x.reduce((s, v) => s + v, 0);
    if (majorSum <= 0) continue;
    const residual = ch.dqWeeks / baselineRate - (majorSum + minorVol);
    for (let i = 0; i < k; i++) {
      if (x[i] === 0) continue;
      const wxi = cw * x[i]!;
      Xtr[i]! += wxi * residual;
      for (let j = 0; j < k; j++) {
        XtX[i]![j]! += wxi * x[j]!;
      }
    }
  }

  // Scale-invariant per-column ridge (1% of each model's own diagonal) so heavy-quota
  // models with smaller raw totals are not over-shrunk relative to larger ones.
  for (let i = 0; i < k; i++) {
    if (!(XtX[i]![i]! > 0)) return multipliers;
    XtX[i]![i]! *= 1.01;
  }

  const delta = solveLinear(XtX, Xtr);
  if (!delta) return multipliers;

  for (let i = 0; i < k; i++) {
    const mult = Math.min(10, Math.max(0.1, 1 + delta[i]!));
    if (Number.isFinite(mult)) multipliers.set(major[i]!, mult);
  }
  return multipliers;
}

/**
 * Fits relative quota-burn multipliers per model from observed interior ~5%
 * quota chunks using ridge-regularized weighted least squares shrunk gently
 * toward 1.0. Supports optional exponential recency weighting when chunks carry
 * timestamps and `opts.halfLifeMs` is set.
 * Fits both API-dollar multipliers (e.g. Claude Fable vs Opus) and
 * effective-token multipliers (for unpriced providers like Antigravity).
 */
export function fitModelWeights(chunks: readonly QuotaChunk[], opts: FitWeightsOptions = {}): ModelWeights {
  let refTs = opts.referenceTsMs;
  if (refTs === undefined && opts.halfLifeMs && opts.halfLifeMs > 0) {
    let maxTs = -Infinity;
    for (const ch of chunks) {
      if (ch.tsMs !== undefined && ch.tsMs > maxTs) maxTs = ch.tsMs;
    }
    if (Number.isFinite(maxTs)) refTs = maxTs;
  }

  const chunkWeights = new Array<number>(chunks.length);
  let totalDq = 0;
  let totalUsd = 0;
  let totalTokenDq = 0;
  let totalEffTokens = 0;
  const modelTotals = new Map<string, number>();
  const modelTokTotals = new Map<string, number>();

  for (let i = 0; i < chunks.length; i++) {
    const ch = chunks[i]!;
    const cw =
      opts.halfLifeMs && opts.halfLifeMs > 0 && refTs !== undefined && ch.tsMs !== undefined
        ? Math.pow(0.5, Math.max(0, refTs - ch.tsMs) / opts.halfLifeMs)
        : 1;
    chunkWeights[i] = cw;
    if (!(ch.dqWeeks > 0) || !(cw > 0)) continue;
    let sum = 0;
    for (const [m, usd] of ch.byModelApiUsd) {
      if (!(usd > 0)) continue;
      sum += usd;
      modelTotals.set(m, (modelTotals.get(m) ?? 0) + cw * usd);
    }
    if (sum > 0) {
      totalDq += cw * ch.dqWeeks;
      totalUsd += cw * sum;
    }
    if (ch.byModelEffTokens) {
      let tokSum = 0;
      for (const [m, tok] of ch.byModelEffTokens) {
        if (!(tok > 0)) continue;
        tokSum += tok;
        modelTokTotals.set(m, (modelTokTotals.get(m) ?? 0) + cw * tok);
      }
      if (tokSum > 0) {
        totalTokenDq += cw * ch.dqWeeks;
        totalEffTokens += cw * tokSum;
      }
    }
  }

  const baselineRate = totalUsd > 0 ? totalDq / totalUsd : 0;
  const tokenBaselineRate = totalEffTokens > 0 ? totalTokenDq / totalEffTokens : 0;
  const multipliers = fitRelativeMultipliers(
    chunks,
    chunkWeights,
    (ch) => ch.byModelApiUsd,
    baselineRate,
    totalUsd,
    modelTotals,
  );
  const tokenMultipliers = fitRelativeMultipliers(
    chunks,
    chunkWeights,
    (ch) => ch.byModelEffTokens,
    tokenBaselineRate,
    totalEffTokens,
    modelTokTotals,
  );
  return { baselineRate, tokenBaselineRate, multipliers, tokenMultipliers };
}

/**
 * Builds per-epoch rolling model weights for a `(provider, plan)` group.
 *
 * Each weekly UTC epoch fits weights from chunks in a 14-day trailing window
 * (with a 7-day exponential recency half-life) anchored to the latest chunk in
 * or before that epoch, expanding backward only when fewer than 6 chunks exist
 * in the 14-day window (or forward within 14 days during initial cold start).
 *
 * This lets newly launched models and in-place quota changes adapt quickly
 * without retroactively rewriting or distorting closed historical weeks.
 */
export function buildWeightSchedule(chunks: readonly QuotaChunk[]): GroupWeightSchedule {
  const timestamped = chunks.filter((ch): ch is QuotaChunk & { tsMs: number } => ch.tsMs !== undefined);
  if (timestamped.length === 0) {
    return { current: fitModelWeights(chunks), byEpoch: new Map(), latestEpoch: null };
  }

  const sorted = [...timestamped].sort((a, b) => a.tsMs - b.tsMs);
  const epochs: number[] = [];
  for (const ch of sorted) {
    const ep = weightEpochOf(ch.tsMs);
    if (epochs.length === 0 || epochs[epochs.length - 1] !== ep) epochs.push(ep);
  }

  const byEpoch = new Map<number, ModelWeights>();
  let endIdx = 0;
  for (const ep of epochs) {
    const epochEndExclusive = (ep + 1) * WEIGHT_EPOCH_MS;
    while (endIdx < sorted.length && sorted[endIdx]!.tsMs < epochEndExclusive) endIdx++;
    if (endIdx === 0) continue;

    const refTs = sorted[endIdx - 1]!.tsMs;
    let slice: (QuotaChunk & { tsMs: number })[];
    if (endIdx < WEIGHT_MIN_CHUNKS) {
      // Cold start: borrow up to WEIGHT_MIN_CHUNKS chunks within the initial 14d window
      // so the first few days of a brand-new deployment aren't split across an epoch seam.
      const horizon = refTs + WEIGHT_WINDOW_MS;
      let warmEnd = endIdx;
      while (warmEnd < sorted.length && warmEnd < WEIGHT_MIN_CHUNKS && sorted[warmEnd]!.tsMs <= horizon) {
        warmEnd++;
      }
      slice = sorted.slice(0, warmEnd);
    } else {
      const windowStart = refTs - WEIGHT_WINDOW_MS;
      let startIdx = endIdx;
      while (startIdx > 0 && sorted[startIdx - 1]!.tsMs > windowStart) startIdx--;
      if (endIdx - startIdx < WEIGHT_MIN_CHUNKS) {
        startIdx = Math.max(0, endIdx - WEIGHT_MIN_CHUNKS);
      }
      slice = sorted.slice(startIdx, endIdx);
    }

    const sliceRefTs = slice[slice.length - 1]!.tsMs;
    byEpoch.set(ep, fitModelWeights(slice, { referenceTsMs: sliceRefTs, halfLifeMs: WEIGHT_HALF_LIFE_MS }));
  }

  const latestEpoch = epochs[epochs.length - 1]!;
  const current = byEpoch.get(latestEpoch) ?? EMPTY_WEIGHTS;
  return { current, byEpoch, latestEpoch };
}

/** Resolves the fitted `ModelWeights` applicable to a batch closing at `tsMs`. */
export function resolveWeightsAt(schedule: GroupWeightSchedule | undefined, tsMs: number): ModelWeights {
  if (!schedule) return EMPTY_WEIGHTS;
  if (schedule.byEpoch.size === 0) return schedule.current;
  const ep = weightEpochOf(tsMs);
  const exact = schedule.byEpoch.get(ep);
  if (exact) return exact;
  if (schedule.latestEpoch !== null && ep >= schedule.latestEpoch) return schedule.current;
  let best: ModelWeights | null = null;
  for (const [k, w] of schedule.byEpoch) {
    if (k <= ep) best = w;
    else {
      if (best === null) best = w;
      break;
    }
  }
  return best ?? schedule.current;
}

// ------------------------------------------------------------ tick-by-tick attribution

export interface AttrEvent {
  eventId: string;
  tsMs: number;
  model: string;
  apiCostUsd: number | null;
  /** Before any public API speed premium. The quota model fits its own. */
  baseApiUsd?: number | null;
  forwardedSpeed?: string;
  totalTokens: number;
  /** Token cost proxy (input + 0.1*cacheRead + 1.25*cacheWrite + 5*output) for unpriced/mixed batches. */
  effectiveTokens?: number;
  failed: boolean;
  quotaUsedPct: number | null;
  quotaResetAtMs: number | null;
}

export interface AttrResult {
  quotaWeeks: number | null;
  subCostUsd: number | null;
}

/**
 * Exact state of the attribution state machine immediately after a closed quota
 * tick, allowing subsequent incremental runs to resume from `boundaryTsMs`
 * instead of rescanning the entire account history.
 */
export interface AttributionCheckpoint {
  boundaryTsMs: number;
  settledAtBoundaryIds: Set<string>;
  hw: number | null;
  curResetAtMs: number | null;
  lastMidResetAtMs: number;
  lastPreResetHw: number;
  hasEventHeaders: boolean;
  codex?: CodexHistory;
}

export interface StatefulAttributionResult {
  results: Map<string, AttrResult>;
  /** Event IDs whose attribution came from the still-open trailing batch (`flushTrailing`). */
  trailingIds: Set<string>;
  /** Latest safe checkpoint at a completed quota tick, or `initial` if no newer safe tick closed. */
  checkpoint: AttributionCheckpoint | null;
}

type StreamItem =
  | { kind: "event"; tsMs: number; usedPct: number | null; resetAtMs: number | null; ev: AttrEvent }
  | { kind: "sample"; tsMs: number; usedPct: number; resetAtMs: number | null };

function mergeStream(
  events: readonly AttrEvent[],
  samples: readonly QuotaPoint[],
  samplesAlreadyCleaned = false,
): StreamItem[] {
  const cleanSamples = samplesAlreadyCleaned ? samples : filterGlitchSamples(samples);
  const items: StreamItem[] = [];
  for (const ev of events) {
    items.push({ kind: "event", tsMs: ev.tsMs, usedPct: ev.quotaUsedPct, resetAtMs: ev.quotaResetAtMs, ev });
  }
  for (const s of cleanSamples) {
    items.push({ kind: "sample", tsMs: s.tsMs, usedPct: s.usedPct, resetAtMs: s.resetAtMs });
  }
  items.sort((a, b) => {
    if (a.tsMs !== b.tsMs) return a.tsMs - b.tsMs;
    if (a.kind !== b.kind) return a.kind === "event" ? -1 : 1;
    if (a.kind === "event" && b.kind === "event") return a.ev.eventId.localeCompare(b.ev.eventId);
    return 0;
  });
  return items;
}

function isTransientStreamDrop(items: readonly StreamItem[], index: number, highWater: number): boolean {
  const cur = items[index]!;
  if (cur.usedPct === null) return false;
  let checked = 0;
  for (let j = index + 1; j < items.length && checked < 5; j++) {
    const nxt = items[j]!;
    if (nxt.usedPct === null) continue;
    if (nxt.tsMs - cur.tsMs > STALE_POST_RESET_MS) break;
    checked++;
    if (nxt.usedPct >= highWater - 1.0) return true;
    if (nxt.usedPct <= cur.usedPct + 2.0) return false;
  }
  return false;
}

function effectiveTokensOf(ev: AttrEvent): number {
  if (ev.effectiveTokens !== undefined && ev.effectiveTokens > 0) return ev.effectiveTokens;
  return ev.totalTokens > 0 ? ev.totalTokens : 0;
}

/**
 * First pass over one account's stream: collects interior ~5% quota chunks
 * (for empirical model-weight fitting across all accounts of the same plan).
 *
 * When `usageMultiplierAt` is provided (e.g. a 2x promo window), each event's
 * API cost and effective tokens are scaled by `1 / multiplier(ts)` so fitted
 * `baselineRate` and per-model multipliers remain normalized to 1x even across
 * chunks or rolling windows that straddle a promo boundary.
 */
export function collectQuotaChunks(
  events: readonly AttrEvent[],
  samples: readonly QuotaPoint[],
  opts: { usageMultiplierAt?: (tsMs: number) => number } = {},
): QuotaChunk[] {
  const items = mergeStream(events, samples);
  const chunks: QuotaChunk[] = [];
  const multAt = opts.usageMultiplierAt;

  let hw: number | null = null;
  let curResetAtMs: number | null = null;
  let lastMidResetAtMs = -Infinity;
  let lastPreResetHw = 0;

  let chunkDq = 0;
  let chunkByModel = new Map<string, number>();
  let chunkByModelTok = new Map<string, number>();
  let batchEvents: AttrEvent[] = [];

  const resetSegment = (newHw: number | null, newResetAt: number | null) => {
    chunkDq = 0;
    chunkByModel = new Map();
    chunkByModelTok = new Map();
    batchEvents = [];
    hw = newHw;
    if (newResetAt !== null) curResetAtMs = newResetAt;
  };

  const absorbDelta = (dq: number, tsMs: number) => {
    // Skip huge single jumps (> 10%) as they usually indicate an unrecorded gap.
    if (dq > 0 && dq <= 0.1) {
      let batchAllPriced = true;
      const batchByModel = new Map<string, number>();
      const batchByModelTok = new Map<string, number>();
      for (const ev of batchEvents) {
        const rawMult = multAt ? multAt(ev.tsMs) : 1;
        const mult = Number.isFinite(rawMult) && rawMult > 0 ? rawMult : 1;
        const tok = effectiveTokensOf(ev);
        if (tok > 0) {
          batchByModelTok.set(ev.model, (batchByModelTok.get(ev.model) ?? 0) + tok / mult);
          if (ev.apiCostUsd !== null && ev.apiCostUsd > 0) {
            batchByModel.set(ev.model, (batchByModel.get(ev.model) ?? 0) + ev.apiCostUsd / mult);
          } else {
            batchAllPriced = false;
          }
        }
      }
      chunkDq += dq;
      if (batchAllPriced) {
        for (const [m, usd] of batchByModel) {
          chunkByModel.set(m, (chunkByModel.get(m) ?? 0) + usd);
        }
      }
      for (const [m, tok] of batchByModelTok) {
        chunkByModelTok.set(m, (chunkByModelTok.get(m) ?? 0) + tok);
      }
      if (chunkDq >= 0.045) {
        chunks.push({ tsMs, dqWeeks: chunkDq, byModelApiUsd: chunkByModel, byModelEffTokens: chunkByModelTok });
        chunkDq = 0;
        chunkByModel = new Map();
        chunkByModelTok = new Map();
      }
    } else {
      chunkDq = 0;
      chunkByModel = new Map();
      chunkByModelTok = new Map();
    }
    batchEvents = [];
  };

  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    const staleReset = curResetAtMs !== null && it.resetAtMs !== null && it.resetAtMs < curResetAtMs - RESET_MERGE_MS;
    const staleBounce =
      it.tsMs - lastMidResetAtMs <= STALE_POST_RESET_MS &&
      hw !== null &&
      it.usedPct !== null &&
      it.usedPct >= lastPreResetHw - 2 &&
      it.usedPct > hw + 10;

    if (staleReset || staleBounce) {
      if (it.kind === "event") batchEvents.push(it.ev);
      continue;
    }

    const raAdvanced = curResetAtMs !== null && it.resetAtMs !== null && it.resetAtMs > curResetAtMs + RESET_MERGE_MS;
    const drop = hw !== null && it.usedPct !== null ? hw - it.usedPct : 0;

    if (raAdvanced) {
      const boundaryMs = curResetAtMs!;
      const postResetEvents = batchEvents.filter((ev) => ev.tsMs >= boundaryMs);
      resetSegment(0, it.resetAtMs);
      batchEvents = postResetEvents;
      if (it.kind === "event") batchEvents.push(it.ev);
      if (it.usedPct !== null && it.usedPct > 0) {
        if (batchEvents.length > 0) absorbDelta(it.usedPct / 100, it.tsMs);
        hw = it.usedPct;
      }
      continue;
    }

    if (hw !== null && drop >= RESET_DROP_THRESHOLD && !isTransientStreamDrop(items, i, hw)) {
      lastMidResetAtMs = it.tsMs;
      lastPreResetHw = hw;
      resetSegment(it.usedPct, it.resetAtMs);
      if (it.kind === "event") batchEvents.push(it.ev);
      continue;
    }

    if (it.kind === "event") batchEvents.push(it.ev);
    if (curResetAtMs === null && it.resetAtMs !== null) curResetAtMs = it.resetAtMs;

    if (it.usedPct !== null) {
      if (hw === null) {
        hw = it.usedPct;
        batchEvents = [];
      } else if (it.usedPct > hw) {
        absorbDelta((it.usedPct - hw) / 100, it.tsMs);
        hw = it.usedPct;
      }
    }
  }
  return chunks;
}

/**
 * Attributes weekly quota (`quotaWeeks`) and real subscription spend (`subCostUsd`)
 * to every event of one `(provider, source)` account, optionally resuming from a
 * prior settled `checkpoint` and returning the latest safe checkpoint.
 *
 * Each completed tick is conserved across its events and any separated
 * Codex quota. Empty ticks have no corresponding event.
 */
export function attributeAccountEventsWithState(
  events: readonly AttrEvent[],
  samples: readonly QuotaPoint[],
  opts: {
    weights: ModelWeights;
    /** Optional per-timestamp rolling weight resolver (defaults to `opts.weights`). */
    weightsAt?: (tsMs: number) => ModelWeights;
    /** Optional active usage multiplier resolver at `tsMs` (defaults to 1). */
    usageMultiplierAt?: (tsMs: number) => number;
    costPerWeekAt: (tsMs: number) => number | null;
    initial?: AttributionCheckpoint | null;
    codex?: CodexAccount;
    samplesAlreadyCleaned?: boolean;
    /** Current wall-clock ms used to keep checkpoints behind `CHECKPOINT_SAFETY_MS`. */
    nowMs?: number;
  },
): StatefulAttributionResult {
  const out = new Map<string, AttrResult>();
  const trailingIds = new Set<string>();
  const initial = opts.initial ?? null;
  if (!opts.codex && events.length === 0) {
    return { results: out, trailingIds, checkpoint: initial };
  }

  const cleanAllSamples = opts.samplesAlreadyCleaned ? samples : filterGlitchSamples(samples);
  const tailEvents = initial
    ? events.filter(
        (ev) =>
          ev.tsMs > initial.boundaryTsMs ||
          (ev.tsMs === initial.boundaryTsMs && !initial.settledAtBoundaryIds.has(ev.eventId)),
      )
    : events;
  if (!opts.codex && tailEvents.length === 0) {
    return { results: out, trailingIds, checkpoint: initial };
  }
  const tailSamples = initial ? cleanAllSamples.filter((s) => s.tsMs > initial.boundaryTsMs) : cleanAllSamples;

  const codex = opts.codex
    ? new CodexAttribution(opts.codex, out, opts.costPerWeekAt, initial?.boundaryTsMs ?? null, initial?.codex)
    : null;
  const hasEventHeaders = (initial?.hasEventHeaders ?? false) || tailEvents.some((e) => e.quotaUsedPct !== null);
  const items = mergeStream(tailEvents, tailSamples, true);
  let hw: number | null = initial ? initial.hw : null;
  let curResetAtMs: number | null = initial ? initial.curResetAtMs : null;
  let lastMidResetAtMs = initial ? initial.lastMidResetAtMs : -Infinity;
  let lastPreResetHw = initial ? initial.lastPreResetHw : 0;
  let batch: AttrEvent[] = [];

  let latestEventTsMs = -Infinity;
  for (const ev of tailEvents) {
    if (ev.tsMs > latestEventTsMs) latestEventTsMs = ev.tsMs;
  }
  const referenceNowMs = opts.nowMs ?? Math.max(Date.now(), latestEventTsMs);
  // Codex timestamps are request starts. Leave room for long-running turns
  // before sealing a block and classifying missing traffic.
  const checkpointCutoffMs = referenceNowMs - (codex ? 10 * 60_000 : CHECKPOINT_SAFETY_MS);
  let checkpoint: AttributionCheckpoint | null = initial;
  const settledIdsByTs = new Map<number, Set<string>>();
  if (initial) {
    settledIdsByTs.set(initial.boundaryTsMs, new Set(initial.settledAtBoundaryIds));
  }

  const recordSettledBatch = (evs: readonly AttrEvent[]) => {
    for (const ev of evs) {
      let set = settledIdsByTs.get(ev.tsMs);
      if (!set) settledIdsByTs.set(ev.tsMs, (set = new Set()));
      set.add(ev.eventId);
    }
  };

  const maybeAdvanceCheckpoint = (index: number) => {
    const atTsMs = items[index]!.tsMs;
    if (batch.length !== 0 || atTsMs > checkpointCutoffMs) return;
    // The meter replaces gaps strictly after this timestamp. Never
    // checkpoint between a turn and a poll sharing the same millisecond.
    if (codex && items[index + 1]?.tsMs === atTsMs) return;
    const history = codex?.checkpoint();
    if (history === null) return;
    const idsAtBoundary = settledIdsByTs.get(atTsMs);
    checkpoint = {
      boundaryTsMs: atTsMs,
      settledAtBoundaryIds: idsAtBoundary ? new Set(idsAtBoundary) : new Set(),
      hw,
      curResetAtMs,
      lastMidResetAtMs,
      lastPreResetHw,
      hasEventHeaders,
      codex: history,
    };
  };

  const priceOf = (tsMs: number, quotaWeeks: number | null): number | null => {
    if (quotaWeeks === null) return null;
    const cpw = opts.costPerWeekAt(tsMs);
    return cpw === null ? null : quotaWeeks * cpw;
  };

  const weightsFor = (evs: readonly AttrEvent[]): ModelWeights => {
    if (!opts.weightsAt || evs.length === 0) return opts.weights;
    return opts.weightsAt(evs[evs.length - 1]!.tsMs);
  };

  const multOf = (ev: AttrEvent): number => {
    if (!opts.usageMultiplierAt) return 1;
    const m = opts.usageMultiplierAt(ev.tsMs);
    return Number.isFinite(m) && m > 0 ? m : 1;
  };

  const apiWeight = (ev: AttrEvent, w: ModelWeights): number => {
    const api = ev.apiCostUsd ?? 0;
    if (api <= 0) return 0;
    return (api * (w.multipliers.get(ev.model) ?? 1)) / multOf(ev);
  };

  const tokenWeight = (ev: AttrEvent, w: ModelWeights): number => {
    const tok = effectiveTokensOf(ev);
    if (tok <= 0) return 0;
    return (tok * (w.tokenMultipliers?.get(ev.model) ?? 1)) / multOf(ev);
  };

  const batchCanUseApiCost = (evs: readonly AttrEvent[]): boolean => {
    let anyPriced = false;
    for (const ev of evs) {
      const hasTokens = effectiveTokensOf(ev) > 0;
      const hasPrice = ev.apiCostUsd !== null && ev.apiCostUsd > 0;
      if (hasTokens && !hasPrice) return false;
      if (hasPrice) anyPriced = true;
    }
    return anyPriced;
  };

  const distribute = (dqWeeks: number, finalized = true) => {
    if (batch.length === 0) return;
    if (finalized) recordSettledBatch(batch);
    if (!(dqWeeks > 0)) {
      for (const ev of batch) out.set(ev.eventId, { quotaWeeks: 0, subCostUsd: priceOf(ev.tsMs, 0) });
      batch = [];
      return;
    }
    // Only weight by API list cost when every token-bearing event in the batch has a list
    // price; mixed or unpriced batches (e.g. Antigravity) use effectiveTokens so unpriced
    // models still receive their fair share of the observed quota burn.
    const batchW = weightsFor(batch);
    const useApiCost = batchCanUseApiCost(batch);
    let totalW = 0;
    for (const ev of batch) {
      totalW += useApiCost ? apiWeight(ev, batchW) : tokenWeight(ev, batchW);
    }
    if (totalW > 0) {
      for (const ev of batch) {
        const w = useApiCost ? apiWeight(ev, batchW) : tokenWeight(ev, batchW);
        const q = dqWeeks * (w / totalW);
        out.set(ev.eventId, { quotaWeeks: q, subCostUsd: priceOf(ev.tsMs, q) });
      }
    } else {
      const nonFailed = batch.filter((e) => !e.failed);
      const targets = nonFailed.length > 0 ? nonFailed : batch;
      const each = dqWeeks / targets.length;
      const targetSet = new Set(targets.map((e) => e.eventId));
      for (const ev of batch) {
        const q = targetSet.has(ev.eventId) ? each : 0;
        out.set(ev.eventId, { quotaWeeks: q, subCostUsd: priceOf(ev.tsMs, q) });
      }
    }
    batch = [];
  };

  const closeTick = (at: number, points: number, first: boolean) => {
    const events = batch;
    distribute(points / 100, true);
    codex?.observe(at, points, events, first);
  };

  const estimateBatchQuota = (evs: readonly AttrEvent[]): number => {
    const batchW = weightsFor(evs);
    if (batchCanUseApiCost(evs) && batchW.baselineRate > 0) {
      let sum = 0;
      for (const ev of evs) sum += apiWeight(ev, batchW) * batchW.baselineRate;
      return sum;
    }
    if (batchW.tokenBaselineRate > 0) {
      let sum = 0;
      for (const ev of evs) sum += tokenWeight(ev, batchW) * batchW.tokenBaselineRate;
      return sum;
    }
    return 0;
  };

  const flushTrailing = (isOpenTail = false) => {
    if (batch.length === 0) return;
    if (isOpenTail) {
      for (const ev of batch) trailingIds.add(ev.eventId);
    }
    if (hw === null) {
      // No quota observations exist for this account yet; fall back to calibrated plan rate if available.
      const est = estimateBatchQuota(batch);
      if (est > 0) {
        distribute(est, !isOpenTail);
      } else {
        if (!isOpenTail) recordSettledBatch(batch);
        for (const ev of batch) {
          out.set(ev.eventId, { quotaWeeks: null, subCostUsd: null });
        }
        batch = [];
      }
      return;
    }
    if (hw >= 100) {
      // Account is already at 100% weekly utilization (e.g. overage credits); no weekly quota left to attribute.
      distribute(0, !isOpenTail);
      return;
    }
    const estDq = estimateBatchQuota(batch);
    if (estDq > 0) {
      const maxUnseen = hasEventHeaders ? 0.0099 : 0.05;
      const cap = Math.min(maxUnseen, Math.max(0, (100 - hw) / 100));
      distribute(Math.min(estDq, cap), !isOpenTail);
    } else {
      distribute(0, !isOpenTail);
    }
  };

  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    const staleReset = curResetAtMs !== null && it.resetAtMs !== null && it.resetAtMs < curResetAtMs - RESET_MERGE_MS;
    const staleBounce =
      it.tsMs - lastMidResetAtMs <= STALE_POST_RESET_MS &&
      hw !== null &&
      it.usedPct !== null &&
      it.usedPct >= lastPreResetHw - 2 &&
      it.usedPct > hw + 10;

    if (staleReset || staleBounce) {
      if (it.kind === "event") batch.push(it.ev);
      continue;
    }

    const raAdvanced = curResetAtMs !== null && it.resetAtMs !== null && it.resetAtMs > curResetAtMs + RESET_MERGE_MS;
    const drop = hw !== null && it.usedPct !== null ? hw - it.usedPct : 0;

    if (raAdvanced) {
      // A scheduled weekly reset always refills the new window to 0%. Split any
      // buffered events around the old reset boundary so headerless events that
      // arrived in the new window (e.g. Antigravity between polls) receive the
      // new window's initial nonzero utilization.
      const boundaryMs = curResetAtMs!;
      const preReset = batch.filter((ev) => ev.tsMs < boundaryMs);
      const postReset = batch.filter((ev) => ev.tsMs >= boundaryMs);
      batch = preReset;
      flushTrailing(false);
      batch = postReset;
      codex?.reset(it.tsMs);
      hw = 0;
      curResetAtMs = it.resetAtMs;
      if (it.kind === "event") batch.push(it.ev);
      if (it.usedPct !== null && it.usedPct > 0) {
        closeTick(it.tsMs, it.usedPct, true);
        hw = it.usedPct;
      }
      maybeAdvanceCheckpoint(i);
      continue;
    }

    if (hw !== null && drop >= RESET_DROP_THRESHOLD && !isTransientStreamDrop(items, i, hw)) {
      // Mid-window reset (e.g. full reset or partial Fable giveback): the new floor
      // is the post-reset utilization, not 0%, so remaining non-reset usage is not re-billed.
      flushTrailing(false);
      codex?.reset(it.tsMs);
      lastMidResetAtMs = it.tsMs;
      lastPreResetHw = hw;
      hw = it.usedPct;
      if (it.resetAtMs !== null) curResetAtMs = it.resetAtMs;
      if (it.kind === "event") batch.push(it.ev);
      else maybeAdvanceCheckpoint(i);
      continue;
    }

    if (it.kind === "event") batch.push(it.ev);
    if (curResetAtMs === null && it.resetAtMs !== null) curResetAtMs = it.resetAtMs;

    if (it.usedPct !== null) {
      if (hw === null) {
        // Flush events that predated the very first poll sample so they use the
        // calibrated baseline rate instead of distorting the first observed interval.
        if (it.kind === "sample" && batch.length > 0) flushTrailing(false);
        hw = it.usedPct;
        codex?.reset(it.tsMs);
        maybeAdvanceCheckpoint(i);
      } else if (it.usedPct > hw) {
        closeTick(it.tsMs, it.usedPct - hw, hw === 0);
        hw = it.usedPct;
        maybeAdvanceCheckpoint(i);
      }
    }
  }
  flushTrailing(true);
  return { results: out, trailingIds, checkpoint };
}

/**
 * Attributes weekly quota (`quotaWeeks`) and real subscription spend (`subCostUsd`)
 * to every event of one `(provider, source)` account.
 *
 * Guarantees exact conservation: across any completed tick with jump `Δq`,
 * the attributed `quotaWeeks` of the events in that tick sum to `Δq` identically.
 */
export function attributeAccountEvents(
  events: readonly AttrEvent[],
  samples: readonly QuotaPoint[],
  opts: {
    weights: ModelWeights;
    weightsAt?: (tsMs: number) => ModelWeights;
    usageMultiplierAt?: (tsMs: number) => number;
    costPerWeekAt: (tsMs: number) => number | null;
  },
): Map<string, AttrResult> {
  return attributeAccountEventsWithState(events, samples, opts).results;
}

// ------------------------------------------------------------ database sync & recomputation

export interface QuotaSyncResult {
  enabled: boolean;
  accounts: number;
  samplesStored: number;
  touchedAccounts?: { provider: string; source: string }[];
  historyAccounts?: QuotaHistoryAccount[];
}

export interface EndDateSyncResult {
  checked: number;
  updated: number;
  errors: string[];
}

/**
 * Pulls quota history from CLIProxyAPI `/v8/management/quota/history` and
 * upserts it into `quota_samples`. On the first run it fetches the maximum
 * 45-day window; afterwards it fetches with a 2-hour overlap so late samples
 * or plan updates are never missed without re-probing thousands of old rows.
 */
export async function syncQuotaHistory(sql: Db, proxy: ProxyClient): Promise<QuotaSyncResult> {
  const lastSync = await getMeta<string>(sql, LAST_SYNC_KEY);
  const nowMs = Date.now();
  const lastMs = lastSync ? Date.parse(lastSync) : Number.NaN;
  const fromMs = Number.isFinite(lastMs)
    ? Math.max(nowMs - PROXY_HISTORY_MAX_DAYS * DAY_MS, lastMs - PROXY_HISTORY_OVERLAP_MS)
    : nowMs - PROXY_HISTORY_MAX_DAYS * DAY_MS;

  const history: QuotaHistoryResponse = await proxy.getQuotaHistory(fromMs, nowMs);
  if (!history.enabled) {
    return { enabled: false, accounts: 0, samplesStored: 0, touchedAccounts: [] };
  }

  interface SampleRow {
    provider: string;
    source: string;
    window_id: string;
    ts: string;
    used_pct: number;
    reset_at: string | null;
    plan: string | null;
  }

  const rows: SampleRow[] = [];
  for (const acc of history.accounts) {
    const provider = acc.provider?.trim().toLowerCase();
    const source = (acc.email || acc.label || acc.auth_id || "").trim();
    if (!provider || !source) continue;

    // Resolve plan active at each sample timestamp from `acc.plans` (oldest first).
    const planChanges = Array.isArray(acc.plans)
      ? [...acc.plans]
          .filter((p) => Array.isArray(p) && typeof p[0] === "number" && typeof p[1] === "string")
          .sort((a, b) => a[0] - b[0])
      : [];
    const fallbackPlan = acc.plan?.trim().toLowerCase() || null;

    const planAt = (tMs: number): string | null => {
      if (planChanges.length === 0) return fallbackPlan;
      let cur = planChanges[0]![1].trim().toLowerCase() || fallbackPlan;
      for (const [ct, cp] of planChanges) {
        if (ct <= tMs) cur = cp.trim().toLowerCase() || cur;
        else break;
      }
      return cur;
    };

    for (const win of acc.windows ?? []) {
      if (!win.id || !Array.isArray(win.points)) continue;
      for (const pt of win.points) {
        if (!Array.isArray(pt) || typeof pt[0] !== "number" || typeof pt[1] !== "number") continue;
        const tMs = pt[0];
        const usedPct = Math.min(100, Math.max(0, pt[1]));
        const resetMs = typeof pt[2] === "number" && pt[2] > 0 ? pt[2] : null;
        rows.push({
          provider,
          source,
          window_id: win.id,
          ts: new Date(tMs).toISOString(),
          used_pct: usedPct,
          reset_at: resetMs !== null ? new Date(resetMs).toISOString() : null,
          plan: planAt(tMs),
        });
      }
    }
  }

  // Deduplicate by primary key (last wins).
  const deduped = new Map<string, SampleRow>();
  for (const r of rows) {
    deduped.set(`${r.provider}\0${r.source}\0${r.window_id}\0${r.ts}`, r);
  }
  const unique = [...deduped.values()];

  let stored = 0;
  const touched = new Map<string, { provider: string; source: string }>();
  if (unique.length > 0) {
    await sql.begin(async (tx) => {
      for (let i = 0; i < unique.length; i += 500) {
        const chunk = unique.slice(i, i + 500);
        const res = await tx<{ provider: string; source: string }[]>`
          insert into quota_samples ${tx(chunk)}
          on conflict (provider, source, window_id, ts) do update set
            used_pct = excluded.used_pct,
            reset_at = coalesce(excluded.reset_at, quota_samples.reset_at),
            plan = coalesce(excluded.plan, quota_samples.plan)
          where quota_samples.used_pct is distinct from excluded.used_pct
             or quota_samples.reset_at is distinct from excluded.reset_at
             or quota_samples.plan is distinct from excluded.plan
          returning provider, source`;
        stored += res.length;
        for (const r of res) {
          const p = String(r.provider).toLowerCase();
          const s = String(r.source);
          const k = accountKey(p, s);
          if (!touched.has(k)) touched.set(k, { provider: p, source: s });
        }
      }
    });
  }

  await setMeta(sql, LAST_SYNC_KEY, new Date(nowMs).toISOString());
  return {
    enabled: true,
    accounts: history.accounts.length,
    samplesStored: stored,
    touchedAccounts: [...touched.values()],
    historyAccounts: history.accounts,
  };
}

/**
 * Reconciles cancelled subscription end instants (`subscription_ends_at`) from
 * Slopboard's `subscriptions` table onto live file-backed credentials in
 * CLIProxyAPI via `PATCH /v8/management/credentials/fields`.
 *
 * Only accounts managed by a row in `subscriptions` (or explicitly named in
 * `onlyAccounts`, e.g. right after `subscriptions delete`) are reconciled, so
 * externally managed credentials are never cleared. When `onlyAccounts` is set,
 * reconciliation is restricted strictly to those accounts.
 *
 * Current proxy state is read from `GET /v8/management/credentials`
 * (`subscription_ends_at`, authoritative for active and idle credentials alike),
 * with fallback to `historyAccounts[].routing.subscription_ends_at` and
 * `knownPushed` for older proxies. Credentials are targeted and cached by their
 * unique `cred.id` (falling back to `cred.name`).
 */
export async function syncSubscriptionEndDatesToProxy(
  sql: Db,
  proxy: ProxyClient,
  opts?: {
    historyAccounts?: readonly QuotaHistoryAccount[];
    knownPushed?: Map<string, number | null>;
    onlyAccounts?: readonly { provider: string; source: string }[];
  },
): Promise<EndDateSyncResult> {
  const credentials = await proxy.listCredentials();
  const fileCredentials = credentials.filter((c) => c && !c.runtime_only);
  if (fileCredentials.length === 0) {
    return { checked: 0, updated: 0, errors: [] };
  }

  const onlySet = opts?.onlyAccounts
    ? new Set(
        opts.onlyAccounts
          .map((a) => {
            const p = a.provider.trim().toLowerCase();
            const s = a.source.trim();
            return p && s ? accountKey(p, s) : "";
          })
          .filter(Boolean),
      )
    : null;

  const subRows = await sql<Record<string, unknown>[]>`
    select provider, source, billing_day, cancelled_at, updated_at
    from subscriptions`;

  const managedAccounts = new Set<string>();
  const cancelledRows: Record<string, unknown>[] = [];
  for (const r of subRows) {
    const key = accountKey(String(r.provider).toLowerCase(), String(r.source));
    managedAccounts.add(key);
    if (r.cancelled_at !== null && r.cancelled_at !== undefined) {
      cancelledRows.push(r);
    }
  }

  const desiredByAccount = new Map<string, number | null>();
  if (cancelledRows.length > 0) {
    const [periods, sampleRows] = await Promise.all([
      loadSubscriptionPeriods(sql),
      sql<Record<string, unknown>[]>`
        select qs.provider, qs.source, qs.ts, qs.used_pct, qs.reset_at, qs.plan
        from quota_samples qs
        join subscriptions s
          on lower(qs.provider) = lower(s.provider)
         and qs.source = s.source
        where qs.window_id = ${SEVEN_DAY_WINDOW}
          and s.cancelled_at is not null
        order by qs.provider, qs.source, qs.ts`,
    ]);

    const { samplesByAccount } = parseQuotaSamples(sampleRows);
    for (const r of cancelledRows) {
      const provider = String(r.provider).toLowerCase();
      const source = String(r.source);
      const key = accountKey(provider, source);
      const cancelledAtMs = toMsOrNull(r.cancelled_at);
      const explicitBillingDay = r.billing_day === null ? null : num(r.billing_day);
      const updatedAtMs = toMsOrNull(r.updated_at);
      const { endsAtMs } = paidTimeline(
        provider,
        samplesByAccount.get(key) ?? [],
        explicitBillingDay,
        updatedAtMs,
        cancelledAtMs,
        periods.get(key),
      );
      desiredByAccount.set(key, endsAtMs);
    }
  }

  const historyByAuthId = new Map<string, QuotaHistoryAccount>();
  const historyByFileName = new Map<string, QuotaHistoryAccount>();
  for (const acc of opts?.historyAccounts ?? []) {
    if (acc.auth_id) historyByAuthId.set(acc.auth_id.trim(), acc);
    if (acc.file_name) historyByFileName.set(acc.file_name.trim(), acc);
  }

  let checked = 0;
  let updated = 0;
  const errors: string[] = [];
  for (const cred of fileCredentials) {
    const provider = cred.provider?.trim().toLowerCase() ?? "";
    const source = (cred.email || cred.label || cred.id || "").trim();
    const targetName = (cred.id || cred.name || "").trim();
    if (!provider || !source || !targetName) continue;

    const key = accountKey(provider, source);
    if (onlySet !== null) {
      if (!onlySet.has(key)) continue;
    } else if (!managedAccounts.has(key)) {
      continue;
    }
    checked++;

    const desired = desiredByAccount.get(key) ?? null;

    // Prefer the authoritative live credential field (present even when idle or
    // quota history is disabled), falling back to history routing and local cache.
    let current: number | null | undefined;
    if (Object.prototype.hasOwnProperty.call(cred, "subscription_ends_at")) {
      const raw = cred.subscription_ends_at;
      const parsed = typeof raw === "string" && raw.trim() !== "" ? Date.parse(raw) : Number.NaN;
      current = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
      opts?.knownPushed?.set(targetName, current);
    } else {
      const historyEntry =
        (cred.id ? historyByAuthId.get(cred.id.trim()) : undefined) ??
        (cred.name ? historyByFileName.get(cred.name.trim()) : undefined);
      if (historyEntry?.routing !== undefined) {
        const raw = historyEntry.routing.subscription_ends_at;
        current = typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : null;
        opts?.knownPushed?.set(targetName, current);
      } else if (opts?.knownPushed?.has(targetName)) {
        current = opts.knownPushed.get(targetName);
      }
    }

    const targeted = onlySet !== null;
    const needsPatch = targeted
      ? current === undefined || current !== desired
      : current !== undefined
        ? current !== desired
        : desired !== null;
    if (!needsPatch) continue;

    try {
      await proxy.patchCredentialFields(targetName, {
        subscription_ends_at: desired !== null ? new Date(desired).toISOString() : null,
      });
      opts?.knownPushed?.set(targetName, desired);
      updated++;
    } catch (error) {
      errors.push(`${targetName}: ${(error as Error).message}`);
    }
  }

  return { checked, updated, errors };
}

export interface SubscriptionRow {
  provider: string;
  source: string;
  plan: string | null;
  monthly_cost_usd: number | null;
  billing_day: number | null;
  cancelled_at: string | null;
  cancelled_at_ms?: number | null;
  note: string | null;
  updated_at_ms?: number | null;
}

export interface RecomputeResult {
  accounts: number;
  eventsChecked: number;
  eventsUpdated: number;
}

export interface AccountTierSpan {
  startMs: number;
  endMs: number | null;
  plan: string;
  monthlyCostUsd: number | null;
}

export interface AccountSummary {
  provider: string;
  source: string;
  plan: string | null;
  configured: boolean;
  cancelledAt: string | null;
  endsAt: string | null;
  monthlyCostUsd: number | null;
  billingDay: number | null;
  billingDayInferred?: boolean;
  tierHistory?: readonly AccountTierSpan[];
  /** ISO date of the current service period, independent of the renewal day. */
  startsOn?: string | null;
  startInferred?: boolean;
  periods?: readonly SubscriptionPeriod[];
  historyOnly?: boolean;
  currentCycle: CyclePricing | null;
  events: number;
  quotaWeeks: number;
  subCostUsd: number | null;
  apiCostUsd: number | null;
}

function accountKey(provider: string, source: string): string {
  return `${provider.toLowerCase()}\0${source}`;
}

function approxEqual(a: number | null, b: number | null, eps = 1e-9): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return Math.abs(a - b) <= eps;
}

interface ModelRate {
  inputCost: number;
  outputCost: number;
  cacheReadCost: number;
  cacheWriteCost: number;
  cacheWrite1hCost: number;
  reasoningCost: number;
  fastMultiplier: number;
}

interface StoredEvent extends AttrEvent {
  provider: string;
  rawProvider: string;
  source: string;
  prevQuotaWeeks: number | null;
  prevSubCostUsd: number | null;
}

async function loadModelRates(sql: Db): Promise<Map<string, ModelRate>> {
  const rows = await sql<Record<string, unknown>[]>`
    select model, input_cost, output_cost, cache_read_cost,
           cache_write_cost, cache_write_1h_cost, reasoning_cost, fast_multiplier
    from model_pricing
    where price_source is not null`;
  const out = new Map<string, ModelRate>();
  for (const r of rows) {
    out.set(String(r.model), {
      inputCost: num(r.input_cost),
      outputCost: num(r.output_cost),
      cacheReadCost: num(r.cache_read_cost),
      cacheWriteCost: num(r.cache_write_cost),
      cacheWrite1hCost: num(r.cache_write_1h_cost),
      reasoningCost: num(r.reasoning_cost),
      fastMultiplier: numOrNull(r.fast_multiplier) ?? 1,
    });
  }
  return out;
}

function parseStoredEvent(r: Record<string, unknown>, rates: ReadonlyMap<string, ModelRate>): StoredEvent {
  const rawProvider = String(r.provider);
  const provider = rawProvider.toLowerCase();
  const source = String(r.source);
  const model = String(r.model);
  const input = num(r.input_tokens);
  const cacheRead = num(r.cache_read_tokens);
  const cacheWrite = num(r.cache_write_tokens);
  const cacheWrite1h = num(r.cache_write_1h_tokens);
  const output = num(r.output_tokens);
  const reasoning = num(r.reasoning_tokens);
  const unclassified = num(r.unclassified_tokens);

  let apiCostUsd: number | null = null;
  let baseApiUsd: number | null = null;
  if (unclassified === 0) {
    const rate = rates.get(model);
    if (rate) {
      const base =
        input * rate.inputCost +
        cacheRead * rate.cacheReadCost +
        (cacheWrite - cacheWrite1h) * rate.cacheWriteCost +
        cacheWrite1h * rate.cacheWrite1hCost +
        (output - reasoning) * rate.outputCost +
        reasoning * rate.reasoningCost;
      baseApiUsd = base;
      apiCostUsd = r.speed === "fast" ? base * rate.fastMultiplier : base;
    }
  }

  return {
    eventId: String(r.event_id),
    provider,
    rawProvider,
    source,
    tsMs: toMs(r.ts),
    model,
    apiCostUsd,
    ...(provider === "codex" ? { baseApiUsd, forwardedSpeed: String(r.forwarded_speed ?? "unknown") } : {}),
    totalTokens: num(r.total_tokens),
    effectiveTokens: input + 0.1 * cacheRead + 1.25 * cacheWrite + 5.0 * output + unclassified,
    failed: r.failed === true,
    quotaUsedPct: numOrNull(r.quota_used_pct),
    quotaResetAtMs: toMsOrNull(r.quota_reset_at),
    prevQuotaWeeks: numOrNull(r.quota_weeks),
    prevSubCostUsd: numOrNull(r.sub_cost_usd),
  };
}

function sortStoredEvents(events: StoredEvent[]): void {
  events.sort((a, b) => a.tsMs - b.tsMs || a.eventId.localeCompare(b.eventId));
}

function parseSubscription(r: Record<string, unknown>): SubscriptionRow {
  const cancelledAtMs = toMsOrNull(r.cancelled_at);
  return {
    provider: String(r.provider).toLowerCase(),
    source: String(r.source),
    plan: r.plan ? String(r.plan) : null,
    monthly_cost_usd: numOrNull(r.monthly_cost_usd),
    billing_day: numOrNull(r.billing_day),
    cancelled_at: cancelledAtMs !== null ? new Date(cancelledAtMs).toISOString() : null,
    cancelled_at_ms: cancelledAtMs,
    note: r.note ? String(r.note) : null,
    updated_at_ms: toMsOrNull(r.updated_at),
  };
}

function parseSubscriptions(rows: readonly Record<string, unknown>[]): Map<string, SubscriptionRow> {
  const subs = new Map<string, SubscriptionRow>();
  for (const row of rows) {
    const sub = parseSubscription(row);
    subs.set(accountKey(sub.provider, sub.source), sub);
  }
  return subs;
}

function parseQuotaSamples(rows: readonly Record<string, unknown>[]): {
  samplesByAccount: Map<string, QuotaPoint[]>;
  planByAccount: Map<string, string>;
} {
  const samplesByAccount = new Map<string, QuotaPoint[]>();
  const planByAccount = new Map<string, string>();
  for (const r of rows) {
    const provider = String(r.provider).toLowerCase();
    const source = String(r.source);
    const key = accountKey(provider, source);
    let list = samplesByAccount.get(key);
    if (!list) samplesByAccount.set(key, (list = []));
    const plan = canonicalPlan(provider, r.plan ? String(r.plan) : null) || null;
    if (plan && (plan !== "max" || !planByAccount.has(key))) planByAccount.set(key, plan);
    list.push({
      tsMs: toMs(r.ts),
      usedPct: num(r.used_pct),
      resetAtMs: toMsOrNull(r.reset_at),
      plan,
    });
  }
  return { samplesByAccount, planByAccount };
}

/**
 * Compacts per-event quota header observations down to state-change points
 * (only keeping events where `usedPct` or `resetAtMs` changed vs the previous
 * event, or when more than 10 minutes elapsed). Preserves all resets and
 * high-water marks for `analyzeBillingCycles` at ~1% of the memory footprint.
 */
function compactEventQuotaPoints(events: readonly AttrEvent[], prevLast?: QuotaPoint | null): QuotaPoint[] {
  const out: QuotaPoint[] = [];
  let last: QuotaPoint | null = prevLast ?? null;
  for (const ev of events) {
    if (ev.quotaUsedPct === null) continue;
    const resetChanged =
      last === null ||
      (ev.quotaResetAtMs === null) !== (last.resetAtMs === null) ||
      (ev.quotaResetAtMs !== null &&
        last.resetAtMs !== null &&
        Math.abs(ev.quotaResetAtMs - last.resetAtMs) > RESET_MERGE_MS);
    const pctChanged = last === null || Math.abs(ev.quotaUsedPct - last.usedPct) > 1e-6;
    if (last === null || resetChanged || pctChanged || ev.tsMs - last.tsMs >= RESET_MERGE_MS) {
      const pt: QuotaPoint = { tsMs: ev.tsMs, usedPct: ev.quotaUsedPct, resetAtMs: ev.quotaResetAtMs, plan: null };
      out.push(pt);
      last = pt;
    }
  }
  return out;
}

interface ProratedSegment {
  startMs: number;
  endMs: number;
  partialStartMs: number;
  anchorDay: number;
  tierMonthlyUsd: number;
  proratedCostPerWeek: number;
  priorCycles: Map<string, CyclePricing>;
}

function effectiveAccountPlan(
  provider: string,
  sub: SubscriptionRow | null,
  discoveredPlan: string | null,
  segments: readonly TierSegment[],
): string {
  const { explicitPlan } = resolveEffectivePlanOverride(
    sub?.plan ?? null,
    sub ? sub.monthly_cost_usd : null,
    sub?.updated_at_ms ?? null,
    segments,
  );
  const latestSegPlan = segments.length > 0 ? segments[segments.length - 1]!.plan : "";
  return canonicalPlan(provider, explicitPlan || latestSegPlan || discoveredPlan || "");
}

function collectAccountChunksByGroup(
  provider: string,
  sub: SubscriptionRow | null,
  discoveredPlan: string | null,
  evs: readonly AttrEvent[],
  cleanSamples: readonly QuotaPoint[],
  chunksByGroup: Map<string, QuotaChunk[]>,
  usageMultiplierAt?: (tsMs: number) => number,
  fullSegments?: readonly TierSegment[],
): void {
  const segments = fullSegments ?? extractTierSegments(cleanSamples, provider);
  const push = (plan: string, chunks: QuotaChunk[]) => {
    if (chunks.length === 0) return;
    const group = `${provider}\0${canonicalPlan(provider, plan)}`;
    let arr = chunksByGroup.get(group);
    if (!arr) chunksByGroup.set(group, (arr = []));
    arr.push(...chunks);
  };
  if (segments.length <= 1) {
    const plan = effectiveAccountPlan(provider, sub, discoveredPlan, segments);
    push(plan, collectQuotaChunks(evs, cleanSamples, { usageMultiplierAt }));
    return;
  }
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const fromMs = i === 0 ? -Infinity : seg.startMs;
    const toMs = seg.endMs ?? Infinity;
    const segEvs = evs.filter((e) => e.tsMs >= fromMs && e.tsMs < toMs);
    if (segEvs.length === 0) continue;
    const segSamples = cleanSamples.filter((s) => s.tsMs >= fromMs && s.tsMs < toMs);
    const plan = i === segments.length - 1 ? effectiveAccountPlan(provider, sub, discoveredPlan, segments) : seg.plan;
    push(plan, collectQuotaChunks(segEvs, segSamples, { usageMultiplierAt }));
  }
}

function buildAccountWeightsAt(
  provider: string,
  sub: SubscriptionRow | null,
  discoveredPlan: string | null,
  segments: readonly TierSegment[],
  schedulesByGroup: ReadonlyMap<string, GroupWeightSchedule>,
): { weights: ModelWeights; weightsAt?: (tsMs: number) => ModelWeights } {
  const latestPlan = effectiveAccountPlan(provider, sub, discoveredPlan, segments);
  const latestSchedule = schedulesByGroup.get(`${provider}\0${latestPlan}`);
  if (segments.length <= 1) {
    return {
      weights: latestSchedule?.current ?? EMPTY_WEIGHTS,
      weightsAt: latestSchedule ? (tsMs) => resolveWeightsAt(latestSchedule, tsMs) : undefined,
    };
  }
  const spans = segments.map((seg, idx) => ({
    endMs: seg.endMs ?? Infinity,
    plan: idx === segments.length - 1 ? latestPlan : canonicalPlan(provider, seg.plan),
  }));
  return {
    weights: latestSchedule?.current ?? EMPTY_WEIGHTS,
    weightsAt: (tsMs: number) => {
      let plan = spans[spans.length - 1]!.plan;
      for (const span of spans) {
        if (tsMs < span.endMs) {
          plan = span.plan;
          break;
        }
      }
      const sched = schedulesByGroup.get(`${provider}\0${plan}`);
      return sched ? resolveWeightsAt(sched, tsMs) : EMPTY_WEIGHTS;
    },
  };
}

/** Use the same paid-through date and tier observations for holder and event pricing. */
function paidTimeline(
  provider: string,
  points: readonly QuotaPoint[],
  storedDay: number | null,
  updatedAtMs: number | null,
  cancelledAtMs: number | null,
  periods?: readonly SubscriptionPeriod[],
) {
  const samples = filterGlitchSamples(periods ? points.filter((p) => periodAt(periods, p.tsMs) !== null) : points);
  const segments = extractTierSegments(samples, provider, { samplesAlreadyCleaned: true });
  const day = resolveEffectiveBillingDay(provider, storedDay, updatedAtMs, segments, cancelledAtMs);
  const endsAtMs = subscriptionEndsAtMs(cancelledAtMs, day.billingDay);
  if (endsAtMs !== null && samples.length && samples.at(-1)!.tsMs >= endsAtMs) {
    // A poll after expiry may report a new plan. It must not turn the
    // previous term into a pre-upgrade tier priced at the public default.
    const paid = samples.filter((p) => p.tsMs < endsAtMs);
    return {
      ...day,
      endsAtMs,
      samples: paid,
      segments: extractTierSegments(paid, provider, { samplesAlreadyCleaned: true }),
    };
  }
  return { ...day, endsAtMs, samples, segments };
}

function buildAccountCostFn(
  provider: string,
  sub: SubscriptionRow | null,
  samples: readonly QuotaPoint[],
  eventQuotaPoints: readonly QuotaPoint[],
  discoveredPlan: string | null,
  periods?: readonly SubscriptionPeriod[],
): {
  cycles: Map<string, CyclePricing>;
  costPerWeekAt: (tsMs: number) => number | null;
  upgradeSig: string;
  segments: TierSegment[];
} {
  const {
    billingDay,
    endsAtMs,
    samples: sortedMerged,
    segments,
  } = paidTimeline(
    provider,
    [...samples, ...eventQuotaPoints],
    sub?.billing_day ?? null,
    sub?.updated_at_ms ?? null,
    sub?.cancelled_at_ms ?? null,
    periods,
  );
  const { explicitPlan, explicitMonthlyCost } = resolveEffectivePlanOverride(
    sub?.plan ?? null,
    sub ? sub.monthly_cost_usd : null,
    sub?.updated_at_ms ?? null,
    segments,
  );

  const cycles = analyzeBillingCycles(sortedMerged, {
    provider,
    segments,
    samplesAlreadyCleaned: true,
    billingDay,
    explicitMonthlyCost,
    explicitPlan,
  });

  const fallbackPlan =
    explicitPlan ??
    (endsAtMs === null && !periods ? discoveredPlan : resolvePlanTimeline(sortedMerged, null, provider));
  const fallbackMonthly =
    explicitMonthlyCost !== null ? explicitMonthlyCost : defaultPlanMonthlyCost(provider, fallbackPlan);

  // Build time-prorated pricing for any pre-upgrade tier segments cut short by
  // a higher-tier upgrade (matches Stripe/Anthropic/OpenAI linear proration).
  const proratedSegments: ProratedSegment[] = [];
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    const nextSeg = segments[i + 1]!;
    if (seg.endMs === null || !nextSeg.isUpgrade) continue;
    const tierMonthly = defaultPlanMonthlyCost(provider, seg.plan);
    if (tierMonthly === null) continue;
    const useStoredBillingDay =
      !seg.isUpgrade &&
      sub?.billing_day !== null &&
      sub?.billing_day !== undefined &&
      (sub.updated_at_ms === null || sub.updated_at_ms === undefined || sub.updated_at_ms <= nextSeg.startMs);
    const anchorDay =
      provider === "codex"
        ? (billingDay ?? 1)
        : useStoredBillingDay
          ? sub.billing_day!
          : new Date(seg.startMs).getUTCDate();
    const closingCycle = billingCycleFor(seg.endMs - 1, anchorDay);
    // A short Codex history can straddle renewal. Split at the actual boundary
    // and use the full cycle length even when the first sample arrived late.
    const partialStartMs =
      provider === "codex"
        ? Math.max(seg.startMs, closingCycle.startMs)
        : seg.endMs - seg.startMs < 28 * DAY_MS
          ? seg.startMs
          : closingCycle.startMs;
    const partialCycleDays =
      provider === "codex"
        ? closingCycle.days
        : billingCycleFor(partialStartMs, new Date(partialStartMs).getUTCDate()).days;
    const elapsedDays = Math.max(0, (seg.endMs - partialStartMs) / DAY_MS);
    const proratedUsd = tierMonthly * Math.min(1, elapsedDays / partialCycleDays);
    const partialBurnedWeeks = computeBurnedWeeksInRange(
      sortedMerged,
      partialStartMs,
      seg.endMs,
      seg.resetOnStart && partialStartMs === seg.startMs,
    );
    const suppliedWeeks = Math.max(elapsedDays / 7, partialBurnedWeeks);
    const proratedCostPerWeek = suppliedWeeks > 0 ? proratedUsd / suppliedWeeks : tierMonthly / (partialCycleDays / 7);
    const priorCycles =
      seg.startMs < partialStartMs
        ? analyzeBillingCycles(
            sortedMerged.filter((p) => (i === 0 || p.tsMs >= seg.startMs) && p.tsMs < partialStartMs),
            {
              provider,
              billingDay: anchorDay,
              explicitMonthlyCost: tierMonthly,
              explicitPlan: seg.plan,
            },
          )
        : new Map<string, CyclePricing>();
    proratedSegments.push({
      startMs: seg.startMs,
      endMs: seg.endMs,
      partialStartMs,
      anchorDay,
      tierMonthlyUsd: tierMonthly,
      proratedCostPerWeek,
      priorCycles,
    });
  }

  const latestSeg = segments.length > 0 ? segments[segments.length - 1]! : null;

  // Compact plan timeline from quota_samples as a fallback for non-upgrade tier changes (e.g. downgrades).
  const planPoints: { tsMs: number; plan: string }[] = [];
  const termStart = periods?.find((p) => p.endMs === null)?.startMs;
  for (const s of samples) {
    if (termStart !== undefined && s.tsMs < termStart) continue;
    if (endsAtMs !== null && s.tsMs >= endsAtMs) break;
    const p = canonicalPlan(provider, s.plan);
    if (!p) continue;
    if (planPoints.length === 0 || planPoints[planPoints.length - 1]!.plan !== p) {
      planPoints.push({ tsMs: s.tsMs, plan: p });
    }
  }
  const planAtTs = (tsMs: number): string | null => {
    if (planPoints.length === 0) return null;
    let cur = planPoints[0]!.plan;
    for (let i = 0; i < planPoints.length; i++) {
      if (planPoints[i]!.tsMs <= tsMs) cur = planPoints[i]!.plan;
      else break;
    }
    return cur;
  };

  // Recalculate closed terms lazily, using only their own samples and saved
  // pricing. Resubscribing on a different anchor must not move a past expiry.
  const previousRates = new Map<SubscriptionPeriod, (tsMs: number) => number | null>();
  const costPerWeekAt = (tsMs: number): number | null => {
    const previous = periodAt(periods, tsMs);
    if (previous === null) return 0;
    if (previous) {
      let rate = previousRates.get(previous);
      if (!rate) {
        const inPeriod = (p: QuotaPoint) => p.tsMs >= previous.startMs && p.tsMs < previous.endMs;
        const archived = {
          provider,
          source: sub?.source ?? "",
          plan: previous.plan,
          monthly_cost_usd: previous.monthlyCostUsd,
          billing_day: previous.billingDay,
          updated_at_ms: previous.endMs,
          note: null,
          cancelled_at: null,
        };
        rate = buildAccountCostFn(
          provider,
          archived,
          samples.filter(inPeriod),
          eventQuotaPoints.filter(inPeriod),
          previous.plan,
        ).costPerWeekAt;
        previousRates.set(previous, rate);
      }
      return rate(tsMs);
    }
    if (endsAtMs !== null && tsMs >= endsAtMs) return 0;
    if (proratedSegments.length > 0 && tsMs < proratedSegments[proratedSegments.length - 1]!.endMs) {
      let matched = proratedSegments[0]!;
      for (const pseg of proratedSegments) {
        if (tsMs < pseg.endMs) {
          matched = pseg;
          break;
        }
      }
      if (tsMs >= matched.partialStartMs || (matched.partialStartMs === matched.startMs && tsMs < matched.startMs)) {
        return matched.proratedCostPerWeek;
      }
      const fullCycle = billingCycleFor(tsMs, matched.anchorDay);
      return matched.priorCycles.get(fullCycle.key)?.costPerWeek ?? matched.tierMonthlyUsd / fullCycle.scheduledWeeks;
    }
    let cycle = billingCycleFor(tsMs, billingDay);
    if (
      provider !== "codex" &&
      latestSeg?.isUpgrade &&
      tsMs >= latestSeg.startMs &&
      cycle.endMs - latestSeg.startMs <= DAY_MS &&
      tsMs < cycle.endMs
    ) {
      cycle = billingCycleFor(cycle.endMs, billingDay);
    }
    const found = cycles.get(cycle.key);
    const effectiveWeeks = found ? found.effectiveWeeks : cycle.scheduledWeeks;
    const activePlan = planAtTs(tsMs);
    if (activePlan && fallbackPlan && isPlanTierChange(activePlan, fallbackPlan, provider)) {
      const historicalMonthly = defaultPlanMonthlyCost(provider, activePlan);
      if (historicalMonthly !== null && effectiveWeeks > 0) {
        return historicalMonthly / effectiveWeeks;
      }
    }
    if (found) return found.costPerWeek;
    return fallbackMonthly !== null && effectiveWeeks > 0 ? fallbackMonthly / effectiveWeeks : null;
  };

  const upgradeSig = `${billingDay ?? ""}|${endsAtMs ?? ""}|${segments.map((s) => `${s.plan}:${s.startMs}:${s.endMs ?? ""}`).join(",")}`;
  return { cycles, costPerWeekAt, upgradeSig, segments };
}

async function applyEventCostUpdates(
  sql: Db,
  updateIds: readonly string[],
  updateWeeks: readonly (number | null)[],
  updateCosts: readonly (number | null)[],
  meter: CodexMeter,
): Promise<void> {
  if (updateIds.length === 0 && !meter.dirty) return;
  // Serialize concurrent recomputes (e.g. CLI + daemon) via a transaction-scoped
  // advisory lock so bulk updates never contend on row-level transactionid locks.
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext('slopboard_subscriptions_recompute'))`;
    await meter.write(tx);
    for (let i = 0; i < updateIds.length; i += 5000) {
      const ids = updateIds.slice(i, i + 5000);
      const weeks = updateWeeks.slice(i, i + 5000);
      const costs = updateCosts.slice(i, i + 5000);
      await tx.unsafe(
        `update events e
         set quota_weeks = v.q,
             sub_cost_usd = v.c
         from unnest($1::text[], $2::double precision[], $3::double precision[]) as v(id, q, c)
         where e.event_id = v.id`,
        [ids, weeks, costs],
      );
    }
  });
}

/**
 * Recomputes `quota_weeks` and `sub_cost_usd` on `events` for all accounts,
 * using stored `subscriptions`, `quota_samples`, and per-event
 * `quota_used_pct` / `quota_reset_at`.
 *
 * Queries `events` directly (without `events_v` or a Postgres `ORDER BY`) and
 * sorts per-account slices in memory so Postgres never spills external sort
 * temp files to disk.
 */
export async function recomputeSubscriptionCosts(sql: Db): Promise<RecomputeResult> {
  return new SubscriptionSyncEngine(sql).syncFull({ forceWeights: true, exact: true });
}

// ------------------------------------------------------------ admin helpers

export async function upsertSubscription(
  sql: Db,
  input: {
    provider: string;
    source: string;
    monthlyCostUsd: number | null;
    billingDay?: number | null;
    plan?: string | null;
    note?: string | null;
    startsOn?: string;
  },
): Promise<SubscriptionRow> {
  const provider = input.provider.trim().toLowerCase();
  const source = input.source.trim();
  if (!provider) throw new Error("provider is required");
  if (!source) throw new Error("account is required");
  if (input.monthlyCostUsd !== null && (!Number.isFinite(input.monthlyCostUsd) || input.monthlyCostUsd < 0)) {
    throw new Error("monthly cost must be a non-negative number");
  }
  const billingDay = input.billingDay ?? null;
  if (billingDay !== null && (!Number.isInteger(billingDay) || billingDay < 1 || billingDay > 31)) {
    throw new Error("billing day must be an integer between 1 and 31");
  }
  const plan = canonicalPlan(provider, input.plan) || null;
  const note = input.note?.trim() || null;

  return sql.begin(async (tx) => {
    const [row] = await tx<Record<string, unknown>[]>`
      insert into subscriptions (provider, source, plan, monthly_cost_usd, billing_day, note, updated_at)
      values (${provider}, ${source}, ${plan}, ${input.monthlyCostUsd}, ${billingDay}, ${note}, now())
      on conflict (provider, source) do update set
        plan = coalesce(excluded.plan, subscriptions.plan),
        monthly_cost_usd = coalesce(excluded.monthly_cost_usd, subscriptions.monthly_cost_usd),
        billing_day = coalesce(excluded.billing_day, subscriptions.billing_day),
        note = coalesce(excluded.note, subscriptions.note),
        updated_at = case when excluded.plan is null and excluded.monthly_cost_usd is null
          and excluded.billing_day is null then subscriptions.updated_at else now() end
      returning provider, source, plan, monthly_cost_usd::float8 as monthly_cost_usd, billing_day, cancelled_at, note`;

    const sub = parseSubscription(row!);
    if (input.startsOn !== undefined) {
      await setPeriodStart(tx, provider, source, input.startsOn, sub.cancelled_at);
    } else {
      // Re-adding a removed account must not fill the gap since its last
      // closed period. Leave an existing open period alone on ordinary edits.
      await tx`
        insert into subscription_periods (provider, source, starts_on)
        select ${provider}, ${source}, (now() at time zone 'UTC')::date
        where exists (select 1 from subscription_periods
                      where provider = ${provider} and source = ${source} and ends_on is not null)
        on conflict (provider, source, ends_on) do nothing`;
    }
    return sub;
  });
}

/** Caller holds the row lock. A reset (null) archives the expired term without restarting service. */
async function clearCancellation(tx: Db, provider: string, source: string, resumedOn: string | null | undefined) {
  const nowMs = Date.now();
  const account = (await listSubscriptions(tx, nowMs, { includeEventStats: false })).find(
    (a) => a.provider === provider && a.source === source,
  );
  if (!account?.endsAt || Date.parse(account.endsAt) > nowMs) {
    if (account?.endsAt && !canUncancel(provider)) {
      throw new UsageError(
        `${provider[0]!.toUpperCase()}${provider.slice(1)} does not allow undoing a cancellation. ${source} stays cancelled and ends ${account.endsAt.slice(0, 10)}.`,
      );
    }
    if (resumedOn != null) throw new UsageError("A restart date requires a lapsed subscription");
    return;
  }

  const end = account.endsAt.slice(0, 10);
  await tx`
    insert into subscription_periods (provider, source, starts_on, ends_on, plan, monthly_cost_usd, billing_day)
    values (${provider}, ${source}, ${account.startsOn}::date, ${end}::date, ${account.plan},
            ${account.monthlyCostUsd}, ${account.billingDay})`;
  if (resumedOn === null) {
    await tx`delete from subscription_periods where provider = ${provider} and source = ${source} and ends_on is null`;
  } else {
    await setPeriodStart(tx, provider, source, resumedOn ?? new Date(nowMs).toISOString().slice(0, 10));
  }
}

export function setSubscriptionCancelled(
  sql: Db,
  provider: string,
  source: string,
  cancelledAt: Date | null,
  resumedOn?: string,
): Promise<SubscriptionRow> {
  return sql.begin((tx) => setSubscriptionCancelledInTransaction(tx, provider, source, cancelledAt, resumedOn));
}

export async function setSubscriptionCancelledInTransaction(
  tx: Db,
  provider: string,
  source: string,
  cancelledAt: Date | null,
  resumedOn?: string,
): Promise<SubscriptionRow> {
  const p = provider.trim().toLowerCase();
  const s = source.trim();
  if (!p || !s) throw new Error("provider and account are required");
  if (cancelledAt !== null && Number.isNaN(cancelledAt.getTime())) {
    throw new Error("invalid cancellation timestamp");
  }
  const [current] = await tx`select cancelled_at from subscriptions where provider = ${p} and source = ${s} for update`;
  if (cancelledAt) {
    if (current?.cancelled_at) {
      const account = (await listSubscriptions(tx, Date.now(), { includeEventStats: false })).find(
        (a) => a.provider === p && a.source === s,
      );
      if (account?.endsAt && Date.parse(account.endsAt) <= Math.min(Date.now(), cancelledAt.getTime())) {
        throw new UsageError("Record the restart before cancelling a later paid period");
      }
    }
    const [period] = await tx`select starts_on::text from subscription_periods
      where provider = ${p} and source = ${s} and ends_on is null`;
    if (period && cancelledAt.toISOString().slice(0, 10) < period.starts_on) {
      throw new UsageError("Cancellation cannot precede the paid start");
    }
  } else if (current?.cancelled_at || resumedOn !== undefined) {
    await clearCancellation(tx, p, s, resumedOn);
  }
  // Cancellation must not pin stale pre-upgrade overrides by changing updated_at.
  const rows = await tx<Record<string, unknown>[]>`
    insert into subscriptions (provider, source, cancelled_at)
    values (${p}, ${s}, ${cancelledAt})
    on conflict (provider, source) do update set cancelled_at = excluded.cancelled_at
    returning provider, source, plan, monthly_cost_usd::float8 as monthly_cost_usd, billing_day, cancelled_at, note`;
  return parseSubscription(rows[0]!);
}

export async function deleteSubscription(sql: Db, provider: string, source: string): Promise<boolean> {
  const p = provider.trim().toLowerCase();
  const s = source.trim();
  return sql.begin(async (tx) => {
    const [current] =
      await tx`select cancelled_at from subscriptions where provider = ${p} and source = ${s} for update`;
    if (!current) return false;
    if (current.cancelled_at) await clearCancellation(tx, p, s, null);
    await tx`delete from subscriptions where provider = ${p} and source = ${s}`;
    return true;
  });
}

/** Share the weekly history between account summaries and the billing forecast. */
export async function loadSubscriptionInputs(sql: Db) {
  const [subRows, sampleRows] = await Promise.all([
    sql<Record<string, unknown>[]>`
      select provider, source, plan, monthly_cost_usd::float8 as monthly_cost_usd, billing_day, cancelled_at, updated_at, created_at
      from subscriptions`,
    sql<Record<string, unknown>[]>`
      select provider, source, ts, used_pct::float8 as used_pct, reset_at, plan
      from quota_samples
      where window_id = ${SEVEN_DAY_WINDOW}
      order by provider, source, ts`,
  ]);
  return { subRows, sampleRows };
}

export type SubscriptionInputs = Awaited<ReturnType<typeof loadSubscriptionInputs>>;

export interface ListSubscriptionsOptions {
  inputs?: Promise<SubscriptionInputs>;
  /** Include closed periods of removed manual accounts for holder reports. */
  includeHistoryOnly?: boolean;
  /** Include per-account event/quota/cost aggregates from `events_source_buckets`. Default true. */
  includeEventStats?: boolean;
  /** Caller already ran `ensureRollupsFresh(sql)` in this request. */
  rollupsFresh?: boolean;
}

/** Lists every configured or observed account with its current billing cycle pricing and spend. */
export async function listSubscriptions(
  sql: Db,
  nowMs = Date.now(),
  opts: ListSubscriptionsOptions = {},
): Promise<AccountSummary[]> {
  const includeEventStats = opts.includeEventStats ?? true;
  if (includeEventStats && !opts.rollupsFresh) {
    await ensureRollupsFresh(sql);
  }
  const [{ subRows, sampleRows }, eventAggRows, periodsByAccount] = await Promise.all([
    opts.inputs ?? loadSubscriptionInputs(sql),
    includeEventStats
      ? (sql.unsafe(`
          select
            r.provider,
            r.source,
            sum(r.total_events)::int as events,
            coalesce(sum(r.quota_weeks), 0)::float8 as quota_weeks,
            sum(r.sub_cost_usd)::float8 as sub_cost_usd,
            sum(${ROLLUP_API_COST_SQL})::float8 as api_cost_usd
          from events_source_buckets r
          left join model_pricing mp on mp.model = r.model
          group by 1, 2`) as Promise<Record<string, unknown>[]>)
      : Promise.resolve<Record<string, unknown>[]>([]),
    loadSubscriptionPeriods(sql),
  ]);

  const subs = new Map<
    string,
    {
      provider: string;
      source: string;
      plan: string | null;
      cost: number | null;
      billingDay: number | null;
      cancelledAtMs: number | null;
      updatedAtMs: number | null;
      createdAtMs: number | null;
    }
  >();
  const allKeys = new Map<string, { provider: string; source: string }>();

  for (const r of subRows) {
    const provider = String(r.provider).toLowerCase();
    const source = String(r.source);
    const key = accountKey(provider, source);
    subs.set(key, {
      provider,
      source,
      plan: r.plan ? String(r.plan) : null,
      cost: numOrNull(r.monthly_cost_usd),
      billingDay: r.billing_day === null ? null : num(r.billing_day),
      cancelledAtMs: toMsOrNull(r.cancelled_at),
      updatedAtMs: toMsOrNull(r.updated_at),
      createdAtMs: toMsOrNull(r.created_at),
    });
    allKeys.set(key, { provider, source });
  }

  const samplesByAccount = new Map<string, QuotaPoint[]>();
  for (const r of sampleRows) {
    const provider = String(r.provider).toLowerCase();
    const source = String(r.source);
    const key = accountKey(provider, source);
    allKeys.set(key, { provider, source });
    let list = samplesByAccount.get(key);
    if (!list) samplesByAccount.set(key, (list = []));
    list.push({
      tsMs: toMs(r.ts),
      usedPct: num(r.used_pct),
      resetAtMs: toMsOrNull(r.reset_at),
      plan: r.plan ? String(r.plan) : null,
    });
  }

  const aggByAccount = new Map<
    string,
    { events: number; quotaWeeks: number; subCostUsd: number | null; apiCostUsd: number | null }
  >();
  for (const r of eventAggRows) {
    const provider = String(r.provider).toLowerCase();
    const source = String(r.source);
    const key = accountKey(provider, source);
    allKeys.set(key, { provider, source });
    aggByAccount.set(key, {
      events: num(r.events),
      quotaWeeks: num(r.quota_weeks),
      subCostUsd: numOrNull(r.sub_cost_usd),
      apiCostUsd: numOrNull(r.api_cost_usd),
    });
  }

  // Indexed lookups per account cover first use before the first weekly
  // poll and providers with only short-window quota data. Avoid scanning events.
  const accounts = [...allKeys.values()];
  const firstSeenByAccount = new Map<string, number>();
  if (accounts.length) {
    const rows = await sql.unsafe(
      `select a.provider, a.source, least(
         (select ts from events where provider = a.provider and source = a.source order by ts limit 1),
         (select ts from quota_samples where provider = a.provider and source = a.source order by ts limit 1)
       ) as first_seen
       from unnest($1::text[], $2::text[]) a(provider, source)`,
      [accounts.map((a) => a.provider), accounts.map((a) => a.source)],
    );
    for (const r of rows) {
      const first = toMsOrNull(r.first_seen);
      if (first !== null) firstSeenByAccount.set(accountKey(r.provider, r.source), first);
    }
  }

  if (opts.includeHistoryOnly) {
    for (const [key, periods] of periodsByAccount) {
      if (allKeys.has(key) || !periods.some((p) => p.endMs !== null)) continue;
      const [provider, source] = key.split("\0") as [string, string];
      allKeys.set(key, { provider, source });
    }
  }

  const out: AccountSummary[] = [];
  for (const [key, { provider, source }] of allKeys) {
    const sub = subs.get(key);
    const agg = aggByAccount.get(key);
    const periods = periodsByAccount.get(key);
    const cancelledAtMs = sub?.cancelledAtMs ?? null;
    const { samples, segments, billingDay, inferredFromUpgrade, endsAtMs } = paidTimeline(
      provider,
      samplesByAccount.get(key) ?? [],
      sub?.billingDay ?? null,
      sub?.updatedAtMs ?? null,
      cancelledAtMs,
      periods,
    );
    const { explicitPlan, explicitMonthlyCost } = resolveEffectivePlanOverride(
      sub?.plan ?? null,
      sub ? sub.cost : null,
      sub?.updatedAtMs ?? null,
      segments,
    );
    const cycles = analyzeBillingCycles(samples, {
      provider,
      billingDay,
      explicitMonthlyCost,
      explicitPlan,
      samplesAlreadyCleaned: true,
      segments,
    });
    const curCycleKey = billingCycleFor(nowMs, billingDay).key;
    let currentCycle = cycles.get(curCycleKey) ?? null;
    if (!currentCycle) {
      const cycle = billingCycleFor(nowMs, billingDay);
      const plan = canonicalPlan(provider, explicitPlan) || resolvePlanTimeline(samples, null, provider);
      const monthly = explicitMonthlyCost !== null ? explicitMonthlyCost : defaultPlanMonthlyCost(provider, plan);
      currentCycle = {
        cycle,
        plan,
        monthlyCostUsd: monthly,
        bonusWeeks: 0,
        effectiveWeeks: cycle.scheduledWeeks,
        costPerWeek: monthly !== null ? monthly / cycle.scheduledWeeks : null,
        resets: [],
      };
    }
    const tierHistory: AccountTierSpan[] | undefined =
      segments.length > 0
        ? segments.map((seg, idx) => {
            const isLatest = idx === segments.length - 1;
            const spanPlan = isLatest ? (currentCycle.plan ?? seg.plan) : seg.plan;
            const spanCost = isLatest ? currentCycle.monthlyCostUsd : defaultPlanMonthlyCost(provider, seg.plan);
            return {
              startMs: seg.startMs,
              endMs: seg.endMs,
              plan: spanPlan,
              monthlyCostUsd: spanCost,
            };
          })
        : undefined;
    const explicitStart = periods?.find((p) => p.endMs === null)?.startMs;
    // A backdated cancellation is evidence of service on that date, even
    // when the account was registered or first observed after it expired.
    const firstSeen = Math.min(
      firstSeenByAccount.get(key) ?? Infinity,
      sub?.createdAtMs ?? Infinity,
      cancelledAtMs ?? Infinity,
    );
    const startMs = explicitStart ?? (Number.isFinite(firstSeen) ? firstSeen : null);
    const historyOnly = periods?.at(-1)?.endMs != null || (!sub && !agg && !samplesByAccount.has(key));
    if (historyOnly && !opts.includeHistoryOnly) continue;
    out.push({
      provider,
      source,
      plan: currentCycle.plan,
      configured: sub !== undefined,
      ...(historyOnly ? { historyOnly } : {}),
      startsOn: startMs != null ? new Date(startMs).toISOString().slice(0, 10) : null,
      startInferred: explicitStart == null && startMs != null,
      periods,
      cancelledAt: cancelledAtMs !== null ? new Date(cancelledAtMs).toISOString() : null,
      endsAt: endsAtMs !== null ? new Date(endsAtMs).toISOString() : null,
      monthlyCostUsd: currentCycle.monthlyCostUsd,
      billingDay,
      billingDayInferred: inferredFromUpgrade,
      ...(tierHistory ? { tierHistory } : {}),
      currentCycle:
        historyOnly || periodAt(periods, nowMs) === null || (endsAtMs !== null && nowMs >= endsAtMs)
          ? null
          : currentCycle,
      events: agg?.events ?? 0,
      quotaWeeks: agg?.quotaWeeks ?? 0,
      subCostUsd: agg?.subCostUsd ?? null,
      apiCostUsd: agg?.apiCostUsd ?? null,
    });
  }

  return out.sort((a, b) => a.provider.localeCompare(b.provider) || a.source.localeCompare(b.source));
}

// ------------------------------------------------------------ background scheduler (incremental & cached)

interface SerializedWeightsEntry {
  schema?: string;
  provider: string;
  plan: string;
  baselineRate: number;
  tokenBaselineRate: number;
  multipliers: Record<string, number>;
  tokenMultipliers?: Record<string, number>;
}

function serializeWeightsMap(map: ReadonlyMap<string, ModelWeights>): SerializedWeightsEntry[] {
  const out: SerializedWeightsEntry[] = [];
  for (const [k, w] of map) {
    const sep = k.indexOf("\0");
    const provider = sep === -1 ? k : k.slice(0, sep);
    const plan = sep === -1 ? "" : k.slice(sep + 1);
    out.push({
      schema: APPLIED_WEIGHTS_SCHEMA,
      provider,
      plan,
      baselineRate: w.baselineRate,
      tokenBaselineRate: w.tokenBaselineRate,
      multipliers: Object.fromEntries(w.multipliers),
      ...(w.tokenMultipliers && w.tokenMultipliers.size > 0
        ? { tokenMultipliers: Object.fromEntries(w.tokenMultipliers) }
        : {}),
    });
  }
  return out;
}

function deserializeWeightsMap(raw: unknown): Map<string, ModelWeights> | null {
  if (!Array.isArray(raw)) return null;
  const out = new Map<string, ModelWeights>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (obj.schema !== APPLIED_WEIGHTS_SCHEMA) return null;
    if (typeof obj.provider !== "string") continue;
    const plan = typeof obj.plan === "string" ? obj.plan : "";
    const baselineRate =
      typeof obj.baselineRate === "number" && Number.isFinite(obj.baselineRate) ? obj.baselineRate : 0;
    const tokenBaselineRate =
      typeof obj.tokenBaselineRate === "number" && Number.isFinite(obj.tokenBaselineRate) ? obj.tokenBaselineRate : 0;
    const multipliers = new Map<string, number>();
    if (obj.multipliers && typeof obj.multipliers === "object" && !Array.isArray(obj.multipliers)) {
      for (const [m, mv] of Object.entries(obj.multipliers as Record<string, unknown>)) {
        if (typeof mv === "number" && Number.isFinite(mv)) multipliers.set(m, mv);
      }
    }
    const tokenMultipliers = new Map<string, number>();
    if (obj.tokenMultipliers && typeof obj.tokenMultipliers === "object" && !Array.isArray(obj.tokenMultipliers)) {
      for (const [m, mv] of Object.entries(obj.tokenMultipliers as Record<string, unknown>)) {
        if (typeof mv === "number" && Number.isFinite(mv)) tokenMultipliers.set(m, mv);
      }
    }
    out.set(`${obj.provider}\0${plan}`, { baselineRate, tokenBaselineRate, multipliers, tokenMultipliers });
  }
  return out.size > 0 ? out : null;
}

function relDrift(a: number, b: number): number {
  if (a === b) return 0;
  const denom = Math.max(Math.abs(a), Math.abs(b), 1e-12);
  return Math.abs(a - b) / denom;
}

/** True when two fitted weight maps agree within `maxRelDrift` on every group and model. */
export function weightsWithinTolerance(
  applied: ReadonlyMap<string, ModelWeights>,
  candidate: ReadonlyMap<string, ModelWeights>,
  maxRelDrift = WEIGHT_DRIFT_THRESHOLD,
): boolean {
  if (applied.size !== candidate.size) return false;
  for (const [group, cw] of candidate) {
    const aw = applied.get(group);
    if (!aw) return false;
    if (relDrift(aw.baselineRate, cw.baselineRate) > maxRelDrift) return false;
    if (relDrift(aw.tokenBaselineRate, cw.tokenBaselineRate) > maxRelDrift) return false;
    const models = new Set([...aw.multipliers.keys(), ...cw.multipliers.keys()]);
    for (const m of models) {
      if (relDrift(aw.multipliers.get(m) ?? 1, cw.multipliers.get(m) ?? 1) > maxRelDrift) return false;
    }
    const tokModels = new Set([...(aw.tokenMultipliers?.keys() ?? []), ...(cw.tokenMultipliers?.keys() ?? [])]);
    for (const m of tokModels) {
      if (relDrift(aw.tokenMultipliers?.get(m) ?? 1, cw.tokenMultipliers?.get(m) ?? 1) > maxRelDrift) return false;
    }
  }
  return true;
}

function cycleRatesOf(cycles: ReadonlyMap<string, CyclePricing>): Map<string, number | null> {
  const out = new Map<string, number | null>();
  for (const [k, c] of cycles) out.set(k, c.costPerWeek);
  return out;
}

function cycleRatesChanged(
  prev: ReadonlyMap<string, number | null>,
  next: ReadonlyMap<string, number | null>,
): boolean {
  for (const [k, v] of next) {
    if (!prev.has(k)) continue;
    if (!approxEqual(prev.get(k) ?? null, v, 1e-6)) return true;
  }
  return false;
}

function shouldUpdateEvent(ev: StoredEvent, res: AttrResult, isTrailing: boolean): boolean {
  if (!isTrailing) {
    return !approxEqual(ev.prevQuotaWeeks, res.quotaWeeks) || !approxEqual(ev.prevSubCostUsd, res.subCostUsd);
  }
  // Open trailing batch: always populate newly arrived NULL rows immediately,
  // but avoid rewriting hundreds of already-estimated rows on tiny cap-rescaling
  // changes until the next real quota tick finalizes them with exact conservation.
  if ((ev.prevQuotaWeeks === null) !== (res.quotaWeeks === null)) return true;
  if ((ev.prevSubCostUsd === null) !== (res.subCostUsd === null)) return true;
  return (
    !approxEqual(ev.prevQuotaWeeks, res.quotaWeeks, TRAILING_QUOTA_EPSILON) ||
    !approxEqual(ev.prevSubCostUsd, res.subCostUsd, TRAILING_COST_EPSILON)
  );
}

interface DirtyAccount {
  provider: string;
  source: string;
  /** Oldest request start in a collector batch. Absent on a quota-only refresh. */
  earliestMs?: number;
}

interface AccountCacheState {
  provider: string;
  rawProviders: Set<string>;
  source: string;
  checkpoint: AttributionCheckpoint | null;
  cycleRates: Map<string, number | null>;
  upgradeSig: string;
  eventQuotaPoints: QuotaPoint[];
  lastEventQuotaTsMs: number;
}

/**
 * Stateful, incremental subscription cost engine used by the long-running
 * server daemon. Avoids rescanning or rewriting historical events on every
 * collector tick by:
 *   1. Caching fitted weights, billing-cycle rates, and per-account closed-tick
 *      checkpoints in memory.
 *   2. Querying only the un-settled tail of dirty accounts via
 *      `events_provider_source_ts_idx` (`ts >= checkpoint.boundaryTsMs`).
 *   3. Suppressing micro-churn on open trailing batches and checking rolling
 *      14-day model weights hourly (rewriting only the active epoch on >2%
 *      relative drift, or recomputing on explicit subscription/price changes).
 */
export class SubscriptionSyncEngine {
  private initialized = false;
  private configStamp = "";
  private lastWeightFitAt = 0;
  private subs = new Map<string, SubscriptionRow>();
  private periods = new Map<string, SubscriptionPeriod[]>();
  private samplesByAccount = new Map<string, QuotaPoint[]>();
  private cleanSamplesByAccount = new Map<string, QuotaPoint[]>();
  private planByAccount = new Map<string, string>();
  private rates = new Map<string, ModelRate>();
  private usageMultipliers: UsageMultiplierWindow[] = [];
  private usageMultiplierFns = new Map<string, (tsMs: number) => number>();
  private weightsByGroup = new Map<string, ModelWeights>();
  private weightSchedulesByGroup = new Map<string, GroupWeightSchedule>();
  private accounts = new Map<string, AccountCacheState>();

  constructor(private readonly sql: Db) {}

  private usageMultiplierFn(provider: string): (tsMs: number) => number {
    const key = provider.toLowerCase();
    let fn = this.usageMultiplierFns.get(key);
    if (!fn) {
      fn = usageMultiplierFnFor(this.usageMultipliers, key);
      this.usageMultiplierFns.set(key, fn);
    }
    return fn;
  }

  private async fetchConfigStamp(): Promise<string> {
    const [row] = await this.sql<Record<string, unknown>[]>`
      select
        (select to_char(max(updated_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') from subscriptions) as sub_at,
        (select count(*) from subscriptions) as sub_n,
        (select to_char(max(cancelled_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') from subscriptions) as sub_cancel_at,
        (select count(cancelled_at) from subscriptions) as sub_cancel_n,
        (select to_char(max(updated_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') from subscription_periods) as periods,
        (select to_char(max(updated_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') from model_prices) as price_at,
        (select to_char(max(updated_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') from model_price_overrides) as ovr_at,
        (select count(*) from model_price_overrides) as ovr_n,
        (select coalesce(
          string_agg(
            id::text || ':' || provider || ':' || multiplier::text || ':' ||
            to_char(starts_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') || ':' ||
            coalesce(to_char(ends_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'), ''),
            ',' order by id
          ),
          ''
        ) from usage_multipliers) as usage_mults`;
    return [
      row?.sub_at,
      row?.sub_n,
      row?.sub_cancel_at,
      row?.sub_cancel_n,
      row?.periods,
      row?.price_at,
      row?.ovr_at,
      row?.ovr_n,
      row?.usage_mults,
    ]
      .map((v) => String(v ?? ""))
      .join("|");
  }

  /**
   * Full initialization / weight-refit pass. Reads `events` once without SQL
   * sorting (0 temp files), builds checkpoints for every account, and only
   * adopts new fitted weights when none are cached or drift exceeds 2%.
   */
  async syncFull(opts: { forceWeights?: boolean; exact?: boolean; nowMs?: number } = {}): Promise<RecomputeResult> {
    const nowMs = opts.nowMs ?? Date.now();
    const [stamp, subRows, sampleRows, rates, eventRows, persistedRaw, periods, usageMultipliers] = await Promise.all([
      this.fetchConfigStamp(),
      this.sql<Record<string, unknown>[]>`
        select provider, source, plan, monthly_cost_usd::float8 as monthly_cost_usd, billing_day, cancelled_at, note, updated_at
        from subscriptions`,
      this.sql<Record<string, unknown>[]>`
        select provider, source, ts, used_pct, reset_at, plan
        from quota_samples
        where window_id = ${SEVEN_DAY_WINDOW}
        order by provider, source, ts`,
      loadModelRates(this.sql),
      this.sql<Record<string, unknown>[]>`
        select event_id, provider, source, ts, model, speed,
               case when lower(provider) = 'codex' then codex_forwarded_speed(effective_service_tier, service_tier) end as forwarded_speed,
               input_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
               output_tokens, reasoning_tokens, unclassified_tokens, total_tokens::float8 as total_tokens,
               failed, quota_used_pct, quota_reset_at, quota_weeks, sub_cost_usd
        from events
        where source is not null`,
      !this.initialized && !opts.forceWeights
        ? getMeta<unknown>(this.sql, APPLIED_WEIGHTS_KEY).catch(() => null)
        : Promise.resolve(null),
      loadSubscriptionPeriods(this.sql),
      loadUsageMultipliers(this.sql),
    ]);

    // Until the transaction commits, none of the new cached inputs are
    // safe to combine with the previous checkpoints on a subsequent sync.
    const existingWeights = this.initialized ? this.weightsByGroup : deserializeWeightsMap(persistedRaw);
    this.initialized = false;
    this.configStamp = stamp;
    this.subs = parseSubscriptions(subRows);
    this.periods = periods;
    this.usageMultipliers = usageMultipliers;
    this.usageMultiplierFns = new Map();
    const parsedSamples = parseQuotaSamples(sampleRows);
    this.samplesByAccount = parsedSamples.samplesByAccount;
    this.planByAccount = parsedSamples.planByAccount;
    this.cleanSamplesByAccount = new Map();
    for (const [k, pts] of this.samplesByAccount) {
      this.cleanSamplesByAccount.set(k, filterGlitchSamples(pts));
    }
    this.rates = rates;

    const eventsByAccount = new Map<string, StoredEvent[]>();
    for (const r of eventRows) {
      const ev = parseStoredEvent(r, rates);
      const key = accountKey(ev.provider, ev.source);
      let list = eventsByAccount.get(key);
      if (!list) eventsByAccount.set(key, (list = []));
      list.push(ev);
    }
    for (const list of eventsByAccount.values()) sortStoredEvents(list);

    // Meter-only accounts also matter when all traffic bypassed CLIProxy.
    for (const key of this.cleanSamplesByAccount.keys()) {
      if (key.startsWith("codex\0") && !eventsByAccount.has(key)) eventsByAccount.set(key, []);
    }
    const accountKeys = [...eventsByAccount.keys()];
    const chunksByGroup = new Map<string, QuotaChunk[]>();
    for (const key of accountKeys) {
      const evs = eventsByAccount.get(key)!;
      if (!evs.length) continue;
      const provider = evs[0]!.provider;
      const sub = this.subs.get(key) ?? null;
      const samples = this.cleanSamplesByAccount.get(key) ?? [];
      collectAccountChunksByGroup(
        provider,
        sub,
        this.planByAccount.get(key) ?? null,
        evs,
        samples,
        chunksByGroup,
        this.usageMultiplierFn(provider),
      );
    }

    const candidateSchedules = new Map<string, GroupWeightSchedule>();
    const candidateWeights = new Map<string, ModelWeights>();
    for (const [group, chunks] of chunksByGroup) {
      const schedule = buildWeightSchedule(chunks);
      candidateSchedules.set(group, schedule);
      candidateWeights.set(group, schedule.current);
    }

    const keepExisting =
      !opts.forceWeights &&
      existingWeights !== null &&
      existingWeights.size > 0 &&
      weightsWithinTolerance(existingWeights, candidateWeights, WEIGHT_DRIFT_THRESHOLD);

    if (keepExisting) {
      this.weightsByGroup = existingWeights;
      const pinnedSchedules = new Map<string, GroupWeightSchedule>();
      for (const [group, schedule] of candidateSchedules) {
        const pinned = existingWeights.get(group) ?? schedule.current;
        const byEpoch = new Map(schedule.byEpoch);
        if (schedule.latestEpoch !== null) byEpoch.set(schedule.latestEpoch, pinned);
        pinnedSchedules.set(group, { current: pinned, byEpoch, latestEpoch: schedule.latestEpoch });
      }
      this.weightSchedulesByGroup = pinnedSchedules;
    } else {
      this.weightsByGroup = candidateWeights;
      this.weightSchedulesByGroup = candidateSchedules;
    }
    this.lastWeightFitAt = nowMs;

    const updateIds: string[] = [];
    const updateWeeks: (number | null)[] = [];
    const updateCosts: (number | null)[] = [];
    const nextAccounts = new Map<string, AccountCacheState>();
    const meter = new CodexMeter(true);

    for (const key of accountKeys) {
      const evs = eventsByAccount.get(key)!;
      const provider = evs[0]?.provider ?? "codex";
      const source = evs[0]?.source ?? key.slice(provider.length + 1);
      const rawProviders = new Set(evs.map((e) => e.rawProvider));
      rawProviders.add(provider);
      const sub = this.subs.get(key) ?? null;
      const cleanSamples = this.cleanSamplesByAccount.get(key) ?? [];
      const eventQuotaPoints = compactEventQuotaPoints(evs);
      const { cycles, costPerWeekAt, upgradeSig, segments } = buildAccountCostFn(
        provider,
        sub,
        cleanSamples,
        eventQuotaPoints,
        this.planByAccount.get(key) ?? null,
        this.periods.get(key),
      );

      const { weights, weightsAt } = buildAccountWeightsAt(
        provider,
        sub,
        this.planByAccount.get(key) ?? null,
        segments,
        this.weightSchedulesByGroup,
      );
      const { results, trailingIds, checkpoint } = attributeAccountEventsWithState(evs, cleanSamples, {
        weights,
        weightsAt,
        usageMultiplierAt: this.usageMultiplierFn(provider),
        costPerWeekAt,
        codex:
          provider === "codex"
            ? meter.account(
                source,
                effectiveAccountPlan(provider, sub, this.planByAccount.get(key) ?? null, segments),
                segments,
                null,
              )
            : undefined,
        samplesAlreadyCleaned: true,
        nowMs,
      });

      nextAccounts.set(key, {
        provider,
        rawProviders,
        source,
        checkpoint,
        cycleRates: cycleRatesOf(cycles),
        upgradeSig,
        eventQuotaPoints,
        lastEventQuotaTsMs: evs.at(-1)?.tsMs ?? -Infinity,
      });

      for (const ev of evs) {
        const res = results.get(ev.eventId) ?? { quotaWeeks: null, subCostUsd: null };
        if (shouldUpdateEvent(ev, res, !opts.exact && trailingIds.has(ev.eventId))) {
          updateIds.push(ev.eventId);
          updateWeeks.push(res.quotaWeeks);
          updateCosts.push(res.subCostUsd);
        }
      }
    }

    await applyEventCostUpdates(this.sql, updateIds, updateWeeks, updateCosts, meter);
    if (!opts.exact && !keepExisting && candidateWeights.size > 0) {
      await setMeta(this.sql, APPLIED_WEIGHTS_KEY, serializeWeightsMap(candidateWeights)).catch(() => {});
    }
    this.accounts = nextAccounts;
    this.initialized = true;
    return { accounts: accountKeys.length, eventsChecked: eventRows.length, eventsUpdated: updateIds.length };
  }

  /** Refreshes cached `quota_samples` for just the given accounts via indexed PK lookup. */
  async refreshAccountSamples(touched: readonly { provider: string; source: string }[]): Promise<void> {
    if (!this.initialized || touched.length === 0) return;
    await Promise.all(
      touched.map(async ({ provider, source }) => {
        const p = provider.toLowerCase();
        const key = accountKey(p, source);
        const rows = await this.sql<Record<string, unknown>[]>`
          select provider, source, ts, used_pct, reset_at, plan
          from quota_samples
          where provider = ${p} and source = ${source} and window_id = ${SEVEN_DAY_WINDOW}
          order by ts`;
        const parsed = parseQuotaSamples(rows);
        const pts = parsed.samplesByAccount.get(key) ?? [];
        this.samplesByAccount.set(key, pts);
        const cleaned = filterGlitchSamples(pts);
        const state = this.accounts.get(key);
        if (p === "codex" && state?.checkpoint) {
          const boundary = state.checkpoint.boundaryTsMs;
          const previous = this.cleanSamplesByAccount.get(key) ?? [];
          // A backfilled or corrected poll can change previously settled gaps.
          const changed = (a: QuotaPoint[], b: QuotaPoint[]) =>
            a.some(
              (v, i) =>
                v.tsMs <= boundary &&
                (v.tsMs !== b[i]?.tsMs ||
                  v.usedPct !== b[i]?.usedPct ||
                  v.resetAtMs !== b[i]?.resetAtMs ||
                  v.plan !== b[i]?.plan),
            );
          if (changed(cleaned, previous) || changed(previous, cleaned)) state.checkpoint = null;
        }
        this.cleanSamplesByAccount.set(key, cleaned);
        const discovered = parsed.planByAccount.get(key);
        if (discovered) this.planByAccount.set(key, discovered);
      }),
    );
  }

  /**
   * Lightweight drift check that reads only the recent 21-day window (`events_ts_idx`)
   * to test whether any active `(provider, plan)` group's rolling 14-day weights
   * drifted beyond `WEIGHT_DRIFT_THRESHOLD`. Avoids full-table scans when weights
   * are stable.
   */
  private async hasRecentWeightDrift(nowMs: number): Promise<boolean> {
    const fetchSinceMs = nowMs - WEIGHT_LOOKBACK_FETCH_MS;
    const rows = await this.sql<Record<string, unknown>[]>`
      select event_id, provider, source, ts, model, speed,
             input_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
             output_tokens, reasoning_tokens, unclassified_tokens, total_tokens::float8 as total_tokens,
             failed, quota_used_pct, quota_reset_at, quota_weeks, sub_cost_usd
      from events
      where source is not null
        and ts >= ${new Date(fetchSinceMs).toISOString()}`;

    const eventsByAccount = new Map<string, StoredEvent[]>();
    for (const r of rows) {
      const ev = parseStoredEvent(r, this.rates);
      const key = accountKey(ev.provider, ev.source);
      let list = eventsByAccount.get(key);
      if (!list) eventsByAccount.set(key, (list = []));
      list.push(ev);
    }
    for (const list of eventsByAccount.values()) sortStoredEvents(list);

    const chunksByGroup = new Map<string, QuotaChunk[]>();
    for (const [key, evs] of eventsByAccount) {
      const provider = evs[0]!.provider;
      const sub = this.subs.get(key) ?? null;
      const allCleanSamples = this.cleanSamplesByAccount.get(key) ?? [];
      const samples = allCleanSamples.filter((s) => s.tsMs >= fetchSinceMs);
      const fullSegments = extractTierSegments(allCleanSamples, provider, { samplesAlreadyCleaned: true });
      collectAccountChunksByGroup(
        provider,
        sub,
        this.planByAccount.get(key) ?? null,
        evs,
        samples,
        chunksByGroup,
        this.usageMultiplierFn(provider),
        fullSegments,
      );
    }

    // Require the group's latest chunk to be recent enough that its full 14-day window
    // (+1 day anchor margin) sits strictly inside `fetchSinceMs`.
    const minLatestChunkTs = fetchSinceMs + WEIGHT_WINDOW_MS + DAY_MS;
    for (const [group, chunks] of chunksByGroup) {
      let latestTs = -Infinity;
      for (const ch of chunks) {
        if (ch.tsMs !== undefined && ch.tsMs > latestTs) latestTs = ch.tsMs;
      }
      if (latestTs < minLatestChunkTs) continue;
      const recentCount = chunks.filter((ch) => ch.tsMs !== undefined && ch.tsMs > latestTs - WEIGHT_WINDOW_MS).length;
      const applied = this.weightsByGroup.get(group);
      if (!applied) {
        if (recentCount > 0) return true;
        continue;
      }
      if (recentCount < WEIGHT_MIN_CHUNKS) continue;
      const candidate = buildWeightSchedule(chunks).current;
      if (!weightsWithinTolerance(new Map([[group, applied]]), new Map([[group, candidate]]), WEIGHT_DRIFT_THRESHOLD)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Incremental tail-only sync for a set of dirty accounts. Only reads events
   * since each account's last closed-tick checkpoint using
   * `events_provider_source_ts_idx`, and automatically falls back to a full
   * sync if `subscriptions` / `model_prices` / `model_price_overrides` changed.
   */
  async syncDirtyAccounts(
    dirty: readonly DirtyAccount[],
    opts: { checkWeightRefit?: boolean; nowMs?: number } = {},
  ): Promise<RecomputeResult> {
    const nowMs = opts.nowMs ?? Date.now();
    if (!this.initialized) {
      return await this.syncFull({ nowMs });
    }

    const stamp = await this.fetchConfigStamp();
    if (stamp !== this.configStamp) {
      // Explicit subscription or price change (e.g. CLI command or daily price refresh).
      return await this.syncFull({ forceWeights: true, nowMs });
    }

    if (opts.checkWeightRefit && nowMs - this.lastWeightFitAt >= WEIGHT_REFIT_INTERVAL_MS) {
      if (await this.hasRecentWeightDrift(nowMs)) {
        return await this.syncFull({ forceWeights: true, nowMs });
      }
      this.lastWeightFitAt = nowMs;
    }

    if (dirty.length === 0) {
      return { accounts: 0, eventsChecked: 0, eventsUpdated: 0 };
    }

    // Deduplicate dirty targets by canonical account key.
    const targets = new Map<string, DirtyAccount & { rawProvider: string }>();
    for (const d of dirty) {
      if (!d.source) continue;
      const p = d.provider.toLowerCase();
      const k = accountKey(p, d.source);
      const earlier = targets.get(k);
      if (!earlier || (d.earliestMs ?? Infinity) < (earlier.earliestMs ?? Infinity)) {
        targets.set(k, { ...d, provider: p, rawProvider: d.provider });
      }
    }
    if (targets.size === 0) {
      return { accounts: 0, eventsChecked: 0, eventsUpdated: 0 };
    }

    const updateIds: string[] = [];
    const updateWeeks: (number | null)[] = [];
    const updateCosts: (number | null)[] = [];
    let eventsChecked = 0;
    const meter = new CodexMeter(false);
    // Any failure while advancing cached timelines requires a full replay
    // on the next run. The database keeps the last committed costs and meter.
    this.initialized = false;

    for (const [key, target] of targets) {
      let state = this.accounts.get(key);
      if (!state) {
        state = {
          provider: target.provider,
          rawProviders: new Set([target.rawProvider]),
          source: target.source,
          checkpoint: null,
          cycleRates: new Map(),
          upgradeSig: "",
          eventQuotaPoints: [],
          lastEventQuotaTsMs: -Infinity,
        };
        this.accounts.set(key, state);
      } else {
        state.rawProviders.add(target.rawProvider);
      }

      const fetchEventsFrom = async (fromMs: number | null): Promise<StoredEvent[]> => {
        const providerList = [...state!.rawProviders];
        const rows = await this.sql<Record<string, unknown>[]>`
          select event_id, provider, source, ts, model, speed,
                 case when lower(provider) = 'codex' then codex_forwarded_speed(effective_service_tier, service_tier) end as forwarded_speed,
                 input_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
                 output_tokens, reasoning_tokens, unclassified_tokens, total_tokens::float8 as total_tokens,
                 failed, quota_used_pct, quota_reset_at, quota_weeks, sub_cost_usd
          from events
          where provider = any(${providerList}::text[])
            and source = ${state!.source}
            and source is not null
            and ts >= ${fromMs === null ? "-infinity" : new Date(fromMs).toISOString()}`;
        const parsed = rows.map((r) => parseStoredEvent(r, this.rates));
        sortStoredEvents(parsed);
        return parsed;
      };

      if (
        state.provider === "codex" &&
        state.checkpoint &&
        (target.earliestMs ?? Infinity) <= state.checkpoint.boundaryTsMs
      ) {
        state.checkpoint = null;
      }
      if (!state.checkpoint) {
        state.eventQuotaPoints = [];
        state.lastEventQuotaTsMs = -Infinity;
      } else if (state.provider === "codex" && (target.earliestMs ?? Infinity) <= state.lastEventQuotaTsMs) {
        // A turn completed out of order inside the open tail. Rebuild the
        // same suffix of the billing timeline as the attribution stream.
        const boundary = state.checkpoint.boundaryTsMs;
        state.eventQuotaPoints = state.eventQuotaPoints.filter((pt) => pt.tsMs < boundary);
        state.lastEventQuotaTsMs = boundary - 1;
      }
      let tailEvents = await fetchEventsFrom(state.checkpoint?.boundaryTsMs ?? null);
      eventsChecked += tailEvents.length;
      if (tailEvents.length === 0 && state.provider !== "codex") continue;

      // Append any newly arrived quota-header change points to the account's compacted timeline.
      const newerEvents = tailEvents.filter((e) => e.tsMs > state.lastEventQuotaTsMs);
      if (newerEvents.length > 0) {
        const prevLast = state.eventQuotaPoints[state.eventQuotaPoints.length - 1] ?? null;
        const addedPoints = compactEventQuotaPoints(newerEvents, prevLast);
        if (addedPoints.length > 0) state.eventQuotaPoints.push(...addedPoints);
        state.lastEventQuotaTsMs = newerEvents[newerEvents.length - 1]!.tsMs;
      }

      const sub = this.subs.get(key) ?? null;
      const cleanSamples = this.cleanSamplesByAccount.get(key) ?? [];
      let costFn = buildAccountCostFn(
        state.provider,
        sub,
        cleanSamples,
        state.eventQuotaPoints,
        this.planByAccount.get(key) ?? null,
        this.periods.get(key),
      );

      let newCycleRates = cycleRatesOf(costFn.cycles);
      let initialCheckpoint = state.checkpoint;
      if (
        initialCheckpoint !== null &&
        (cycleRatesChanged(state.cycleRates, newCycleRates) || state.upgradeSig !== costFn.upgradeSig)
      ) {
        // A mid-window reset, early reset, or tier upgrade changed cycle rates or billing anchor:
        // reload this account's full stream so earlier events reprice cleanly.
        initialCheckpoint = null;
        tailEvents = await fetchEventsFrom(null);
        eventsChecked += tailEvents.length;
        state.eventQuotaPoints = compactEventQuotaPoints(tailEvents);
        state.lastEventQuotaTsMs = tailEvents.at(-1)?.tsMs ?? -Infinity;
        costFn = buildAccountCostFn(
          state.provider,
          sub,
          cleanSamples,
          state.eventQuotaPoints,
          this.planByAccount.get(key) ?? null,
          this.periods.get(key),
        );
        newCycleRates = cycleRatesOf(costFn.cycles);
      }
      state.cycleRates = newCycleRates;
      state.upgradeSig = costFn.upgradeSig;

      const { weights, weightsAt } = buildAccountWeightsAt(
        state.provider,
        sub,
        this.planByAccount.get(key) ?? null,
        costFn.segments,
        this.weightSchedulesByGroup,
      );
      const { results, trailingIds, checkpoint } = attributeAccountEventsWithState(tailEvents, cleanSamples, {
        weights,
        weightsAt,
        usageMultiplierAt: this.usageMultiplierFn(state.provider),
        costPerWeekAt: costFn.costPerWeekAt,
        initial: initialCheckpoint,
        codex:
          state.provider === "codex"
            ? meter.account(
                state.source,
                effectiveAccountPlan(state.provider, sub, this.planByAccount.get(key) ?? null, costFn.segments),
                costFn.segments,
                initialCheckpoint?.boundaryTsMs ?? null,
              )
            : undefined,
        samplesAlreadyCleaned: true,
        nowMs,
      });

      state.checkpoint = checkpoint;

      for (const ev of tailEvents) {
        const res = results.get(ev.eventId);
        if (!res) continue;
        if (shouldUpdateEvent(ev, res, trailingIds.has(ev.eventId))) {
          updateIds.push(ev.eventId);
          updateWeeks.push(res.quotaWeeks);
          updateCosts.push(res.subCostUsd);
        }
      }
    }

    await applyEventCostUpdates(this.sql, updateIds, updateWeeks, updateCosts, meter);
    this.initialized = true;
    return { accounts: targets.size, eventsChecked, eventsUpdated: updateIds.length };
  }
}

export interface SubscriptionSyncHandle {
  /** Trigger an incremental recomputation soon (debounced) for the given accounts. */
  nudge: (accounts?: readonly DirtyAccount[]) => void;
  stop: () => void;
}

/**
 * Periodically pulls quota history from the proxy (when available) and
 * incrementally updates per-event subscription costs. Also supports debounced
 * nudges whenever the collector stores new events.
 */
export function scheduleSubscriptionSync(
  sql: Db,
  proxy: ProxyClient | null,
  everySeconds: number,
  log: (message: string) => void = (m) => console.log(`[subscriptions] ${m}`),
): SubscriptionSyncHandle {
  const engine = new SubscriptionSyncEngine(sql);
  let busy = false;
  let pendingNudge = false;
  let stopped = false;
  let nudgeTimer: ReturnType<typeof setTimeout> | null = null;
  const dirtyAccounts = new Map<string, DirtyAccount>();
  const knownPushedEndsAt = new Map<string, number | null>();

  const queueAccounts = (accounts?: readonly DirtyAccount[]) => {
    if (!accounts) return;
    for (const acc of accounts) {
      if (!acc.source) continue;
      const k = accountKey(acc.provider, acc.source);
      const previous = dirtyAccounts.get(k);
      if (!previous || (acc.earliestMs ?? Infinity) < (previous.earliestMs ?? Infinity)) dirtyAccounts.set(k, acc);
    }
  };

  const run = async (withProxySync: boolean) => {
    if (stopped) return;
    if (busy) {
      if (!withProxySync) pendingNudge = true;
      return;
    }
    busy = true;
    try {
      let touchedByProxy: { provider: string; source: string }[] = [];
      if (withProxySync && proxy) {
        const synced = await syncQuotaHistory(sql, proxy);
        if (synced.enabled && synced.samplesStored > 0) {
          log(`synced ${synced.samplesStored} quota samples across ${synced.accounts} accounts`);
          touchedByProxy = synced.touchedAccounts ?? [];
          await engine.refreshAccountSamples(touchedByProxy);
          queueAccounts(touchedByProxy);
        }
        try {
          const endSync = await syncSubscriptionEndDatesToProxy(sql, proxy, {
            historyAccounts: synced.historyAccounts,
            knownPushed: knownPushedEndsAt,
          });
          if (endSync.updated > 0) {
            log(`synced subscription_ends_at to proxy for ${endSync.updated} credential(s)`);
          }
          for (const msg of endSync.errors) {
            log(`subscription_ends_at sync error: ${msg}`);
          }
        } catch (error) {
          log(`subscription_ends_at sync failed: ${(error as Error).message}`);
        }
      }
      const batch = [...dirtyAccounts.values()];
      dirtyAccounts.clear();
      const res = await engine.syncDirtyAccounts(batch, { checkWeightRefit: withProxySync });
      if (res.eventsUpdated > 0) {
        log(
          `updated subscription costs for ${res.eventsUpdated} / ${res.eventsChecked} events (${res.accounts} accounts)`,
        );
      }
    } catch (error) {
      log(`sync failed: ${(error as Error).message}`);
    } finally {
      busy = false;
      if (pendingNudge && !stopped) {
        pendingNudge = false;
        void run(false);
      }
    }
  };

  void run(true);
  const timer = setInterval(() => void run(true), Math.max(10, everySeconds) * 1000);

  return {
    nudge: (accounts) => {
      if (stopped) return;
      queueAccounts(accounts);
      if (nudgeTimer) return;
      nudgeTimer = setTimeout(() => {
        nudgeTimer = null;
        void run(false);
      }, NUDGE_DEBOUNCE_MS);
    },
    stop: () => {
      stopped = true;
      clearInterval(timer);
      if (nudgeTimer) {
        clearTimeout(nudgeTimer);
        nudgeTimer = null;
      }
    },
  };
}
