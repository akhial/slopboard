import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import type { Board } from "../../shared/api.ts";
import { buildBoard, resetBoardCaches } from "../board.ts";
import {
  addHolder,
  buildHolderMonthReport,
  buildHolderOverview,
  buildHolderMonthlyBilling,
  setHolderAllocation,
} from "../holders.ts";
import { extractQuotaHeader, hashApiKey, insertEvents, normalizeRecord } from "../ingest.ts";
import { refreshPrices } from "../prices.ts";
import { ProxyClient } from "../proxy.ts";
import {
  analyzeBillingCycles,
  attributeAccountEvents,
  attributeAccountEventsWithState,
  billingCycleFor,
  buildWeightSchedule,
  canonicalPlan,
  defaultPlanMonthlyCost,
  deleteSubscription,
  extractTierSegments,
  fitModelWeights,
  isPlanTierChange,
  listSubscriptions,
  recomputeSubscriptionCosts,
  resolveEffectiveBillingDay,
  resolveEffectivePlanOverride,
  resolveWeightsAt,
  setSubscriptionCancelled,
  subscriptionEndsAtMs,
  SubscriptionSyncEngine,
  syncQuotaHistory,
  syncSubscriptionEndDatesToProxy,
  upsertSubscription,
  weightsWithinTolerance,
  type AttrEvent,
  type ModelWeights,
  type QuotaChunk,
  type QuotaPoint,
} from "../subscriptions.ts";
import { usageRecord } from "../synthetic.ts";
import { assertBoard } from "./contract.ts";
import { FakeProxy } from "./fake-proxy.ts";
import { createTestDb, SETUP_TIMEOUT, type TestDb } from "./pg.ts";

setDefaultTimeout(30_000);

const DAY = 86_400_000;
const HOUR = 3_600_000;
const CLI = join(import.meta.dir, "..", "cli.ts");

describe("billing cycles and reset detection", () => {
  test("computes exact UTC billing cycle lengths across 28, 29, 30 and 31 day months", () => {
    // 26th of month: Oct 26 -> Nov 26 is 31 days; Nov 26 -> Dec 26 is 30 days.
    const oct26 = billingCycleFor(Date.UTC(2026, 10, 23, 12, 0), 26);
    expect(oct26.key).toBe("2026-10-26");
    expect(oct26.days).toBe(31);
    expect(oct26.scheduledWeeks).toBeCloseTo(31 / 7, 10);

    const nov26 = billingCycleFor(Date.UTC(2026, 10, 26, 0, 0), 26);
    expect(nov26.key).toBe("2026-11-26");
    expect(nov26.days).toBe(30);
    expect(nov26.scheduledWeeks).toBeCloseTo(30 / 7, 10);

    // Day 31 clamps cleanly in short months (Feb non-leap vs leap).
    const feb2026 = billingCycleFor(Date.UTC(2026, 1, 15), 31);
    expect(feb2026.key).toBe("2026-01-31");
    expect(feb2026.days).toBe(28);
    expect(feb2026.scheduledWeeks).toBe(4);

    const feb2028 = billingCycleFor(Date.UTC(2028, 1, 15), 31);
    expect(feb2028.key).toBe("2028-01-31");
    expect(feb2028.days).toBe(29);
  });

  test("counts Claude mid-window full resets and Fable givebacks, while ignoring noise and tier upgrades", () => {
    const reset1 = Date.UTC(2026, 10, 26, 12, 0);
    const reset2 = Date.UTC(2026, 11, 3, 12, 0);
    const points: QuotaPoint[] = [
      // Normal burn + 1% source noise (48 -> 47 must not count as a reset)
      { tsMs: Date.UTC(2026, 10, 20, 0, 0), usedPct: 0, resetAtMs: reset1, plan: "max20" },
      { tsMs: Date.UTC(2026, 10, 20, 12, 0), usedPct: 48, resetAtMs: reset1, plan: "max20" },
      { tsMs: Date.UTC(2026, 10, 20, 12, 5), usedPct: 47, resetAtMs: reset1, plan: "max20" },
      { tsMs: Date.UTC(2026, 10, 21, 0, 0), usedPct: 100, resetAtMs: reset1, plan: "max20" },
      // Mid-window Fable giveback: 100% -> 51% (+0.49 wk)
      { tsMs: Date.UTC(2026, 10, 21, 1, 0), usedPct: 51, resetAtMs: reset1, plan: "max20" },
      { tsMs: Date.UTC(2026, 10, 22, 0, 0), usedPct: 100, resetAtMs: reset1, plan: "max20" },
      // Mid-window full reset: 100% -> 0% (+1.00 wk)
      { tsMs: Date.UTC(2026, 10, 22, 6, 0), usedPct: 0, resetAtMs: reset1, plan: "max20" },
      { tsMs: Date.UTC(2026, 10, 24, 12, 0), usedPct: 100, resetAtMs: reset1, plan: "max20" },
      // Normal scheduled reset (reset_at advances +7d -> 0 bonus)
      { tsMs: Date.UTC(2026, 10, 26, 12, 5), usedPct: 0, resetAtMs: reset2, plan: "max20" },
    ];

    const cycles = analyzeBillingCycles(points, {
      provider: "claude",
      billingDay: 18,
      explicitMonthlyCost: 200,
      explicitPlan: "max20",
    });
    const c = cycles.get("2026-11-18")!;
    expect(c.cycle.days).toBe(30);
    expect(c.resets).toHaveLength(2);
    expect(c.bonusWeeks).toBeCloseTo(1.49, 6);
    expect(c.effectiveWeeks).toBeCloseTo(30 / 7 + 1.49, 6);
    expect(c.costPerWeek).toBeCloseTo(200 / (30 / 7 + 1.49), 6);

    // Tier upgrade (pro -> max5 -> max20) must not count utilization drops as free bonus resets.
    expect(isPlanTierChange("pro", "max5")).toBe(true);
    expect(isPlanTierChange("max", "max20")).toBe(false);
    const upgraded = analyzeBillingCycles(
      [
        { tsMs: Date.UTC(2026, 10, 12, 0, 0), usedPct: 54, resetAtMs: reset1, plan: "pro" },
        { tsMs: Date.UTC(2026, 10, 13, 0, 0), usedPct: 0, resetAtMs: reset1, plan: "max5" },
        { tsMs: Date.UTC(2026, 10, 14, 0, 0), usedPct: 99, resetAtMs: reset1, plan: "max5" },
        { tsMs: Date.UTC(2026, 10, 14, 23, 0), usedPct: 0, resetAtMs: reset1, plan: "max20" },
      ],
      { provider: "claude", billingDay: 15, explicitMonthlyCost: 200, explicitPlan: null },
    );
    expect(upgraded.get("2026-10-15")!.bonusWeeks).toBe(0);

    // Plan-less event header arriving just before the quota poll after a tier upgrade (max5 -> max20)
    // must still be recognized as a tier upgrade (no fake mid-window reset), while crediting the
    // short first-week upgrade bonus (1 - remaining/7d) and counting real same-tier resets.
    const upgradeTs = Date.UTC(2026, 10, 30, 23, 31, 57);
    const upgradeBeforePoll = analyzeBillingCycles(
      [
        { tsMs: Date.UTC(2026, 10, 30, 23, 28, 51), usedPct: 99, resetAtMs: reset2, plan: "max5" },
        { tsMs: upgradeTs, usedPct: 0, resetAtMs: reset2, plan: null },
        { tsMs: Date.UTC(2026, 10, 30, 23, 32, 12), usedPct: 0, resetAtMs: reset2, plan: null },
        { tsMs: Date.UTC(2026, 10, 30, 23, 33, 2), usedPct: 0, resetAtMs: reset2, plan: "max20" },
        { tsMs: Date.UTC(2026, 11, 2, 10, 0, 0), usedPct: 100, resetAtMs: reset2, plan: "max20" },
        // Real mid-window reset observed first via plan-less event header, confirmed same-tier by poll.
        { tsMs: Date.UTC(2026, 11, 2, 10, 2, 0), usedPct: 0, resetAtMs: reset2, plan: null },
        { tsMs: Date.UTC(2026, 11, 2, 10, 5, 0), usedPct: 0, resetAtMs: reset2, plan: "max20" },
      ],
      { provider: "claude", billingDay: 30, explicitMonthlyCost: null, explicitPlan: null },
    );
    const upCycle = upgradeBeforePoll.get("2026-11-30")!;
    const expectedUpgradeBonus = 1 - (reset2 - upgradeTs) / (7 * DAY);
    expect(upCycle.resets.filter((r) => r.kind === "mid-window")).toHaveLength(1);
    expect(upCycle.resets.filter((r) => r.kind === "upgrade")).toHaveLength(1);
    expect(upCycle.bonusWeeks).toBeCloseTo(1.0 + expectedUpgradeBonus, 6);
    expect(upCycle.costPerWeek).toBeCloseTo(200 / (30 / 7 + 1.0 + expectedUpgradeBonus), 6);
  });

  test("Codex keeps early reset bonuses on the tier that earned them", () => {
    const day = (d: number) => Date.UTC(2026, 11, d);
    const points: QuotaPoint[] = [
      { tsMs: day(9), usedPct: 100, resetAtMs: day(12), plan: "pro" },
      { tsMs: day(10), usedPct: 0, resetAtMs: day(17), plan: "pro" },
      { tsMs: day(18), usedPct: 100, resetAtMs: day(24), plan: "pro" },
      { tsMs: day(19), usedPct: 0, resetAtMs: day(26), plan: "promax" },
      { tsMs: day(23), usedPct: 100, resetAtMs: day(26), plan: "promax" },
      { tsMs: day(25), usedPct: 0, resetAtMs: day(32), plan: "promax" },
    ];
    const cycle = (count: number) =>
      analyzeBillingCycles(points.slice(0, count), {
        provider: "codex",
        billingDay: 4,
        explicitMonthlyCost: null,
        explicitPlan: null,
      }).get("2026-12-04")!;
    expect(cycle(3).bonusWeeks).toBeCloseTo(2 / 7, 6);
    expect(cycle(4).costPerWeek).toBeCloseTo(500 / (31 / 7), 6);
    expect(cycle(6).bonusWeeks).toBeCloseTo(1 / 7, 6);
  });

  test("infers post-upgrade billing day automatically and credits short first-week bonus across midnight boundary", () => {
    const proStart = Date.UTC(2026, 11, 3, 7, 6);
    const max5Start = Date.UTC(2026, 11, 5, 11, 16);
    const max20Start = Date.UTC(2026, 11, 7, 10, 37);
    const resetAt = Date.UTC(2026, 11, 7, 21, 0); // 10.38h after max20 upgrade

    const pts: QuotaPoint[] = [
      { tsMs: proStart, usedPct: 0, resetAtMs: resetAt, plan: "pro" },
      { tsMs: max5Start - 60_000, usedPct: 91, resetAtMs: resetAt, plan: "pro" },
      { tsMs: max5Start, usedPct: 0, resetAtMs: resetAt, plan: "max5" },
      { tsMs: max20Start - 60_000, usedPct: 100, resetAtMs: resetAt, plan: "max5" },
      { tsMs: max20Start, usedPct: 0, resetAtMs: resetAt, plan: "max20" },
      { tsMs: resetAt - 30 * 60_000, usedPct: 100, resetAtMs: resetAt, plan: "max20" },
    ];
    const segs = extractTierSegments(pts, "claude");
    expect(segs).toHaveLength(3);
    expect(segs.map((s) => [s.plan, s.isUpgrade])).toEqual([
      ["pro", false],
      ["max5", true],
      ["max20", true],
    ]);

    // Billing day set BEFORE the upgrade is automatically replaced by the upgrade date (7th).
    const beforeOverride = resolveEffectiveBillingDay("claude", 3, Date.UTC(2026, 11, 4, 0, 0), segs);
    expect(beforeOverride).toEqual({ billingDay: 7, inferredFromUpgrade: true });

    // Billing day explicitly set AFTER the upgrade wins (e.g. UTC vs local midnight adjustment).
    const afterOverride = resolveEffectiveBillingDay("claude", 8, Date.UTC(2026, 11, 8, 12, 0), segs);
    expect(afterOverride).toEqual({ billingDay: 8, inferredFromUpgrade: false });

    // Superseded Max5 segment must NOT add its upgrade bonus to Max20's Dec 7 cycle;
    // only Max20's own short first week (+0.938 wk) is credited.
    const cycles = analyzeBillingCycles(pts, {
      provider: "claude",
      billingDay: 7,
      explicitMonthlyCost: null,
      explicitPlan: null,
    });
    const dec7 = cycles.get("2026-12-07")!;
    const expectedBonus = 1 - (resetAt - max20Start) / (7 * DAY);
    expect(dec7.resets).toHaveLength(1);
    expect(dec7.resets[0]!.kind).toBe("upgrade");
    expect(dec7.bonusWeeks).toBeCloseTo(expectedBonus, 6);
    expect(dec7.costPerWeek).toBeCloseTo(200 / (31 / 7 + expectedBonus), 4);

    // Upgrade just before midnight UTC (Nov 14 23:56Z) with local-time billing_day=15
    // attaches its short-week bonus to the Nov 15 cycle, not the ending Oct 15 cycle.
    const lateUpgrade = Date.UTC(2026, 10, 14, 23, 56);
    const nov18Reset = Date.UTC(2026, 10, 18, 7, 0);
    const midnightCycles = analyzeBillingCycles(
      [
        { tsMs: Date.UTC(2026, 10, 13, 12, 0), usedPct: 95, resetAtMs: nov18Reset, plan: "max5" },
        { tsMs: lateUpgrade, usedPct: 0, resetAtMs: nov18Reset, plan: "max20" },
        { tsMs: Date.UTC(2026, 10, 15, 12, 0), usedPct: 50, resetAtMs: nov18Reset, plan: "max20" },
      ],
      { provider: "claude", billingDay: 15, explicitMonthlyCost: 200, explicitPlan: "max20" },
    );
    expect(midnightCycles.get("2026-10-15")?.bonusWeeks ?? 0).toBe(0);
    expect(midnightCycles.get("2026-11-15")!.bonusWeeks).toBeCloseTo(1 - (nov18Reset - lateUpgrade) / (7 * DAY), 6);
  });

  test("counts Codex early resets before the 7-day deadline while ignoring idle reset_at drifts", () => {
    const t0 = Date.UTC(2026, 10, 11, 8, 44);
    const scheduledReset = t0 + 7 * DAY;
    // Reset happens 4.55 days early after reaching 100%
    const earlyAt = scheduledReset - 4.55 * DAY;
    const points: QuotaPoint[] = [
      // Idle drift at 0% (must give 0 bonus)
      { tsMs: t0 - 20 * 60_000, usedPct: 0, resetAtMs: scheduledReset - 20 * 60_000, plan: "pro" },
      { tsMs: t0, usedPct: 0, resetAtMs: scheduledReset, plan: "pro" },
      { tsMs: earlyAt - 60_000, usedPct: 100, resetAtMs: scheduledReset, plan: "pro" },
      { tsMs: earlyAt, usedPct: 0, resetAtMs: earlyAt + 7 * DAY, plan: "pro" },
    ];

    const cycles = analyzeBillingCycles(points, {
      provider: "codex",
      billingDay: 1,
      explicitMonthlyCost: 200,
      explicitPlan: "pro",
    });
    const c = cycles.get("2026-11-01")!;
    expect(c.resets).toHaveLength(1);
    expect(c.resets[0]!.kind).toBe("early");
    expect(c.bonusWeeks).toBeCloseTo(4.55 / 7, 3);
    expect(c.costPerWeek).toBeCloseTo(200 / (30 / 7 + 4.55 / 7), 4);
  });
});

describe("empirical model weighting and tick attribution", () => {
  test("learns Fable vs Opus quota burn ratio automatically from 5% chunks", () => {
    // Ground truth: Opus = 1/3000 wk/$, Fable = 2.5/3000 wk/$ (2.5x heavier per API dollar).
    const chunks: QuotaChunk[] = [];
    for (let i = 0; i < 20; i++) {
      const opusUsd = 20 + (i % 5) * 25;
      const fableUsd = Math.max(0, (0.05 - opusUsd / 3000) * (3000 / 2.5));
      chunks.push({
        dqWeeks: 0.05,
        byModelApiUsd: new Map([
          ["claude-opus-5-5", opusUsd],
          ["claude-fable-5-2", fableUsd],
          ["claude-haiku-5-5", 0.05], // rare model (< 5%): stays at 1.0
        ]),
      });
    }
    const weights = fitModelWeights(chunks);
    const opusM = weights.multipliers.get("claude-opus-5-5")!;
    const fableM = weights.multipliers.get("claude-fable-5-2")!;
    expect(fableM / opusM).toBeGreaterThan(2.2);
    expect(fableM / opusM).toBeLessThan(2.7);
    expect(weights.multipliers.has("claude-haiku-5-5")).toBe(false);
  });

  test("learns per-model effective-token multipliers for unpriced providers like Antigravity", () => {
    // Ground truth: flash = 1e-9 wk/tok, neon = 3e-9 wk/tok (3x heavier per effective token).
    const chunks: QuotaChunk[] = [];
    for (let i = 0; i < 20; i++) {
      const flashTok = (10 + (i % 5) * 8) * 1e6;
      const neonTok = Math.max(0, (0.05 - flashTok * 1e-9) / 3e-9);
      chunks.push({
        dqWeeks: 0.05,
        byModelApiUsd: new Map(),
        byModelEffTokens: new Map([
          ["gemini-3.8-flash-low", flashTok],
          ["gemini-4-neon-high", neonTok],
        ]),
      });
    }
    const weights = fitModelWeights(chunks);
    expect(weights.tokenBaselineRate).toBeGreaterThan(0);
    const flashM = weights.tokenMultipliers!.get("gemini-3.8-flash-low")!;
    const neonM = weights.tokenMultipliers!.get("gemini-4-neon-high")!;
    expect(neonM / flashM).toBeGreaterThan(2.6);
    expect(neonM / flashM).toBeLessThan(3.3);
  });

  test("rolling per-epoch weight schedule learns a newly launched 3x-cheaper model quickly without rewriting closed epochs", () => {
    // 6 weeks of deep historical Codex Pro traffic:
    //   gpt-6.2-sol = 1/1000 wk/$, gpt-6.2-astra = 1/1000 wk/$ (1:1).
    // Then today (day 42), gpt-6.3-astra launches at 1/3000 wk/$ (3x more usage per quota).
    // Across all time, gpt-6.3-astra is < 4% of volume (would be ignored by an all-time fitter!),
    // but in the 14-day rolling recency-weighted window it is well above 5%.
    const baseEpochStart = Math.floor(Date.UTC(2026, 9, 1, 0, 0) / (7 * DAY)) * (7 * DAY);
    const oldChunks: QuotaChunk[] = [];
    for (let day = 0; day < 42; day++) {
      for (let k = 0; k < 2; k++) {
        const tsMs = baseEpochStart + day * DAY + (k + 1) * 6 * HOUR;
        const solUsd = 35 + ((day + k) % 3) * 5;
        const astra62Usd = 50 - solUsd; // total $50 -> 0.05 wk at 1/1000 wk/$
        oldChunks.push({
          tsMs,
          dqWeeks: 0.05,
          byModelApiUsd: new Map([
            ["gpt-6.2-sol", solUsd],
            ["gpt-6.2-astra", astra62Usd],
          ]),
        });
      }
    }

    const beforeLaunch = buildWeightSchedule(oldChunks);
    const oldEpochTs = baseEpochStart + 10 * DAY;
    const oldEpochWeightsBefore = resolveWeightsAt(beforeLaunch, oldEpochTs);

    // Day 42 (new weekly epoch): add 2 chunks containing gpt-6.3-astra ($150 total -> only ~3.3% of all-time $4350!).
    const launchDay = baseEpochStart + 42 * DAY;
    const newChunks: QuotaChunk[] = [
      ...oldChunks,
      {
        tsMs: launchDay + 4 * HOUR,
        dqWeeks: 0.05,
        byModelApiUsd: new Map([
          ["gpt-6.2-sol", 25], // burns 0.025 wk
          ["gpt-6.3-astra", 75], // burns 0.025 wk (3x cheaper per API $)
        ]),
      },
      {
        tsMs: launchDay + 8 * HOUR,
        dqWeeks: 0.05,
        byModelApiUsd: new Map([
          ["gpt-6.2-sol", 25],
          ["gpt-6.3-astra", 75],
        ]),
      },
    ];

    // All-time unweighted fit misses gpt-6.3-astra (< 5% of all-time volume).
    const allTime = fitModelWeights(newChunks);
    expect(allTime.multipliers.has("gpt-6.3-astra")).toBe(false);

    // Rolling schedule learns gpt-6.3-astra's ~1/3 relative burn rate immediately in the current epoch.
    const afterLaunch = buildWeightSchedule(newChunks);
    const cur = resolveWeightsAt(afterLaunch, launchDay + 9 * HOUR);
    const solM = cur.multipliers.get("gpt-6.2-sol")!;
    const astra63M = cur.multipliers.get("gpt-6.3-astra")!;
    expect(astra63M).toBeDefined();
    expect(astra63M / solM).toBeGreaterThan(0.28);
    expect(astra63M / solM).toBeLessThan(0.4);

    // Closed historical epoch from 32 days earlier stays bit-for-bit identical!
    const oldEpochWeightsAfter = resolveWeightsAt(afterLaunch, oldEpochTs);
    expect(oldEpochWeightsAfter.baselineRate).toBe(oldEpochWeightsBefore.baselineRate);
    expect(oldEpochWeightsAfter.multipliers).toEqual(oldEpochWeightsBefore.multipliers);
  });

  test("rolling per-epoch weight schedule adapts to an in-place quota rate change on an existing model ID", () => {
    const baseEpochStart = Math.floor(Date.UTC(2026, 9, 1, 0, 0) / (7 * DAY)) * (7 * DAY);
    const chunks: QuotaChunk[] = [];
    // Weeks 0..3: model-a = 1/1000 wk/$, model-b = 1/1000 wk/$ (1:1).
    for (let day = 0; day < 28; day++) {
      const tsMs = baseEpochStart + day * DAY + 12 * HOUR;
      const aUsd = 15 + (day % 4) * 10;
      const bUsd = 50 - aUsd;
      chunks.push({
        tsMs,
        dqWeeks: 0.05,
        byModelApiUsd: new Map([
          ["model-a", aUsd],
          ["model-b", bUsd],
        ]),
      });
    }
    // Weeks 4..5: model-a gets 3x more quota (1/3000 wk/$), model-b stays at 1/1000 wk/$.
    for (let day = 28; day < 42; day++) {
      const tsMs = baseEpochStart + day * DAY + 12 * HOUR;
      const bUsd = 10 + (day % 4) * 10;
      const aUsd = (0.05 - bUsd / 1000) * 3000;
      chunks.push({
        tsMs,
        dqWeeks: 0.05,
        byModelApiUsd: new Map([
          ["model-a", aUsd],
          ["model-b", bUsd],
        ]),
      });
    }

    const schedule = buildWeightSchedule(chunks);
    const earlyW = resolveWeightsAt(schedule, baseEpochStart + 18 * DAY);
    expect(earlyW.multipliers.get("model-a")! / earlyW.multipliers.get("model-b")!).toBeCloseTo(1.0, 1);

    const lateW = resolveWeightsAt(schedule, baseEpochStart + 41 * DAY);
    const lateRatio = lateW.multipliers.get("model-a")! / lateW.multipliers.get("model-b")!;
    expect(lateRatio).toBeGreaterThan(0.28);
    expect(lateRatio).toBeLessThan(0.4);
  });

  test("conserves exact quota across ticks and ignores out-of-order jitter and stale post-reset headers", () => {
    const t0 = Date.UTC(2026, 10, 20, 10, 0);
    const reset1 = t0 + 5 * DAY;
    const reset2 = reset1 + 7 * DAY;

    const events: AttrEvent[] = [
      // Tick 1: 0% -> 1% across e1 ($10) and e2 ($30) -> 0.0025 and 0.0075 wk
      {
        eventId: "e1",
        tsMs: t0,
        model: "opus",
        apiCostUsd: 10,
        totalTokens: 1000,
        failed: false,
        quotaUsedPct: 0,
        quotaResetAtMs: reset1,
      },
      {
        eventId: "e2",
        tsMs: t0 + 1000,
        model: "opus",
        apiCostUsd: 30,
        totalTokens: 3000,
        failed: false,
        quotaUsedPct: 1,
        quotaResetAtMs: reset1,
      },
      // Concurrent jitter: 1% -> 0% -> 1% must NOT double-count!
      {
        eventId: "e3",
        tsMs: t0 + 2000,
        model: "opus",
        apiCostUsd: 20,
        totalTokens: 2000,
        failed: false,
        quotaUsedPct: 0,
        quotaResetAtMs: reset1,
      },
      {
        eventId: "e4",
        tsMs: t0 + 3000,
        model: "opus",
        apiCostUsd: 20,
        totalTokens: 2000,
        failed: false,
        quotaUsedPct: 1,
        quotaResetAtMs: reset1,
      },
      // Tick 2: 1% -> 2% closes e3 + e4 + e5 ($20 + $20 + $40 = $80)
      {
        eventId: "e5",
        tsMs: t0 + 4000,
        model: "opus",
        apiCostUsd: 40,
        totalTokens: 4000,
        failed: false,
        quotaUsedPct: 2,
        quotaResetAtMs: reset1,
      },
      // Scheduled reset to 0% with reset2, followed 1s later by a stale in-flight response from reset1 at 100%!
      {
        eventId: "e6",
        tsMs: t0 + 10_000,
        model: "opus",
        apiCostUsd: 25,
        totalTokens: 2500,
        failed: false,
        quotaUsedPct: 0,
        quotaResetAtMs: reset2,
      },
      {
        eventId: "e7-stale",
        tsMs: t0 + 11_000,
        model: "opus",
        apiCostUsd: 25,
        totalTokens: 2500,
        failed: false,
        quotaUsedPct: 100,
        quotaResetAtMs: reset1,
      },
      {
        eventId: "e8",
        tsMs: t0 + 12_000,
        model: "opus",
        apiCostUsd: 50,
        totalTokens: 5000,
        failed: false,
        quotaUsedPct: 1,
        quotaResetAtMs: reset2,
      },
    ];

    const res = attributeAccountEvents(events, [], {
      weights: { baselineRate: 0, tokenBaselineRate: 0, multipliers: new Map() },
      costPerWeekAt: () => 50, // $50 / week
    });

    // Tick 1 exact split: 0.01 wk total = $0.50
    expect(res.get("e1")!.quotaWeeks).toBeCloseTo(0.0025, 10);
    expect(res.get("e2")!.quotaWeeks).toBeCloseTo(0.0075, 10);
    expect(res.get("e1")!.subCostUsd! + res.get("e2")!.subCostUsd!).toBeCloseTo(0.5, 10);

    // Tick 2 exact split: 0.01 wk total (NO double counting from 1->0->1 jitter!)
    const tick2Sum = res.get("e3")!.quotaWeeks! + res.get("e4")!.quotaWeeks! + res.get("e5")!.quotaWeeks!;
    expect(tick2Sum).toBeCloseTo(0.01, 10);
    expect(res.get("e5")!.quotaWeeks).toBeCloseTo(0.005, 10);

    // Post-reset tick: stale 100% header did NOT create a phantom 100% jump! Total is exactly 0.01 wk!
    const postResetSum = res.get("e6")!.quotaWeeks! + res.get("e7-stale")!.quotaWeeks! + res.get("e8")!.quotaWeeks!;
    expect(postResetSum).toBeCloseTo(0.01, 10);
    // Total attributed across all 8 events = 0.03 wk = $1.50
    const totalUsd = [...res.values()].reduce((s, r) => s + (r.subCostUsd ?? 0), 0);
    expect(totalUsd).toBeCloseTo(1.5, 10);
  });

  test("falls back to quota_samples when events carry no response headers", () => {
    const t0 = Date.UTC(2026, 10, 20, 10, 0);
    const reset = t0 + 7 * DAY;
    const events: AttrEvent[] = [
      {
        eventId: "a",
        tsMs: t0 + 1000,
        model: "opus",
        apiCostUsd: 10,
        totalTokens: 1000,
        failed: false,
        quotaUsedPct: null,
        quotaResetAtMs: null,
      },
      {
        eventId: "b",
        tsMs: t0 + 2000,
        model: "opus",
        apiCostUsd: 30,
        totalTokens: 3000,
        failed: false,
        quotaUsedPct: null,
        quotaResetAtMs: null,
      },
    ];
    const samples: QuotaPoint[] = [
      { tsMs: t0, usedPct: 10, resetAtMs: reset },
      { tsMs: t0 + 5000, usedPct: 60, resetAtMs: reset }, // +50% of a weekly quota!
    ];
    const res = attributeAccountEvents(events, samples, {
      weights: { baselineRate: 0, tokenBaselineRate: 0, multipliers: new Map() },
      costPerWeekAt: () => 50,
    });
    // 50% of a $50 week = $25 total, split 1:3 -> $6.25 and $18.75!
    expect(res.get("a")!.quotaWeeks).toBeCloseTo(0.125, 10);
    expect(res.get("a")!.subCostUsd).toBeCloseTo(6.25, 10);
    expect(res.get("b")!.quotaWeeks).toBeCloseTo(0.375, 10);
    expect(res.get("b")!.subCostUsd).toBeCloseTo(18.75, 10);
  });

  test("attributes initial nonzero burn after a scheduled reset for both header and poll-only streams", () => {
    const t0 = Date.UTC(2026, 10, 20, 10, 0);
    const reset1 = t0 + 10_000;
    const reset2 = reset1 + 7 * DAY;

    // 1) Header stream: first new-window event already reports 10%, next reports 20% -> full 20% attributed.
    const headerEvents: AttrEvent[] = [
      {
        eventId: "old",
        tsMs: t0,
        model: "opus",
        apiCostUsd: 10,
        totalTokens: 1000,
        failed: false,
        quotaUsedPct: 80,
        quotaResetAtMs: reset1,
      },
      {
        eventId: "new1",
        tsMs: reset1 + 1000,
        model: "opus",
        apiCostUsd: 10,
        totalTokens: 1000,
        failed: false,
        quotaUsedPct: 10,
        quotaResetAtMs: reset2,
      },
      {
        eventId: "new2",
        tsMs: reset1 + 2000,
        model: "opus",
        apiCostUsd: 10,
        totalTokens: 1000,
        failed: false,
        quotaUsedPct: 20,
        quotaResetAtMs: reset2,
      },
    ];
    const headerRes = attributeAccountEvents(headerEvents, [], {
      weights: { baselineRate: 0, tokenBaselineRate: 0, multipliers: new Map() },
      costPerWeekAt: () => 50,
    });
    expect(headerRes.get("new1")!.quotaWeeks).toBeCloseTo(0.1, 10);
    expect(headerRes.get("new2")!.quotaWeeks).toBeCloseTo(0.1, 10);

    // 2) Poll-only stream (e.g. Antigravity): headerless event arrives after reset1 before next poll at 12%.
    const pollEvents: AttrEvent[] = [
      {
        eventId: "pre",
        tsMs: reset1 - 5000,
        model: "gemini-4-neon",
        apiCostUsd: null,
        totalTokens: 1000,
        effectiveTokens: 1000,
        failed: false,
        quotaUsedPct: null,
        quotaResetAtMs: null,
      },
      {
        eventId: "post1",
        tsMs: reset1 + 1000,
        model: "gemini-4-neon",
        apiCostUsd: null,
        totalTokens: 1000,
        effectiveTokens: 1000,
        failed: false,
        quotaUsedPct: null,
        quotaResetAtMs: null,
      },
      {
        eventId: "post2",
        tsMs: reset1 + 2000,
        model: "gemini-4-neon",
        apiCostUsd: null,
        totalTokens: 3000,
        effectiveTokens: 3000,
        failed: false,
        quotaUsedPct: null,
        quotaResetAtMs: null,
      },
    ];
    const pollSamples: QuotaPoint[] = [
      { tsMs: t0, usedPct: 90, resetAtMs: reset1 },
      { tsMs: reset1 + 5000, usedPct: 12, resetAtMs: reset2 },
    ];
    const pollRes = attributeAccountEvents(pollEvents, pollSamples, {
      weights: { baselineRate: 0, tokenBaselineRate: 0, multipliers: new Map() },
      costPerWeekAt: () => 50,
    });
    expect(pollRes.get("post1")!.quotaWeeks).toBeCloseTo(0.03, 10);
    expect(pollRes.get("post2")!.quotaWeeks).toBeCloseTo(0.09, 10);
  });

  test("distributes mixed priced/unpriced batches by effectiveTokens instead of zeroing unpriced models", () => {
    const t0 = Date.UTC(2026, 10, 20, 10, 0);
    const reset = t0 + 7 * DAY;
    const events: AttrEvent[] = [
      // Unpriced model (e.g. gemini-4-neon-high) with 3x the effective tokens
      {
        eventId: "unpriced",
        tsMs: t0 + 1000,
        model: "gemini-4-neon-high",
        apiCostUsd: null,
        totalTokens: 3000,
        effectiveTokens: 3000,
        failed: false,
        quotaUsedPct: null,
        quotaResetAtMs: null,
      },
      // Priced model (e.g. gemini-3.1-flash-lite) in the same poll interval
      {
        eventId: "priced",
        tsMs: t0 + 2000,
        model: "gemini-3.1-flash-lite",
        apiCostUsd: 0.05,
        totalTokens: 1000,
        effectiveTokens: 1000,
        failed: false,
        quotaUsedPct: null,
        quotaResetAtMs: null,
      },
    ];
    const samples: QuotaPoint[] = [
      { tsMs: t0, usedPct: 10, resetAtMs: reset },
      { tsMs: t0 + 5000, usedPct: 30, resetAtMs: reset }, // +20% weekly quota
    ];
    const res = attributeAccountEvents(events, samples, {
      weights: { baselineRate: 0, tokenBaselineRate: 0, multipliers: new Map() },
      costPerWeekAt: () => 50,
    });
    expect(res.get("unpriced")!.quotaWeeks).toBeCloseTo(0.15, 10);
    expect(res.get("priced")!.quotaWeeks).toBeCloseTo(0.05, 10);
    expect(res.get("unpriced")!.subCostUsd).toBeCloseTo(7.5, 10);
    expect(res.get("priced")!.subCostUsd).toBeCloseTo(2.5, 10);
  });
});

describe("quota header extraction", () => {
  test("extracts Claude 7d and Codex weekly headers and ignores Codex imagegen/daily limits", () => {
    const claude = extractQuotaHeader("claude", {
      "Anthropic-Ratelimit-Unified-7d-Utilization": ["0.42"],
      "Anthropic-Ratelimit-Unified-7d-Reset": ["1796299200"],
    });
    expect(claude.usedPct).toBe(42);
    expect(claude.resetAt).toBe(new Date(1796299200 * 1000).toISOString());

    const codex = extractQuotaHeader("codex", {
      "X-Codex-Primary-Used-Percent": ["36"],
      "X-Codex-Primary-Window-Minutes": ["10080"],
      "X-Codex-Primary-Reset-At": ["1796022875"],
      "X-Codex-Active-Limit": ["premium"],
    });
    expect(codex.usedPct).toBe(36);
    expect(codex.resetAt).toBe(new Date(1796022875 * 1000).toISOString());

    const imagegen = extractQuotaHeader("codex", {
      "X-Codex-Primary-Used-Percent": ["50"],
      "X-Codex-Primary-Window-Minutes": ["10080"],
      "X-Codex-Active-Limit": ["imagegen_daily"],
    });
    expect(imagegen).toEqual({ usedPct: null, resetAt: null });

    const nonWeekly = extractQuotaHeader("codex", {
      "X-Codex-Primary-Used-Percent": ["12"],
      "X-Codex-Primary-Window-Minutes": ["1440"],
    });
    expect(nonWeekly).toEqual({ usedPct: null, resetAt: null });
  });
});

describe("end-to-end subscription sync, board and CLI", () => {
  let db: TestDb;
  let proxy: FakeProxy;
  let prices: ReturnType<typeof Bun.serve>;

  const KEY_ADA = "sk-sub-ada";
  const KEY_BOB = "sk-sub-bob";

  beforeAll(async () => {
    db = await createTestDb("subscriptions");
    proxy = new FakeProxy("sub-mgmt-key");
    prices = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(Bun.file(`${import.meta.dir}/fixtures/prices.json`)),
    });
    await refreshPrices(db.sql, prices.url.href);
    await db.sql`insert into people (id, name) values ('ada', 'Ada'), ('bob', 'Bob')`;
    await db.sql`insert into api_keys (key_hash, person_id) values (${hashApiKey(KEY_ADA)}, 'ada'), (${hashApiKey(KEY_BOB)}, 'bob')`;
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await prices.stop(true);
    await proxy.stop();
    await db.close();
  });

  async function cli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const proc = Bun.spawn(["bun", CLI, ...args], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        DATABASE_URL: db.url,
        PROXY_URL: proxy.url,
        PROXY_MANAGEMENT_KEY: proxy.managementKey,
      },
      cwd: import.meta.dir + "/fixtures",
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  }

  test("syncs quota history, computes exact real spend across Claude & Codex, leaves Antigravity unpriced, and serves subscription board", async () => {
    const now = Date.now();
    // Anchor inside the current UTC day so all events fall inside "today" even right after UTC midnight.
    const todayUtcStart = Date.UTC(
      new Date(now).getUTCFullYear(),
      new Date(now).getUTCMonth(),
      new Date(now).getUTCDate(),
    );
    const t0 = Math.max(todayUtcStart, now - 2 * HOUR);
    const claudeReset = t0 + 5 * DAY;
    const codexReset = t0 + 4 * DAY;

    // Proxy quota history:
    // - Claude Max20x account had a mid-window full reset (100% -> 0%) earlier in the same billing cycle!
    // - Claude Pro $20 account (comped to $0 via CLI)
    // - Codex Pro $200 account (no bonus resets)
    const earlierInCycle = t0 - 10 * 60_000;
    proxy.quotaHistory = {
      enabled: true,
      now,
      poll_interval_seconds: 600,
      accounts: [
        {
          auth_id: "claude-ultra",
          auth_index: "idx1",
          file_name: "claude-ultra.json",
          provider: "claude",
          label: "ultra@example.com",
          email: "ultra@example.com",
          plan: "max20",
          plans: [[earlierInCycle - 2 * 60_000, "max20"]],
          windows: [
            {
              id: "seven_day",
              period_seconds: 604800,
              points: [
                [earlierInCycle - 2 * 60_000, 100, claudeReset],
                [earlierInCycle, 0, claudeReset], // +1.00 bonus week!
              ],
            },
          ],
        },
        {
          auth_id: "claude-pro",
          auth_index: "idx2",
          file_name: "claude-pro.json",
          provider: "claude",
          label: "pro@example.com",
          email: "pro@example.com",
          plan: "pro",
          windows: [
            {
              id: "seven_day",
              period_seconds: 604800,
              points: [[earlierInCycle, 0, claudeReset]],
            },
          ],
        },
        {
          auth_id: "codex-pro",
          auth_index: "idx3",
          file_name: "codex-pro.json",
          provider: "codex",
          label: "codex@example.com",
          email: "codex@example.com",
          plan: "pro",
          windows: [
            {
              id: "seven_day",
              period_seconds: 604800,
              points: [[earlierInCycle, 0, codexReset]],
            },
          ],
        },
      ],
    };

    const usage = { input: 100_000, cacheRead: 0, cacheWrite: 0, answer: 10_000, reasoning: 0 };
    const claudeHeaders = (frac: number) => ({
      "Anthropic-Ratelimit-Unified-7d-Utilization": [String(frac)],
      "Anthropic-Ratelimit-Unified-7d-Reset": [String(Math.floor(claudeReset / 1000))],
    });
    const codexHeaders = (pct: number) => ({
      "X-Codex-Primary-Used-Percent": [String(pct)],
      "X-Codex-Primary-Window-Minutes": ["10080"],
      "X-Codex-Primary-Reset-At": [String(Math.floor(codexReset / 1000))],
      "X-Codex-Active-Limit": ["premium"],
    });

    await insertEvents(db.sql, [
      // Ada burns 50% of the Claude Max20x weekly quota (0.00 -> 0.50)
      normalizeRecord(
        usageRecord({
          kind: "claude",
          at: new Date(t0),
          apiKey: KEY_ADA,
          model: "priced-model",
          source: "ultra@example.com",
          usage,
          responseHeaders: claudeHeaders(0.0),
        }),
      )!,
      normalizeRecord(
        usageRecord({
          kind: "claude",
          at: new Date(t0 + 1000),
          apiKey: KEY_ADA,
          model: "priced-model",
          source: "ultra@example.com",
          usage,
          responseHeaders: claudeHeaders(0.5),
        }),
      )!,
      // Bob burns 50% of the Claude Pro ($20) quota (comped -> $0)
      normalizeRecord(
        usageRecord({
          kind: "claude",
          at: new Date(t0 + 2000),
          apiKey: KEY_BOB,
          model: "priced-model",
          source: "pro@example.com",
          usage,
          responseHeaders: claudeHeaders(0.0),
        }),
      )!,
      normalizeRecord(
        usageRecord({
          kind: "claude",
          at: new Date(t0 + 3000),
          apiKey: KEY_BOB,
          model: "priced-model",
          source: "pro@example.com",
          usage,
          responseHeaders: claudeHeaders(0.5),
        }),
      )!,
      // Bob burns 25% of the Codex Pro ($200) quota
      normalizeRecord(
        usageRecord({
          kind: "codex",
          at: new Date(t0 + 4000),
          apiKey: KEY_BOB,
          model: "priced-model",
          source: "codex@example.com",
          usage,
          responseHeaders: codexHeaders(0),
        }),
      )!,
      normalizeRecord(
        usageRecord({
          kind: "codex",
          at: new Date(t0 + 5000),
          apiKey: KEY_BOB,
          model: "priced-model",
          source: "codex@example.com",
          usage,
          responseHeaders: codexHeaders(25),
        }),
      )!,
      // Ada also sends an Antigravity request (no subscription pricing -> unpriced)
      normalizeRecord({
        ...usageRecord({
          kind: "gemini",
          at: new Date(t0 + 6000),
          apiKey: KEY_ADA,
          model: "gemini-4-neon",
          source: "ag@example.com",
          usage,
        }),
        provider: "antigravity",
      })!,
    ]);

    // Sync via ProxyClient & verify auto-discovered plan pricing works immediately.
    const client = new ProxyClient(proxy.url, proxy.managementKey);
    const syncRes = await syncQuotaHistory(db.sql, client);
    expect(syncRes.enabled).toBe(true);
    expect(syncRes.accounts).toBe(3);

    // Configure exact billing day for Claude Max20x via CLI and price the comped Pro account at $0 via CLI.
    // Anchor billingDay on the earlier bonus-reset sample so it and t0 always share one cycle near UTC midnight.
    const billingDay = new Date(earlierInCycle - 2 * 60_000).getUTCDate();
    const setRes = await cli([
      "subscriptions",
      "set",
      "claude",
      "ultra@example.com",
      "--cost",
      "200",
      "--billing-day",
      String(billingDay),
    ]);
    expect(setRes.code).toBe(0);
    expect(setRes.stdout).toContain("ultra@example.com");

    const compRes = await cli(["subscriptions", "set", "claude", "pro@example.com", "--cost", "0"]);
    expect(compRes.code).toBe(0);
    expect(compRes.stdout).toContain("Saved claude pro@example.com: $0.00/mo");

    // Verify expected exact dollar math:
    // - Claude ultra: cycle starting on `billingDay` has `ultraCycle.days / 7 + 1.0` effective weeks (from the +1.00 bonus reset!).
    //   Ada burned 0.50 weeks -> `0.50 * 200 / (days/7 + 1)`.
    // - Claude pro: $0/mo -> $0.00.
    // - Codex pro: auto-discovered $200/mo, default billing day 1 -> `0.25 * 200 / (calDays/7)`.
    // - Antigravity: unpriced (null).
    const ultraCycle = billingCycleFor(t0, billingDay);
    const expectedAdaUsd = 0.5 * (200 / (ultraCycle.scheduledWeeks + 1));
    const codexCycle = billingCycleFor(t0, 1);
    const expectedBobUsd = 0.25 * (200 / codexCycle.scheduledWeeks);

    resetBoardCaches(db.sql);
    const board: Board = JSON.parse(JSON.stringify(await buildBoard(db.sql, "UTC", "today", 2)));
    assertBoard(board);
    expect(board.costMode).toBe("subscription");

    const ada = board.people.find((p) => p.id === "ada")!;
    const bob = board.people.find((p) => p.id === "bob")!;
    expect(ada.costUsd).toBeCloseTo(expectedAdaUsd, 6);
    expect(bob.costUsd).toBeCloseTo(expectedBobUsd, 6);
    expect(board.totals.costUsd).toBeCloseTo(expectedAdaUsd + expectedBobUsd, 6);
    // List costs are still populated alongside real subscription spend.
    expect(ada.listCostUsd).toBeGreaterThan(0);
    expect(bob.listCostUsd).toBeGreaterThan(0);

    // Antigravity model is marked unpriced under subscription mode.
    const agModel = board.models.find((m) => m.model === "gemini-4-neon")!;
    expect(agModel.priced).toBe(false);
    expect(agModel.costUsd).toBeNull();

    // Award uses real subscription spend wording.
    const spendAward = board.awards.find((a) => a.id === "series-a-burn-rate")!;
    expect(spendAward.winnerId).toBe("ada");
    expect(spendAward.value).toContain("real spend");

    // CLI subscriptions list prints every account and its status.
    const listRes = await cli(["subscriptions", "list"]);
    expect(listRes.code).toBe(0);
    expect(listRes.stdout).toContain("ultra@example.com");
    expect(listRes.stdout).toContain("pro@example.com");
    expect(listRes.stdout).toContain("configured");
    expect(listRes.stdout).toContain("codex@example.com");

    // Verify upsertSubscription + deleteSubscription + recompute via CLI.
    await upsertSubscription(db.sql, {
      provider: "codex",
      source: "codex@example.com",
      monthlyCostUsd: 200,
      billingDay: 15,
    });
    const delRes = await cli(["subscriptions", "delete", "codex", "codex@example.com"]);
    expect(delRes.code).toBe(0);
    const recomputeRes = await recomputeSubscriptionCosts(db.sql);
    expect(recomputeRes.accounts).toBeGreaterThanOrEqual(3);
  });

  test("preserves ms ordering and meters Antigravity via quota_samples", async () => {
    const now = Date.now();
    // Anchor on a clean whole second 1 hour ago so sub-second offsets stay inside one second.
    const baseSec = Math.floor((now - HOUR) / 1000) * 1000;
    const reset = baseSec + 6 * DAY;

    proxy.quotaHistory = {
      enabled: true,
      now,
      poll_interval_seconds: 600,
      accounts: [
        {
          auth_id: "claude-late",
          auth_index: "idx10",
          file_name: "claude-late.json",
          provider: "claude",
          label: "late@example.com",
          email: "late@example.com",
          plan: "max20",
          windows: [{ id: "seven_day", period_seconds: 604800, points: [[baseSec - 60_000, 0, reset]] }],
        },
        {
          auth_id: "ag-ultra",
          auth_index: "idx11",
          file_name: "antigravity-ag.json",
          provider: "antigravity",
          label: "ag-metered@example.com",
          email: "ag-metered@example.com",
          plan: "ultra",
          windows: [
            {
              id: "seven_day",
              period_seconds: 604800,
              points: [
                [baseSec, 10, reset],
                [baseSec + 10_000, 30, reset], // +20% of weekly quota
              ],
            },
          ],
        },
      ],
    };

    const usage = { input: 100_000, cacheRead: 0, cacheWrite: 0, answer: 10_000, reasoning: 0 };
    const hdr = (frac: number) => ({
      "Anthropic-Ratelimit-Unified-7d-Utilization": [String(frac)],
      "Anthropic-Ratelimit-Unified-7d-Reset": [String(Math.floor(reset / 1000))],
    });

    await insertEvents(db.sql, [
      // Sub-second ordering: "z-first" at .100 (10%) must sort before "a-second" at .900 (30%).
      // If timestamps were truncated to whole seconds, lexical tie-break would invert them!
      {
        ...normalizeRecord(
          usageRecord({
            kind: "claude",
            at: new Date(baseSec + 100),
            apiKey: KEY_ADA,
            model: "priced-model",
            source: "late@example.com",
            usage,
            responseHeaders: hdr(0.1),
          }),
        )!,
        event_id: "z-first",
      },
      {
        ...normalizeRecord(
          usageRecord({
            kind: "claude",
            at: new Date(baseSec + 900),
            apiKey: KEY_BOB,
            model: "priced-model",
            source: "late@example.com",
            usage,
            responseHeaders: hdr(0.3),
          }),
        )!,
        event_id: "a-second",
      },
      // Antigravity poll-only events: unpriced gemini-4-neon + priced model in the same 20% interval
      normalizeRecord({
        ...usageRecord({
          kind: "gemini",
          at: new Date(baseSec + 2000),
          apiKey: KEY_ADA,
          model: "gemini-4-neon-high",
          source: "ag-metered@example.com",
          usage,
        }),
        provider: "antigravity",
      })!,
      normalizeRecord({
        ...usageRecord({
          kind: "gemini",
          at: new Date(baseSec + 3000),
          apiKey: KEY_BOB,
          model: "priced-model",
          source: "ag-metered@example.com",
          usage,
        }),
        provider: "antigravity",
      })!,
    ]);

    const client = new ProxyClient(proxy.url, proxy.managementKey);
    await syncQuotaHistory(db.sql, client);

    await recomputeSubscriptionCosts(db.sql);

    const cycle = billingCycleFor(baseSec, 1);
    const lateRows = await db.sql<{ event_id: string; quota_weeks: string | null; sub_cost_usd: string | null }[]>`
      select event_id, quota_weeks, sub_cost_usd from events
      where provider = 'claude' and source = 'late@example.com'
      order by ts asc`;
    // Both events inside the same second were ordered properly: z-first (.100) got 10%, a-second (.900) got 20%!
    expect(lateRows[0]!.event_id).toBe("z-first");
    expect(lateRows[1]!.event_id).toBe("a-second");
    expect(Number(lateRows[0]!.quota_weeks)).toBeCloseTo(0.1, 10);
    expect(Number(lateRows[1]!.quota_weeks)).toBeCloseTo(0.2, 10);
    expect(Number(lateRows[0]!.sub_cost_usd)).toBeCloseTo(0.1 * (200 / cycle.scheduledWeeks), 5);
    expect(Number(lateRows[1]!.sub_cost_usd)).toBeCloseTo(0.2 * (200 / cycle.scheduledWeeks), 5);

    // Antigravity ultra ($200/mo auto-discovered) split +20% equally across the two equal-token events (10% each)!
    const agRows = await db.sql<{ model: string; quota_weeks: string | null; sub_cost_usd: string | null }[]>`
      select model, quota_weeks, sub_cost_usd from events
      where provider = 'antigravity' and source = 'ag-metered@example.com'
      order by ts asc`;
    expect(agRows).toHaveLength(2);
    expect(Number(agRows[0]!.quota_weeks)).toBeCloseTo(0.1, 6);
    expect(Number(agRows[1]!.quota_weeks)).toBeCloseTo(0.1, 6);
    expect(Number(agRows[0]!.sub_cost_usd)).toBeCloseTo(0.1 * (200 / cycle.scheduledWeeks), 5);
    expect(Number(agRows[1]!.sub_cost_usd)).toBeCloseTo(0.1 * (200 / cycle.scheduledWeeks), 5);
  });

  test("the CLI refuses to uncancel or delete a pending Antigravity cancellation", async () => {
    const account = ["antigravity", "cli-pending@example.com"];
    expect((await cli(["subscriptions", "cancel", ...account])).code).toBe(0);
    for (const action of ["uncancel", "delete"]) {
      const res = await cli(["subscriptions", action, ...account]);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("Antigravity does not allow undoing a cancellation");
    }
    const [row] = await db.sql<{ cancelled_at: Date | null }[]>`
      select cancelled_at from subscriptions where provider = 'antigravity' and source = ${account[1]!}`;
    expect(row?.cancelled_at).not.toBeNull();
  });

  test("mid-cycle Pro -> Max5 -> Max20 upgrade ladder prorates pre-upgrade tiers, infers billing day, and credits short first-week bonus", async () => {
    const now = Date.now();
    // 2 days on Pro -> 2 days on Max5 -> upgraded to Max20 with 12h remaining before weekly reset.
    const max20At = Math.floor((now - 2 * HOUR) / 1000) * 1000;
    const max5At = max20At - 2 * DAY;
    const proAt = max5At - 2 * DAY;
    const reset = max20At + 12 * HOUR;

    proxy.quotaHistory = {
      enabled: true,
      now,
      poll_interval_seconds: 600,
      accounts: [
        {
          auth_id: "claude-upgraded",
          auth_index: "idx20",
          file_name: "claude-upgraded.json",
          provider: "claude",
          label: "upgraded@example.com",
          email: "upgraded@example.com",
          plan: "max20",
          plans: [
            [proAt, "pro"],
            [max5At, "max5"],
            [max20At, "max20"],
          ],
          windows: [
            {
              id: "seven_day",
              period_seconds: 604800,
              points: [
                [proAt, 0, reset],
                [max5At - 60_000, 90, reset],
                [max5At, 0, reset],
                [max20At - 60_000, 100, reset],
                [max20At, 0, reset],
                [max20At + 30 * 60_000, 50, reset],
              ],
            },
          ],
        },
      ],
    };

    const usage = { input: 100_000, cacheRead: 0, cacheWrite: 0, answer: 10_000, reasoning: 0 };
    const hdr = (frac: number) => ({
      "Anthropic-Ratelimit-Unified-7d-Utilization": [String(frac)],
      "Anthropic-Ratelimit-Unified-7d-Reset": [String(Math.floor(reset / 1000))],
    });

    await insertEvents(db.sql, [
      // Pre-upgrade on Pro: burns 90% of a Pro week across 2 days
      {
        ...normalizeRecord(
          usageRecord({
            kind: "claude",
            at: new Date(max5At - 60_000),
            apiKey: KEY_ADA,
            model: "priced-model",
            source: "upgraded@example.com",
            usage,
            responseHeaders: hdr(0.9),
          }),
        )!,
        event_id: "pre-upgrade-pro",
      },
      // Pre-upgrade on Max5: burns 100% of a Max5 week across 2 days
      {
        ...normalizeRecord(
          usageRecord({
            kind: "claude",
            at: new Date(max20At - 60_000),
            apiKey: KEY_ADA,
            model: "priced-model",
            source: "upgraded@example.com",
            usage,
            responseHeaders: hdr(1.0),
          }),
        )!,
        event_id: "pre-upgrade-max5",
      },
      // Post-upgrade on Max20: burns 50% of a Max20 week with 12h left to reset
      {
        ...normalizeRecord(
          usageRecord({
            kind: "claude",
            at: new Date(max20At + 30 * 60_000),
            apiKey: KEY_BOB,
            model: "priced-model",
            source: "upgraded@example.com",
            usage,
            responseHeaders: hdr(0.5),
          }),
        )!,
        event_id: "post-upgrade-max20",
      },
    ]);

    // Simulate an older billing_day configured BEFORE the upgrades (e.g. when Pro was first bought).
    const oldBillingDay = new Date(proAt).getUTCDate();
    await db.sql`
      insert into subscriptions (provider, source, billing_day, updated_at)
      values ('claude', 'upgraded@example.com', ${oldBillingDay}, ${new Date(proAt + 60_000).toISOString()})`;

    const client = new ProxyClient(proxy.url, proxy.managementKey);
    await syncQuotaHistory(db.sql, client);
    await recomputeSubscriptionCosts(db.sql);

    // Billing day should automatically infer the latest upgrade date (max20At).
    const inferredDay = new Date(max20At).getUTCDate();
    const list = await listSubscriptions(db.sql, now);
    const acc = list.find((a) => a.source === "upgraded@example.com")!;
    expect(acc.billingDay).toBe(inferredDay);
    expect(acc.billingDayInferred).toBe(true);

    const proCycleDays = billingCycleFor(proAt, new Date(proAt).getUTCDate()).days;
    const max5CycleDays = billingCycleFor(max5At, new Date(max5At).getUTCDate()).days;
    const max20Cycle = billingCycleFor(max20At, inferredDay);
    const shortWeekBonus = 1 - (reset - max20At) / (7 * DAY);

    const rows = await db.sql<{ event_id: string; quota_weeks: string | null; sub_cost_usd: string | null }[]>`
      select event_id, quota_weeks, sub_cost_usd from events
      where provider = 'claude' and source = 'upgraded@example.com'
      order by ts asc`;
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.event_id)).toEqual(["pre-upgrade-pro", "pre-upgrade-max5", "post-upgrade-max20"]);
    // Pro (2d prorated): exact cash = 2 / proCycleDays * $20
    expect(Number(rows[0]!.sub_cost_usd)).toBeCloseTo((2 / proCycleDays) * 20, 4);
    // Max5 (2d prorated): exact cash = 2 / max5CycleDays * $100
    expect(Number(rows[1]!.sub_cost_usd)).toBeCloseTo((2 / max5CycleDays) * 100, 4);
    // Max20 (50% of short first week): 0.5 * ($200 / (scheduledWeeks + shortWeekBonus))
    expect(Number(rows[2]!.sub_cost_usd)).toBeCloseTo(0.5 * (200 / (max20Cycle.scheduledWeeks + shortWeekBonus)), 4);
  });

  test("ignores transient single-poll reset_at glitch that snaps back to prior window", () => {
    const t0 = Date.parse("2026-11-27T09:58:13.309Z");
    const t1 = Date.parse("2026-11-27T10:09:16.945Z");
    const t2 = Date.parse("2026-11-27T10:18:18.438Z");
    const realReset = Date.parse("2026-12-03T07:58:07.000Z");
    const glitchReset = Date.parse("2026-12-04T10:10:17.000Z");

    const samples: QuotaPoint[] = [
      { tsMs: t0, usedPct: 35.98, resetAtMs: realReset, plan: "ultra" },
      { tsMs: t1, usedPct: 0, resetAtMs: glitchReset, plan: "ultra" },
      { tsMs: t2, usedPct: 36.4, resetAtMs: realReset, plan: "ultra" },
    ];

    const cycles = analyzeBillingCycles(samples, {
      provider: "antigravity",
      billingDay: 22,
      explicitMonthlyCost: 200,
      explicitPlan: "ultra",
    });
    const c = cycles.get("2026-11-22")!;
    expect(c.resets).toHaveLength(0);
    expect(c.bonusWeeks).toBe(0);
    expect(c.costPerWeek).toBeCloseTo(200 / (30 / 7), 4);

    const events: AttrEvent[] = [
      {
        eventId: "e-before",
        tsMs: t0 + 60_000,
        model: "gemini-4-neon-high",
        apiCostUsd: 5.0,
        totalTokens: 100_000,
        effectiveTokens: 50_000,
        failed: false,
        quotaUsedPct: null,
        quotaResetAtMs: null,
      },
      {
        eventId: "e-after",
        tsMs: t1 + 60_000,
        model: "gemini-4-neon-high",
        apiCostUsd: 5.0,
        totalTokens: 100_000,
        effectiveTokens: 50_000,
        failed: false,
        quotaUsedPct: null,
        quotaResetAtMs: null,
      },
    ];

    const attr = attributeAccountEvents(events, samples, {
      weights: { baselineRate: 0, tokenBaselineRate: 0, multipliers: new Map() },
      costPerWeekAt: () => c.costPerWeek,
    });
    const totalQuota = (attr.get("e-before")?.quotaWeeks ?? 0) + (attr.get("e-after")?.quotaWeeks ?? 0);
    // Real delta from 35.98% -> 36.40% = 0.0042 weekly quota (not dropped as stale!)
    expect(totalQuota).toBeCloseTo(0.0042, 6);
  });

  test("resolves hyphenated thinking suffixes to LiteLLM base prices and computes providerEconomics", async () => {
    await db.sql`truncate events, sessions, models, quota_samples, subscriptions, model_prices, model_price_overrides restart identity cascade`;
    resetBoardCaches(db.sql);

    await db.sql`
      insert into model_prices (id, provider, mode, input_cost_per_token, output_cost_per_token, cache_read_input_token_cost, raw)
      values
        ('gemini/gemini-4-neon', 'gemini', 'chat', 0.000003, 0.000015, 0.00000015, '{}'::jsonb),
        ('claude-opus-5-5', 'anthropic', 'chat', 0.000004, 0.000020, 0.00000020, '{}'::jsonb)
    `;

    const base = Date.now() - 3_600_000;
    const usage = { input: 1_000_000, cacheRead: 0, cacheWrite: 0, answer: 100_000, reasoning: 0 };
    const events = [];
    for (let i = 0; i < 6; i++) {
      events.push(
        {
          ...normalizeRecord(
            usageRecord({
              kind: "gemini",
              at: new Date(base + i * 60_000),
              apiKey: KEY_ADA,
              model: "gemini-4-neon-high",
              alias: "gemini-4-neon(high)",
              source: "ag@example.com",
              sessionId: "thread-ag-1",
              usage,
            }),
          )!,
          provider: "antigravity",
          event_id: `ag-${i}`,
        },
        {
          ...normalizeRecord(
            usageRecord({
              kind: "claude",
              at: new Date(base + i * 60_000),
              apiKey: KEY_BOB,
              model: "claude-opus-5-5",
              alias: "claude-opus-5-5",
              source: "cl@example.com",
              sessionId: "thread-cl-1",
              usage,
            }),
          )!,
          event_id: `cl-${i}`,
        },
      );
    }
    await insertEvents(db.sql, events);

    // Check model_pricing resolved gemini-4-neon-high -> gemini/gemini-4-neon
    const pricingRows = await db.sql<{ model: string; price_source: string; litellm_id: string }[]>`
      select model, price_source, litellm_id from model_pricing where model = 'gemini-4-neon-high'`;
    expect(pricingRows).toHaveLength(1);
    expect(pricingRows[0]!.litellm_id).toBe("gemini/gemini-4-neon");
    expect(pricingRows[0]!.price_source).toBe("provider-prefix");

    // Assign direct subscription costs (6 * $4.50 = $27 API list for AG; 6 * $6.00 = $36 API list for Claude)
    await db.sql`update events set sub_cost_usd = 0.09, quota_weeks = 0.002 where provider = 'antigravity'`;
    await db.sql`update events set sub_cost_usd = 0.075, quota_weeks = 0.002 where provider = 'claude'`;

    const board = await buildBoard(db.sql, "UTC", "7d", 1);
    assertBoard(board);
    expect(board.providerEconomics).toHaveLength(2);
    // Claude: $36 / $0.45 = 80x; Antigravity: $27 / $0.54 = 50x -> sorted by subsidy desc
    expect(board.providerEconomics[0]!.provider).toBe("claude");
    expect(board.providerEconomics[0]!.subsidyMultiplier).toBeCloseTo(80, 3);
    expect(board.providerEconomics[0]!.substantialThreads).toBe(1);
    expect(board.providerEconomics[0]!.medianThreadSubCostUsd).toBeCloseTo(0.45, 5);
    expect(board.providerEconomics[1]!.provider).toBe("antigravity");
    expect(board.providerEconomics[1]!.subsidyMultiplier).toBeCloseTo(50, 3);
    expect(board.providerEconomics[1]!.apiUsdPerQuotaWeek).toBeCloseTo(2250, 1);

    const agModel = board.models.find((m) => m.model === "gemini-4-neon");
    expect(agModel?.listCostUsd).toBeCloseTo(27, 4);
    expect(agModel?.subsidyMultiplier).toBeCloseTo(50, 3);
  });

  test("incremental SubscriptionSyncEngine checkpoints closed ticks, avoids historical rescans, and matches full recompute", async () => {
    await db.sql`truncate events, sessions, models, quota_samples, subscriptions, meta, model_prices, model_price_overrides restart identity cascade`;

    await db.sql`
      insert into model_prices (id, provider, mode, input_cost_per_token, output_cost_per_token, cache_read_input_token_cost, raw)
      values ('claude-opus-5-5', 'anthropic', 'chat', 0.000004, 0.000020, 0.00000020, '{}'::jsonb)
    `;
    await upsertSubscription(db.sql, {
      provider: "claude",
      source: "inc@example.com",
      monthlyCostUsd: 200,
      billingDay: 1,
      plan: "max20",
    });
    await upsertSubscription(db.sql, {
      provider: "claude",
      source: "idle@example.com",
      monthlyCostUsd: 200,
      billingDay: 1,
      plan: "max20",
    });

    // Place settled ticks > 10 minutes in the past so checkpoints advance past them.
    const now = Date.now();
    const t0 = now - 30 * 60_000;
    const reset = t0 + 5 * DAY;
    const usage = { input: 500_000, cacheRead: 0, cacheWrite: 0, answer: 50_000, reasoning: 0 };
    const hdr = (frac: number) => ({
      "Anthropic-Ratelimit-Unified-7d-Utilization": [String(frac)],
      "Anthropic-Ratelimit-Unified-7d-Reset": [String(Math.floor(reset / 1000))],
    });

    await insertEvents(db.sql, [
      // Idle account events (should never be re-read on inc@example.com nudges)
      {
        ...normalizeRecord(
          usageRecord({
            kind: "claude",
            at: new Date(t0),
            apiKey: KEY_BOB,
            model: "claude-opus-5-5",
            source: "idle@example.com",
            usage,
            responseHeaders: hdr(0.05),
          }),
        )!,
        event_id: "idle-1",
      },
      {
        ...normalizeRecord(
          usageRecord({
            kind: "claude",
            at: new Date(t0 + 60_000),
            apiKey: KEY_BOB,
            model: "claude-opus-5-5",
            source: "idle@example.com",
            usage,
            responseHeaders: hdr(0.1),
          }),
        )!,
        event_id: "idle-2",
      },
      // Active account: 3 settled ticks (0% -> 10% -> 20%)
      {
        ...normalizeRecord(
          usageRecord({
            kind: "claude",
            at: new Date(t0),
            apiKey: KEY_ADA,
            model: "claude-opus-5-5",
            source: "inc@example.com",
            usage,
            responseHeaders: hdr(0.0),
          }),
        )!,
        event_id: "inc-0",
      },
      {
        ...normalizeRecord(
          usageRecord({
            kind: "claude",
            at: new Date(t0 + 60_000),
            apiKey: KEY_ADA,
            model: "claude-opus-5-5",
            source: "inc@example.com",
            usage,
            responseHeaders: hdr(0.1),
          }),
        )!,
        event_id: "inc-1",
      },
      {
        ...normalizeRecord(
          usageRecord({
            kind: "claude",
            at: new Date(t0 + 120_000),
            apiKey: KEY_ADA,
            model: "claude-opus-5-5",
            source: "inc@example.com",
            usage,
            responseHeaders: hdr(0.2),
          }),
        )!,
        event_id: "inc-2",
      },
    ]);

    const engine = new SubscriptionSyncEngine(db.sql);
    const first = await engine.syncFull({ nowMs: now });
    expect(first.accounts).toBe(2);
    expect(first.eventsChecked).toBe(5);
    expect(first.eventsUpdated).toBe(5);

    // Persisted applied weights must store cleanly in Postgres jsonb (no NUL bytes).
    const [weightsMeta] = await db.sql<
      { value: unknown }[]
    >`select value from meta where key = 'subscriptions.applied_weights_v1'`;
    expect(Array.isArray(weightsMeta?.value)).toBe(true);

    // Now insert 2 new events for inc@example.com forming a new 20% -> 35% tick.
    await insertEvents(db.sql, [
      {
        ...normalizeRecord(
          usageRecord({
            kind: "claude",
            at: new Date(now - 20_000),
            apiKey: KEY_ADA,
            model: "claude-opus-5-5",
            source: "inc@example.com",
            usage,
            responseHeaders: hdr(0.2),
          }),
        )!,
        event_id: "inc-3",
      },
      {
        ...normalizeRecord(
          usageRecord({
            kind: "claude",
            at: new Date(now - 10_000),
            apiKey: KEY_ADA,
            model: "claude-opus-5-5",
            source: "inc@example.com",
            usage,
            responseHeaders: hdr(0.35),
          }),
        )!,
        event_id: "inc-4",
      },
    ]);

    const inc = await engine.syncDirtyAccounts([{ provider: "claude", source: "inc@example.com" }], { nowMs: now });
    // Only checked the boundary + 2 new events (3 rows total), NOT all 7 historical events!
    expect(inc.accounts).toBe(1);
    expect(inc.eventsChecked).toBeLessThanOrEqual(3);
    expect(inc.eventsUpdated).toBe(2);

    // Verify incremental attribution matches a full recompute bit-for-bit (0 further updates).
    const fullCheck = await recomputeSubscriptionCosts(db.sql);
    expect(fullCheck.eventsUpdated).toBe(0);

    // Verify changing subscription cost triggers automatic full refresh on next incremental tick.
    await upsertSubscription(db.sql, {
      provider: "claude",
      source: "inc@example.com",
      monthlyCostUsd: 400,
      billingDay: 1,
      plan: "max20",
    });
    const afterConfigChange = await engine.syncDirtyAccounts([], { nowMs: now });
    expect(afterConfigChange.accounts).toBe(2);
    expect(afterConfigChange.eventsUpdated).toBeGreaterThanOrEqual(4);
  });

  test("SubscriptionSyncEngine detects rolling weight drift hourly and updates only the active epoch without touching closed epochs", async () => {
    await db.sql`truncate events, sessions, models, quota_samples, subscriptions, meta, model_prices, model_price_overrides restart identity cascade`;

    // All three models priced identically: $10/M input, $0 output -> 1M input = $10 API cost.
    await db.sql`
      insert into model_prices (id, provider, mode, input_cost_per_token, output_cost_per_token, cache_read_input_token_cost, raw)
      values
        ('gpt-6.2-sol', 'openai', 'chat', 0.00001, 0.00001, 0.00001, '{}'::jsonb),
        ('gpt-6.2-astra', 'openai', 'chat', 0.00001, 0.00001, 0.00001, '{}'::jsonb),
        ('gpt-6.3-astra', 'openai', 'chat', 0.00001, 0.00001, 0.00001, '{}'::jsonb)
    `;
    await upsertSubscription(db.sql, {
      provider: "codex",
      source: "roll@example.com",
      monthlyCostUsd: 200,
      billingDay: 1,
      plan: "pro",
    });

    // Anchor on a clean UTC weekly epoch boundary so historical vs active epochs are distinct.
    const activeEpochStart = Math.floor(Date.now() / (7 * DAY)) * (7 * DAY);
    const oldEpochStart = activeEpochStart - 21 * DAY; // 3 weeks ago (closed historical epoch)
    const now1 = activeEpochStart + 2 * DAY;

    const codexHdr = (pct: number, resetMs: number) => ({
      "X-Codex-Primary-Used-Percent": [String(pct)],
      "X-Codex-Primary-Window-Minutes": ["10080"],
      "X-Codex-Primary-Reset-At": [String(Math.floor(resetMs / 1000))],
      "X-Codex-Active-Limit": ["premium"],
    });
    const tokensForUsd = (usd: number) => ({
      input: Math.round(usd * 100_000),
      cacheRead: 0,
      cacheWrite: 0,
      answer: 0,
      reasoning: 0,
    });

    const initialEvents = [];
    // Historical closed epoch (3 weeks ago): 8 chunks of 5% each mixing gpt-6.2-sol and gpt-6.2-astra (1:1 burn rate).
    const oldReset = oldEpochStart + 7 * DAY;
    initialEvents.push({
      ...normalizeRecord(
        usageRecord({
          kind: "codex",
          at: new Date(oldEpochStart + HOUR),
          apiKey: KEY_ADA,
          model: "gpt-6.2-sol",
          source: "roll@example.com",
          usage: tokensForUsd(1),
          responseHeaders: codexHdr(0, oldReset),
        }),
      )!,
      event_id: "old-anchor",
    });
    for (let i = 0; i < 8; i++) {
      const t = oldEpochStart + (i + 2) * HOUR;
      const solUsd = 20 + (i % 3) * 10;
      const astraUsd = 50 - solUsd;
      initialEvents.push(
        {
          ...normalizeRecord(
            usageRecord({
              kind: "codex",
              at: new Date(t),
              apiKey: KEY_ADA,
              model: "gpt-6.2-sol",
              source: "roll@example.com",
              usage: tokensForUsd(solUsd),
              responseHeaders: codexHdr(i * 5, oldReset),
            }),
          )!,
          event_id: `old-sol-${i}`,
        },
        {
          ...normalizeRecord(
            usageRecord({
              kind: "codex",
              at: new Date(t + 10_000),
              apiKey: KEY_BOB,
              model: "gpt-6.2-astra",
              source: "roll@example.com",
              usage: tokensForUsd(astraUsd),
              responseHeaders: codexHdr((i + 1) * 5, oldReset),
            }),
          )!,
          event_id: `old-a62-${i}`,
        },
      );
    }

    // Active epoch (before 6.3 launch): 6 chunks of 5% pure gpt-6.2-sol ($50 per 5% = 1/1000 wk/$).
    const curReset = activeEpochStart + 7 * DAY;
    initialEvents.push({
      ...normalizeRecord(
        usageRecord({
          kind: "codex",
          at: new Date(activeEpochStart + HOUR),
          apiKey: KEY_ADA,
          model: "gpt-6.2-sol",
          source: "roll@example.com",
          usage: tokensForUsd(1),
          responseHeaders: codexHdr(0, curReset),
        }),
      )!,
      event_id: "cur-anchor",
    });
    for (let i = 0; i < 6; i++) {
      const t = activeEpochStart + (i + 2) * HOUR;
      initialEvents.push({
        ...normalizeRecord(
          usageRecord({
            kind: "codex",
            at: new Date(t),
            apiKey: KEY_ADA,
            model: "gpt-6.2-sol",
            source: "roll@example.com",
            usage: tokensForUsd(50),
            responseHeaders: codexHdr((i + 1) * 5, curReset),
          }),
        )!,
        event_id: `cur-sol-${i}`,
      });
    }
    await insertEvents(db.sql, initialEvents);

    const engine = new SubscriptionSyncEngine(db.sql);
    await engine.syncFull({ nowMs: now1 });

    // Snapshot historical closed epoch costs so we can prove they never change after 6.3 launches.
    const oldBefore = await db.sql<{ event_id: string; quota_weeks: string | null; sub_cost_usd: string | null }[]>`
      select event_id, quota_weeks, sub_cost_usd from events where event_id like 'old-%' order by event_id`;

    // Now gpt-6.3-astra launches in the active epoch at 3x lower quota burn ($150 per 5% vs $50 for sol).
    // Insert 2 mixed chunks (each 5% = $25 sol + $75 gpt-6.3-astra).
    const launchTs = now1 + 30 * 60_000;
    await insertEvents(db.sql, [
      {
        ...normalizeRecord(
          usageRecord({
            kind: "codex",
            at: new Date(launchTs),
            apiKey: KEY_ADA,
            model: "gpt-6.2-sol",
            source: "roll@example.com",
            usage: tokensForUsd(25),
            responseHeaders: codexHdr(30, curReset),
          }),
        )!,
        event_id: "cur-mix-sol-1",
      },
      {
        ...normalizeRecord(
          usageRecord({
            kind: "codex",
            at: new Date(launchTs + 10_000),
            apiKey: KEY_BOB,
            model: "gpt-6.3-astra",
            source: "roll@example.com",
            usage: tokensForUsd(75),
            responseHeaders: codexHdr(35, curReset),
          }),
        )!,
        event_id: "cur-mix-a63-1",
      },
      {
        ...normalizeRecord(
          usageRecord({
            kind: "codex",
            at: new Date(launchTs + 60_000),
            apiKey: KEY_ADA,
            model: "gpt-6.2-sol",
            source: "roll@example.com",
            usage: tokensForUsd(25),
            responseHeaders: codexHdr(35, curReset),
          }),
        )!,
        event_id: "cur-mix-sol-2",
      },
      {
        ...normalizeRecord(
          usageRecord({
            kind: "codex",
            at: new Date(launchTs + 70_000),
            apiKey: KEY_BOB,
            model: "gpt-6.3-astra",
            source: "roll@example.com",
            usage: tokensForUsd(75),
            responseHeaders: codexHdr(40, curReset),
          }),
        )!,
        event_id: "cur-mix-a63-2",
      },
    ]);

    // First incremental sync (before 1h refit): splits mixed ticks 25:75 (1:1 weights).
    await engine.syncDirtyAccounts([{ provider: "codex", source: "roll@example.com" }], {
      checkWeightRefit: true,
      nowMs: launchTs + 5 * 60_000,
    });
    const [preRefit] = await db.sql<
      { quota_weeks: string }[]
    >`select quota_weeks from events where event_id = 'cur-mix-a63-1'`;
    expect(Number(preRefit!.quota_weeks)).toBeCloseTo(0.0375, 4); // 75/100 of 0.05 before weight refit

    // Next hourly refit check (> 1h after lastWeightFitAt) detects >2% drift and refits rolling weights!
    const refitRes = await engine.syncDirtyAccounts([], { checkWeightRefit: true, nowMs: now1 + 65 * 60_000 });
    expect(refitRes.eventsUpdated).toBe(4); // ONLY the 4 mixed-tick events in the active epoch!

    // After refit: $25 sol and $75 gpt-6.3-astra each caused ~0.025 wk (50/50 split)!
    const [postSol] = await db.sql<
      { quota_weeks: string }[]
    >`select quota_weeks from events where event_id = 'cur-mix-sol-1'`;
    const [postA63] = await db.sql<
      { quota_weeks: string }[]
    >`select quota_weeks from events where event_id = 'cur-mix-a63-1'`;
    expect(Number(postSol!.quota_weeks)).toBeGreaterThan(0.022);
    expect(Number(postSol!.quota_weeks)).toBeLessThan(0.028);
    expect(Number(postA63!.quota_weeks)).toBeGreaterThan(0.022);
    expect(Number(postA63!.quota_weeks)).toBeLessThan(0.028);
    expect(Number(postSol!.quota_weeks) + Number(postA63!.quota_weeks)).toBeCloseTo(0.05, 10);

    // Closed historical epoch (3 weeks ago) was completely untouched!
    const oldAfter = await db.sql<{ event_id: string; quota_weeks: string | null; sub_cost_usd: string | null }[]>`
      select event_id, quota_weeks, sub_cost_usd from events where event_id like 'old-%' order by event_id`;
    expect(oldAfter).toEqual(oldBefore);

    // Full recompute matches bit-for-bit (0 further updates).
    const fullCheck = await recomputeSubscriptionCosts(db.sql);
    expect(fullCheck.eventsUpdated).toBe(0);
  });

  test("attributeAccountEventsWithState checkpointing and weightsWithinTolerance", () => {
    const t0 = Date.UTC(2026, 10, 20, 10, 0, 0);
    const reset = t0 + 5 * DAY;
    const weights: ModelWeights = { baselineRate: 0.0005, tokenBaselineRate: 0, multipliers: new Map([["m1", 1.2]]) };
    const evs: AttrEvent[] = [
      {
        eventId: "e1",
        tsMs: t0,
        model: "m1",
        apiCostUsd: 10,
        totalTokens: 1000,
        failed: false,
        quotaUsedPct: 10,
        quotaResetAtMs: reset,
      },
      {
        eventId: "e2",
        tsMs: t0 + 10_000,
        model: "m1",
        apiCostUsd: 10,
        totalTokens: 1000,
        failed: false,
        quotaUsedPct: 20,
        quotaResetAtMs: reset,
      },
      {
        eventId: "e3",
        tsMs: t0 + 20_000,
        model: "m1",
        apiCostUsd: 10,
        totalTokens: 1000,
        failed: false,
        quotaUsedPct: 20,
        quotaResetAtMs: reset,
      },
      {
        eventId: "e4",
        tsMs: t0 + 30_000,
        model: "m1",
        apiCostUsd: 30,
        totalTokens: 3000,
        failed: false,
        quotaUsedPct: 30,
        quotaResetAtMs: reset,
      },
    ];
    const full = attributeAccountEvents(evs, [], { weights, costPerWeekAt: () => 50 });
    const part1 = attributeAccountEventsWithState(evs.slice(0, 2), [], {
      weights,
      costPerWeekAt: () => 50,
      nowMs: t0 + 600_000,
    });
    expect(part1.checkpoint).not.toBeNull();
    const part2 = attributeAccountEventsWithState(evs, [], {
      weights,
      costPerWeekAt: () => 50,
      initial: part1.checkpoint,
      nowMs: t0 + 600_000,
    });
    for (const id of ["e3", "e4"]) {
      expect(part2.results.get(id)?.quotaWeeks).toBeCloseTo(full.get(id)!.quotaWeeks!, 12);
      expect(part2.results.get(id)?.subCostUsd).toBeCloseTo(full.get(id)!.subCostUsd!, 12);
    }

    const wA = new Map([["claude\0max20", weights]]);
    const wSmallDrift = new Map([
      ["claude\0max20", { baselineRate: 0.000505, tokenBaselineRate: 0, multipliers: new Map([["m1", 1.21]]) }],
    ]);
    const wLargeDrift = new Map([
      ["claude\0max20", { baselineRate: 0.0006, tokenBaselineRate: 0, multipliers: new Map([["m1", 1.2]]) }],
    ]);
    expect(weightsWithinTolerance(wA, wSmallDrift, 0.02)).toBe(true);
    expect(weightsWithinTolerance(wA, wLargeDrift, 0.02)).toBe(false);
  });

  test("cancelled_at derives cycle end, leaves historical spend untouched, and zeroes post-expiry events", async () => {
    const cancelledAt = new Date("2024-12-11T22:00:00.000Z"); // 23:00 Africa/Algiers
    expect(new Date(subscriptionEndsAtMs(cancelledAt.getTime(), 15)!).toISOString()).toBe("2024-12-15T00:00:00.000Z");
    expect(new Date(subscriptionEndsAtMs(cancelledAt.getTime(), 18)!).toISOString()).toBe("2024-12-18T00:00:00.000Z");
    expect(new Date(subscriptionEndsAtMs(cancelledAt.getTime(), 20)!).toISOString()).toBe("2024-12-20T00:00:00.000Z");
    expect(new Date(subscriptionEndsAtMs(cancelledAt.getTime(), 22)!).toISOString()).toBe("2024-12-22T00:00:00.000Z");
    expect(new Date(subscriptionEndsAtMs(cancelledAt.getTime(), 7)!).toISOString()).toBe("2025-01-07T00:00:00.000Z");
    expect(subscriptionEndsAtMs(null, 15)).toBeNull();

    await upsertSubscription(db.sql, {
      provider: "claude",
      source: "cancel-test@example.com",
      monthlyCostUsd: 200,
      billingDay: 15,
      plan: "max20",
    });

    const usage = { input: 1_000_000, cacheRead: 0, cacheWrite: 0, answer: 100_000, reasoning: 0 };
    const hdr = (util: number, resetUnix: number) => ({
      "anthropic-ratelimit-unified-7d-utilization": [String(util)],
      "anthropic-ratelimit-unified-7d-reset": [String(resetUnix)],
    });
    const resetBefore = Math.floor(Date.parse("2024-12-16T07:00:00Z") / 1000);

    await insertEvents(db.sql, [
      {
        ...normalizeRecord(
          usageRecord({
            kind: "claude",
            at: new Date("2024-12-10T10:00:00Z"),
            apiKey: KEY_ADA,
            model: "claude-opus-5-5",
            source: "cancel-test@example.com",
            usage,
            responseHeaders: hdr(0.1, resetBefore),
          }),
        )!,
        event_id: "cancel-hist-1",
      },
      {
        ...normalizeRecord(
          usageRecord({
            kind: "claude",
            at: new Date("2024-12-10T10:05:00Z"),
            apiKey: KEY_ADA,
            model: "claude-opus-5-5",
            source: "cancel-test@example.com",
            usage,
            responseHeaders: hdr(0.2, resetBefore),
          }),
        )!,
        event_id: "cancel-hist-2",
      },
    ]);

    await recomputeSubscriptionCosts(db.sql);
    const beforeRows = await db.sql<{ event_id: string; sub_cost_usd: number }[]>`
      select event_id, sub_cost_usd::float8 as sub_cost_usd from events where event_id in ('cancel-hist-1', 'cancel-hist-2') order by event_id`;
    expect(beforeRows[1]!.sub_cost_usd).toBeGreaterThan(0);

    // Cancelling at Dec 11 22:00Z must NOT change any historical event before Dec 15 00:00Z.
    await setSubscriptionCancelled(db.sql, "claude", "cancel-test@example.com", cancelledAt);
    const afterCancel = await recomputeSubscriptionCosts(db.sql);
    expect(afterCancel.eventsUpdated).toBe(0);

    const listed = await listSubscriptions(db.sql, Date.parse("2024-12-12T00:00:00Z"));
    const item = listed.find((r) => r.source === "cancel-test@example.com")!;
    expect(item.cancelledAt).toBe("2024-12-11T22:00:00.000Z");
    expect(item.endsAt).toBe("2024-12-15T00:00:00.000Z");
    expect(item.currentCycle).not.toBeNull();
    const atExpiry = await listSubscriptions(db.sql, Date.parse(item.endsAt!));
    const expired = atExpiry.find((r) => r.source === item.source)!;
    expect(expired.currentCycle).toBeNull();
    expect(expired.monthlyCostUsd).toBe(item.monthlyCostUsd);

    // A stray event after Dec 15 00:00Z must be priced at $0, while historical events stay identical.
    await insertEvents(db.sql, [
      {
        ...normalizeRecord(
          usageRecord({
            kind: "claude",
            at: new Date("2024-12-15T01:00:00Z"),
            apiKey: KEY_ADA,
            model: "claude-opus-5-5",
            source: "cancel-test@example.com",
            usage,
            responseHeaders: hdr(0.25, resetBefore),
          }),
        )!,
        event_id: "cancel-post-1",
      },
    ]);
    await recomputeSubscriptionCosts(db.sql);
    const afterRows = await db.sql<{ event_id: string; sub_cost_usd: number }[]>`
      select event_id, sub_cost_usd::float8 as sub_cost_usd from events where event_id in ('cancel-hist-1', 'cancel-hist-2', 'cancel-post-1') order by event_id`;
    expect(afterRows.find((r) => r.event_id === "cancel-hist-2")!.sub_cost_usd).toBeCloseTo(
      beforeRows[1]!.sub_cost_usd,
      10,
    );
    expect(afterRows.find((r) => r.event_id === "cancel-post-1")!.sub_cost_usd).toBe(0);

    // Reprice after a restart on a different anchor. The stray event in
    // the unpaid gap stays at zero and the old paid week keeps its rate.
    await setSubscriptionCancelled(db.sql, "claude", item.source, null, "2024-12-17");
    await upsertSubscription(db.sql, {
      provider: "claude",
      source: item.source,
      plan: "max5",
      monthlyCostUsd: 100,
      billingDay: 17,
    });
    await recomputeSubscriptionCosts(db.sql);
    const restarted = await db.sql`
      select event_id, sub_cost_usd::float8 as sub_cost_usd from events where event_id in ('cancel-hist-1', 'cancel-hist-2', 'cancel-post-1') order by event_id`;
    expect([...restarted]).toEqual([...afterRows]);
  });

  test("an invoiced advance survives backdated seat edits and settles once, including credit-only lines", async () => {
    const { sql } = db;
    const holder = "Team";
    const provider = "claude";
    await addHolder(sql, { name: holder });
    const seatsOnFirst = (seats: number) =>
      setHolderAllocation(sql, { holder, provider, seats, effectiveFrom: "2024-08-01" });
    const record = (amount: string) => cli(["holders", "advance", holder, provider, amount, "--month", "2024-08"]);
    const billing = (filter = provider) =>
      buildHolderMonthlyBilling(sql, { asOf: "2024-08-15", providers: [filter], subscriptions: [] });
    await setHolderAllocation(sql, { holder, provider, seats: 1, effectiveFrom: "2024-07-01" });
    expect((await record("200")).code).toBe(0);
    await seatsOnFirst(2);
    const [aug, jul] = await billing();
    expect(jul!.holders[0]).toMatchObject({ nextAdvanceUsd: 200, nextInvoiceUsd: 200 });
    expect(aug!.holders[0]).toMatchObject({
      startCostUsd: 200,
      proratedCostUsd: 400,
      adjustmentUsd: 200,
      nextInvoiceUsd: 600,
    });
    expect(aug!.holders[0]!.providers[0]).toMatchObject({ advanceRecorded: true, startSeats: 2 });
    expect((await billing("codex"))[0]!.holders).toEqual([]);
    await seatsOnFirst(0);
    expect((await billing())[0]!.holders[0]).toMatchObject({ proratedCostUsd: 0, nextInvoiceUsd: -200 });
    expect((await record("0")).code).toBe(0);
    await seatsOnFirst(1);
    expect((await billing())[0]!.holders[0]).toMatchObject({ startCostUsd: 0, nextInvoiceUsd: 400 });
    expect((await record("1.999")).code).toBe(2);
    expect((await record("auto")).code).toBe(0);
    expect((await billing())[0]!.holders[0]).toMatchObject({ startCostUsd: 200, nextInvoiceUsd: 200 });
  });

  test("a paid start overrides first activity and survives unrelated edits", async () => {
    const { sql } = db;
    const provider = "antigravity";
    const source = "short-window@example.com";
    const account = { provider, source, monthlyCostUsd: 200, billingDay: 7, plan: "ultra" };
    await upsertSubscription(sql, account);
    await sql`insert into quota_samples (provider, source, window_id, ts, used_pct, plan)
      values (${provider}, ${source}, 'five_hour', '2024-12-08T22:40Z', 10, 'ultra')`;
    const summary = async () =>
      (await listSubscriptions(sql, Date.now(), { includeEventStats: false })).find((s) => s.source === source)!;
    expect(await summary()).toMatchObject({ startsOn: "2024-12-08", startInferred: true });
    expect((await cli(["subscriptions", "set", provider, source, "--from", "2024-12-07"])).code).toBe(0);
    await upsertSubscription(sql, { provider, source, monthlyCostUsd: null, note: "updated" });
    const corrected = await summary();
    expect(corrected).toMatchObject({
      startsOn: "2024-12-07",
      startInferred: false,
      monthlyCostUsd: 200,
      billingDay: 7,
    });
    const holder = await addHolder(sql, { name: "Short window" });
    const opts = { holders: [holder], subscriptions: [corrected], nowMs: Date.parse("2024-12-10") };
    expect((await buildHolderOverview(sql, { ...opts, asOf: "2024-12-06" }))!.totalMonthlyCostUsd).toBe(0);
    expect((await buildHolderOverview(sql, { ...opts, asOf: "2024-12-07" }))!.totalMonthlyCostUsd).toBe(200);
    await expect(upsertSubscription(sql, { ...account, startsOn: "2024-02-30" })).rejects.toThrow("calendar date");
    await expect(upsertSubscription(sql, { ...account, startsOn: "2999-01-01" })).rejects.toThrow("future");
    await expect(setSubscriptionCancelled(sql, provider, source, new Date("2024-12-06"))).rejects.toThrow("precede");
  });

  test("a later tier upgrade cannot move a lapsed account's expiry or replace its final price", async () => {
    const { sql } = db;
    const provider = "claude";
    const source = "upgrade-after-expiry@example.com";
    await sql`insert into subscriptions (provider, source, plan, monthly_cost_usd, billing_day, updated_at, cancelled_at)
      values (${provider}, ${source}, 'pro', 18, 10, '2024-01-01', '2024-01-08')`;
    await sql`insert into quota_samples (provider, source, window_id, ts, used_pct, plan)
      values (${provider}, ${source}, 'seven_day', '2024-01-04T14:00Z', 60, 'pro'),
             (${provider}, ${source}, 'seven_day', '2024-01-15T08:00Z', 0, 'max20')`;
    const summary = async () => (await listSubscriptions(sql)).find((s) => s.source === source)!;
    expect((await summary()).endsAt).toBe("2024-01-10T00:00:00.000Z");
    await setSubscriptionCancelled(sql, provider, source, null, "2024-01-15");
    const sub = await summary();
    expect(sub.periods?.[0]).toMatchObject({ monthlyCostUsd: 18, billingDay: 10 });
    expect(sub.monthlyCostUsd).toBe(200);
    expect(sub.billingDay).toBe(15);
    await setSubscriptionCancelled(sql, provider, source, new Date("2024-01-18"));
    await deleteSubscription(sql, provider, source);
    // The old weekly samples must not make a reset look like a new purchase.
    expect(await summary()).toBeUndefined();
    await upsertSubscription(sql, { provider, source, monthlyCostUsd: 150 });
    const restored = await summary();
    expect(restored.periods).toHaveLength(3);
    expect(restored.startsOn).toBe(new Date().toISOString().slice(0, 10));
    expect(restored.periods?.[1]).toMatchObject({ endMs: Date.parse("2024-02-15"), monthlyCostUsd: 200 });
  });

  test("holder billing retains paid periods, gaps and prices across repeated resubscriptions", async () => {
    const { sql } = db;
    const provider = "antigravity";
    const source = "history@example.com";
    const account = { provider, source, monthlyCostUsd: 200, billingDay: 10, plan: "ultra" };
    await addHolder(sql, { name: "Remainder", isRemainder: true });
    await upsertSubscription(sql, { ...account, startsOn: "2024-01-06" });
    await setSubscriptionCancelled(sql, provider, source, new Date("2024-01-08T04:00Z"));
    await expect(setSubscriptionCancelled(sql, provider, source, null, "2024-01-09")).rejects.toThrow(
      "previous period",
    );
    expect((await listSubscriptions(sql)).find((s) => s.source === source)?.endsAt).toBe("2024-01-10T00:00:00.000Z");
    await expect(setSubscriptionCancelled(sql, provider, source, new Date("2024-01-17"))).rejects.toThrow("restart");
    await setSubscriptionCancelled(sql, provider, source, null, "2024-01-13");
    await upsertSubscription(sql, { ...account, monthlyCostUsd: 150, billingDay: 22 });
    await setSubscriptionCancelled(sql, provider, source, new Date("2024-01-17T12:00Z"));
    await setSubscriptionCancelled(sql, provider, source, null, "2024-02-01");
    await upsertSubscription(sql, { ...account, monthlyCostUsd: 175, billingDay: 1 });
    await expect(upsertSubscription(sql, { ...account, startsOn: "2024-01-17" })).rejects.toThrow("previous period");
    const opts = { providers: [provider], nowMs: Date.parse("2024-02-05") };
    const at = async (asOf: string) => (await buildHolderOverview(sql, { ...opts, asOf }))!.totalMonthlyCostUsd;
    expect(await at("2024-01-05")).toBe(0);
    expect(await at("2024-01-06")).toBe(200);
    expect(await at("2024-01-10")).toBe(0);
    expect(await at("2024-01-13")).toBe(150);
    expect(await at("2024-01-22")).toBe(0);
    expect(await at("2024-02-01")).toBe(175);
    const report = await buildHolderMonthReport(sql, { ...opts, month: "2024-01" });
    expect(report!.rows[0]).toMatchObject({ endSeats: 0, proratedMonthlyCostUsd: 69.35 });
    // A holder created before any fixed assignments still receives the remainder.
    const [feb, jan] = await buildHolderMonthlyBilling(sql, opts);
    expect(feb!.holders[0]!.startCostUsd).toBe(175);
    expect(jan!.holders[0]!.nextInvoiceUsd).toBe(244.35);
    await deleteSubscription(sql, provider, source);
    expect(await at("2024-01-06")).toBe(200);
    expect(await at("2024-01-10")).toBe(0);
    expect(await at("2024-02-05")).toBe(0);
  });

  test("a quota upgrade during an unpaid gap cannot move the expiry sent to the proxy", async () => {
    const { sql } = db;
    const source = "gap-upgrade@example.com";
    await sql`insert into subscriptions (provider, source, billing_day, updated_at, cancelled_at)
      values ('claude', ${source}, 10, '2024-01-01', '2024-02-08')`;
    await sql`insert into subscription_periods (provider, source, starts_on, ends_on, plan, monthly_cost_usd, billing_day)
      values ('claude', ${source}, '2024-01-01', '2024-01-10', 'pro', 20, 10),
             ('claude', ${source}, '2024-02-01', null, null, null, null)`;
    await sql`insert into quota_samples (provider, source, window_id, ts, used_pct, plan)
      values ('claude', ${source}, 'seven_day', '2024-01-02', 20, 'pro'),
             ('claude', ${source}, 'seven_day', '2024-01-15', 0, 'max20'),
             ('claude', ${source}, 'seven_day', '2024-02-01', 20, 'pro')`;
    const account = (await listSubscriptions(sql)).find((s) => s.source === source)!;
    expect(account.endsAt).toBe("2024-02-10T00:00:00.000Z");
    const fake = new FakeProxy();
    try {
      fake.credentials = [{ id: "gap", name: "gap.json", provider: "claude", email: source }];
      await syncSubscriptionEndDatesToProxy(sql, new ProxyClient(fake.url, fake.managementKey));
      expect(fake.credentialPatches).toEqual([{ name: "gap", subscription_ends_at: account.endsAt }]);
    } finally {
      await fake.stop();
    }
  });

  test("syncSubscriptionEndDatesToProxy patches by ID, preserves unmanaged credentials, clears failed uncancels via live credential state, and scopes onlyAccounts", async () => {
    const fake = new FakeProxy();
    try {
      const client = new ProxyClient(fake.url, fake.managementKey);
      const cancelledAt = new Date("2026-12-11T22:00:00.000Z");
      const wantIso = "2026-12-15T00:00:00.000Z";

      await upsertSubscription(db.sql, {
        provider: "claude",
        source: "edu.appdev@example.com",
        monthlyCostUsd: 200,
        billingDay: 15,
        plan: "max20",
      });
      await setSubscriptionCancelled(db.sql, "claude", "edu.appdev@example.com", cancelledAt);

      await upsertSubscription(db.sql, {
        provider: "claude",
        source: "other-cancelled@example.com",
        monthlyCostUsd: 200,
        billingDay: 18,
        plan: "max20",
      });
      await setSubscriptionCancelled(db.sql, "claude", "other-cancelled@example.com", cancelledAt);

      fake.credentials = [
        // Distinct ID vs basename filename: must patch by unique id ("sub/shared.json").
        { id: "sub/shared.json", name: "shared.json", provider: "claude", email: "edu.appdev@example.com" },
        { id: "other/shared.json", name: "shared.json", provider: "claude", email: "other-cancelled@example.com" },
        // Unmanaged credential with its own externally-set subscription_ends_at: must NOT be cleared.
        {
          id: "external.json",
          name: "external.json",
          provider: "claude",
          email: "unmanaged@example.com",
          subscription_ends_at: "2026-12-20T00:00:00.000Z",
        },
        {
          id: "config-key",
          name: "config-key",
          provider: "claude",
          email: "edu.appdev@example.com",
          runtime_only: true,
        },
      ];

      // 1. Targeted CLI sync (`onlyAccounts`) touches ONLY edu.appdev, never other-cancelled or unmanaged.
      const rOnly = await syncSubscriptionEndDatesToProxy(db.sql, client, {
        onlyAccounts: [{ provider: "claude", source: "edu.appdev@example.com" }],
      });
      expect(rOnly.errors).toEqual([]);
      expect(rOnly.checked).toBe(1);
      expect(rOnly.updated).toBe(1);
      expect(fake.credentialPatches).toEqual([{ name: "sub/shared.json", subscription_ends_at: wantIso }]);

      // 2. Full daemon sync patches other-cancelled and leaves unmanaged untouched.
      fake.credentials[0]!.subscription_ends_at = wantIso;
      const rFull = await syncSubscriptionEndDatesToProxy(db.sql, client);
      expect(rFull.errors).toEqual([]);
      expect(rFull.checked).toBe(2);
      expect(rFull.updated).toBe(1);
      expect(fake.credentialPatches[1]).toEqual({
        name: "other/shared.json",
        subscription_ends_at: "2026-12-18T00:00:00.000Z",
      });

      // 3. Uncancel in DB without historyAccounts and with fresh (empty) knownPushed (simulating restart after failed clear):
      //    live credential listing still reports subscription_ends_at, so daemon reliably clears it!
      await setSubscriptionCancelled(db.sql, "claude", "edu.appdev@example.com", null);
      fake.credentials[1]!.subscription_ends_at = "2026-12-18T00:00:00.000Z";
      const rClear = await syncSubscriptionEndDatesToProxy(db.sql, client);
      expect(rClear.errors).toEqual([]);
      expect(rClear.updated).toBe(1);
      expect(fake.credentialPatches[2]).toEqual({ name: "sub/shared.json", subscription_ends_at: null });

      // Once cleared on proxy, subsequent sync is a no-op.
      delete fake.credentials[0]!.subscription_ends_at;
      const rNoop = await syncSubscriptionEndDatesToProxy(db.sql, client);
      expect(rNoop.updated).toBe(0);
      expect(fake.credentialPatches).toHaveLength(3);
    } finally {
      await fake.stop();
    }
  });

  test("Codex Pro -> Pro 500 (promax) mid-cycle upgrade prorates Dec 4-19 against stored billing day, preserves prior early resets, and supersedes stale pre-upgrade overrides", async () => {
    expect(canonicalPlan("codex", "pro_max")).toBe("promax");
    expect(canonicalPlan("codex", "Pro500")).toBe("promax");
    expect(canonicalPlan("codex", "pro-lite")).toBe("prolite");
    expect(defaultPlanMonthlyCost("codex", "promax")).toBe(500);
    expect(defaultPlanMonthlyCost("codex", "pro_max")).toBe(500);
    expect(defaultPlanMonthlyCost("codex", "prolite")).toBe(100);
    expect(isPlanTierChange("pro", "promax", "codex")).toBe(true);
    expect(isPlanTierChange("promax", "pro_max", "codex")).toBe(false);

    await db.sql`truncate events, sessions, models, quota_samples, subscriptions, meta, model_prices, model_price_overrides restart identity cascade`;
    await db.sql`
      insert into model_prices (id, provider, mode, input_cost_per_token, output_cost_per_token, cache_read_input_token_cost, raw)
      values ('gpt-6.3-astra', 'openai', 'chat', 0.00001, 0.00001, 0.00001, '{}'::jsonb)
    `;

    // Stored pre-upgrade row saved on Nov 26 with plan='pro', cost=$200, billing_day=4.
    const savedAt = "2026-11-26T19:47:14.000Z";
    await db.sql`
      insert into subscriptions (provider, source, plan, monthly_cost_usd, billing_day, updated_at)
      values ('codex', 'codex-up@example.com', 'pro', 200, 4, ${savedAt}::timestamptz)
    `;

    // Quota history:
    //  - Oct 27 -> Dec 4: Pro ($200) with an early reset on Nov 12 (reset_at shifted 2 days early -> +2/7 bonus week)
    //  - Dec 4 -> Dec 19 06:51Z: Pro ($200), hits 100% before upgrade
    //  - Dec 19 07:13:58Z onward: Pro 500 ('promax', $500), fresh 7-day window ending Dec 26 07:01:29Z
    const novReset1 = Date.parse("2026-11-14T12:00:00.000Z");
    const novEarlyReset = Date.parse("2026-11-19T12:00:00.000Z"); // 2 days before novReset1 + 7d
    const decReset = Date.parse("2026-12-21T20:04:52.000Z");
    const promaxReset = Date.parse("2026-12-26T07:01:29.000Z");
    const upgradeTs = Date.parse("2026-12-19T07:13:58.000Z");

    const samples: [string, number, number, string][] = [
      ["2026-10-27T10:00:00.000Z", 10, Date.parse("2026-11-03T10:00:00.000Z"), "pro"],
      ["2026-11-10T12:00:00.000Z", 100, novReset1, "pro"],
      ["2026-11-12T12:00:00.000Z", 0, novEarlyReset, "pro"], // early reset (+2/7 wk bonus in Nov 4 -> Dec 4)
      ["2026-11-12T18:00:00.000Z", 20, novEarlyReset, "pro"],
      ["2026-12-05T10:00:00.000Z", 0, decReset, "pro"],
      ["2026-12-10T10:00:00.000Z", 50, decReset, "pro"],
      ["2026-12-19T06:51:52.000Z", 100, decReset, "pro"],
      ["2026-12-19T07:13:58.000Z", 0, promaxReset, "promax"],
      ["2026-12-19T12:00:00.000Z", 10, promaxReset, "promax"],
    ];
    for (const [ts, used, resetMs, plan] of samples) {
      await db.sql`
        insert into quota_samples (provider, source, window_id, ts, used_pct, reset_at, plan)
        values ('codex', 'codex-up@example.com', 'seven_day', ${ts}::timestamptz, ${used}, ${new Date(resetMs).toISOString()}::timestamptz, ${plan})
      `;
    }

    const usage = { input: 100_000, cacheRead: 0, cacheWrite: 0, answer: 0, reasoning: 0 };
    const codexHdr = (pct: number, resetMs: number) => ({
      "X-Codex-Primary-Used-Percent": [String(pct)],
      "X-Codex-Primary-Window-Minutes": ["10080"],
      "X-Codex-Primary-Reset-At": [String(Math.floor(resetMs / 1000))],
      "X-Codex-Active-Limit": ["premium"],
    });
    await insertEvents(db.sql, [
      // Nov 4 -> Dec 4 cycle: 20% quota burned (0% -> 20% after early reset)
      {
        ...normalizeRecord(
          usageRecord({
            kind: "codex",
            at: new Date("2026-11-12T15:00:00.000Z"),
            apiKey: KEY_ADA,
            model: "gpt-6.3-astra",
            source: "codex-up@example.com",
            usage,
            responseHeaders: codexHdr(20, novEarlyReset),
          }),
        )!,
        event_id: "codex-nov-1",
      },
      // Dec 4 -> Dec 19 partial Pro cycle: 50% -> 100%
      {
        ...normalizeRecord(
          usageRecord({
            kind: "codex",
            at: new Date("2026-12-15T10:00:00.000Z"),
            apiKey: KEY_ADA,
            model: "gpt-6.3-astra",
            source: "codex-up@example.com",
            usage,
            responseHeaders: codexHdr(100, decReset),
          }),
        )!,
        event_id: "codex-dec-pro-1",
      },
      // Dec 19+ Pro 500 cycle: 0% -> 10%
      {
        ...normalizeRecord(
          usageRecord({
            kind: "codex",
            at: new Date("2026-12-19T12:00:00.000Z"),
            apiKey: KEY_ADA,
            model: "gpt-6.3-astra",
            source: "codex-up@example.com",
            usage,
            responseHeaders: codexHdr(10, promaxReset),
          }),
        )!,
        event_id: "codex-dec-promax-1",
      },
    ]);

    const segs = extractTierSegments(
      samples.map(([ts, usedPct, resetAtMs, plan]) => ({ tsMs: Date.parse(ts), usedPct, resetAtMs, plan })),
      "codex",
    );
    expect(resolveEffectiveBillingDay("codex", null, null, segs)).toEqual({
      billingDay: null,
      inferredFromUpgrade: false,
    });
    expect(segs.map((s) => [s.plan, s.isUpgrade])).toEqual([
      ["pro", false],
      ["promax", true],
    ]);
    expect(resolveEffectivePlanOverride("pro", 200, Date.parse(savedAt), segs)).toEqual({
      explicitPlan: null,
      explicitMonthlyCost: null,
    });
    expect(resolveEffectivePlanOverride("promax", 450, upgradeTs + 60_000, segs)).toEqual({
      explicitPlan: "promax",
      explicitMonthlyCost: 450,
    });

    await recomputeSubscriptionCosts(db.sql);

    const listed = await listSubscriptions(db.sql, Date.parse("2026-12-19T14:00:00.000Z"));
    const acc = listed.find((a) => a.source === "codex-up@example.com")!;
    expect(acc.plan).toBe("promax");
    expect(acc.monthlyCostUsd).toBe(500);
    expect(acc.billingDay).toBe(4);
    expect(acc.billingDayInferred).toBe(false);
    expect(acc.currentCycle?.cycle.key).toBe("2026-12-04");
    expect(acc.currentCycle?.cycle.endMs).toBe(Date.UTC(2027, 0, 4));
    expect(acc.tierHistory).toEqual([
      {
        startMs: Date.parse("2026-10-27T10:00:00.000Z"),
        endMs: upgradeTs,
        plan: "pro",
        monthlyCostUsd: 200,
      },
      {
        startMs: upgradeTs,
        endMs: null,
        plan: "promax",
        monthlyCostUsd: 500,
      },
    ]);

    const evRows = await db.sql<{ event_id: string; quota_weeks: number; sub_cost_usd: number }[]>`
      select event_id, quota_weeks::float8 as quota_weeks, sub_cost_usd::float8 as sub_cost_usd
      from events order by event_id`;
    const byId = new Map(evRows.map((r) => [r.event_id, r]));

    // 1. Nov 4 -> Dec 4 (30 days + 2/7 early-reset bonus week): cost/wk = 200 / (32/7) = $43.75 (NOT $46.67!)
    const novEv = byId.get("codex-nov-1")!;
    expect(novEv.quota_weeks).toBeCloseTo(0.2, 6);
    expect(novEv.sub_cost_usd).toBeCloseTo(0.2 * (200 / (32 / 7)), 2);

    // 2. Dec 4 -> Dec 19 07:13:58Z partial Pro cycle (15.301d of 31d = $98.72, 15.301/7 = 2.186w supplied):
    //    cost/wk = $98.72 / 2.186 = $45.16 -> 0.5w = $22.58
    const decProEv = byId.get("codex-dec-pro-1")!;
    expect(decProEv.quota_weeks).toBeCloseTo(0.5, 6);
    expect(decProEv.sub_cost_usd).toBeCloseTo(0.5 * (200 / (31 / 7)), 1);

    // 3. Dec 19 -> Jan 4 at the Pro 500 rate for the Dec 4 cycle ($500 / (31/7) = $112.90/wk): 10% = $11.29
    const promaxEv = byId.get("codex-dec-promax-1")!;
    expect(promaxEv.quota_weeks).toBeCloseTo(0.1, 6);
    expect(promaxEv.sub_cost_usd).toBeCloseTo(0.1 * (500 / (31 / 7)), 2);

    // 4. The stale pre-upgrade pro/$200 override must not leak into the current listing.
    const current = (await listSubscriptions(db.sql, Date.parse("2026-12-19T14:02:00.000Z"))).find(
      (a) => a.source === "codex-up@example.com",
    )!;
    expect(current.plan).toBe("promax");
    expect(current.monthlyCostUsd).toBe(500);
    expect(current.billingDay).toBe(4);
    expect(current.billingDayInferred).toBe(false);
  });

  test("Codex upgrade on the last day keeps both rates in the original 30-day cycle", async () => {
    await db.sql`truncate events, sessions, models, quota_samples, subscriptions, meta restart identity cascade`;
    await db.sql`
      insert into subscriptions (provider, source, plan, monthly_cost_usd, billing_day, updated_at, cancelled_at)
      values ('codex', 'last-day', 'pro', 200, 4, '2026-11-01', '2026-12-03T18:00Z')
    `;
    await db.sql`
      insert into quota_samples (provider, source, window_id, ts, used_pct, reset_at, plan)
      values
        ('codex', 'last-day', 'seven_day', '2026-12-02T12:00Z', 90, '2026-12-08', 'pro'),
        ('codex', 'last-day', 'seven_day', '2026-12-03T12:00Z', 0, '2026-12-10T12:00Z', 'promax')
    `;
    // These events would both use December's 31-day denominator if priced
    // from the first sample and upgrade dates instead of the Nov 4 cycle.
    for (const [at, pct, reset] of [
      ["2026-12-02T18:00Z", 100, "2026-12-08"],
      ["2026-12-03T14:00Z", 10, "2026-12-10T12:00Z"],
    ] as const) {
      await insertEvents(db.sql, [
        {
          ...normalizeRecord(
            usageRecord({
              kind: "codex",
              at: new Date(at),
              apiKey: KEY_ADA,
              model: "gpt-6.3-astra",
              source: "last-day",
              usage: { input: 100_000, cacheRead: 0, cacheWrite: 0, answer: 0, reasoning: 0 },
              responseHeaders: {
                "X-Codex-Primary-Used-Percent": [String(pct)],
                "X-Codex-Primary-Window-Minutes": ["10080"],
                "X-Codex-Primary-Reset-At": [String(Date.parse(reset) / 1000)],
                "X-Codex-Active-Limit": ["premium"],
              },
            }),
          )!,
          event_id: at,
        },
      ]);
    }
    await recomputeSubscriptionCosts(db.sql);
    const costs = await db.sql<{ usd: number }[]>`
      select sub_cost_usd::float8 as usd from events order by event_id`;
    expect(costs[0]!.usd).toBeCloseTo((0.1 * 200 * 7) / 30, 3);
    expect(costs[1]!.usd).toBeCloseTo((0.1 * 500 * 7) / 30, 3);
    const [acc] = await listSubscriptions(db.sql, Date.parse("2026-12-03T19:00Z"));
    expect(acc!.endsAt).toBe("2026-12-04T00:00:00.000Z");
    expect(acc!.currentCycle?.costPerWeek).toBeCloseTo((500 * 7) / 30, 6);
  });

  test("listSubscriptions empty-cycle fallback honors a newer explicit plan override over older samples", async () => {
    await db.sql`truncate events, sessions, models, quota_samples, subscriptions, meta restart identity cascade`;

    // Historical November pro samples, no samples yet in December.
    await db.sql`
      insert into quota_samples (provider, source, window_id, ts, used_pct, reset_at, plan)
      values
        ('codex', 'idle-up@example.com', 'seven_day', '2026-11-10T10:00:00.000Z'::timestamptz, 25, '2026-11-17T10:00:00.000Z'::timestamptz, 'pro'),
        ('codex', 'idle-up@example.com', 'seven_day', '2026-11-20T10:00:00.000Z'::timestamptz, 50, '2026-11-27T10:00:00.000Z'::timestamptz, 'pro')
    `;
    await upsertSubscription(db.sql, {
      provider: "codex",
      source: "idle-up@example.com",
      plan: "promax",
      monthlyCostUsd: null,
      billingDay: 1,
    });
    await db.sql`
      update subscriptions
      set updated_at = '2026-12-05T10:00:00.000Z'::timestamptz
      where provider = 'codex' and source = 'idle-up@example.com'
    `;

    const listed = await listSubscriptions(db.sql, Date.parse("2026-12-15T10:00:00.000Z"));
    const acc = listed.find((a) => a.source === "idle-up@example.com")!;
    expect(acc.plan).toBe("promax");
    expect(acc.monthlyCostUsd).toBe(500);
  });
});
