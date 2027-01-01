import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { buildBoard, resetBoardCaches } from "../board.ts";
import { hashApiKey, insertEvents, normalizeRecord } from "../ingest.ts";
import { buildPersonDetail } from "../person.ts";
import { buildPoolStatuses } from "../pools.ts";
import { ensureRollupsFresh } from "../rollups.ts";
import {
  buildDrainCurve,
  buildSubscriptionPlans,
  extractBoardSubscriptionOps,
  planProviderSubscriptions,
} from "../subscription-plan.ts";
import {
  type AttrEvent,
  attributeAccountEvents,
  buildWeightSchedule,
  collectQuotaChunks,
  fitModelWeights,
  type QuotaPoint,
  recomputeSubscriptionCosts,
  SubscriptionSyncEngine,
  upsertSubscription,
} from "../subscriptions.ts";
import { usageRecord } from "../synthetic.ts";
import {
  activeUsageMultiplierAt,
  averageUsageMultiplierOver,
  endingUsagePromosFor,
  loadUsageMultipliers,
  type UsageMultiplierWindow,
  usageMultiplierAt,
  usageMultiplierFnFor,
} from "../usage-multipliers.ts";
import { assertBoard, assertPersonDetail } from "./contract.ts";
import { createTestDb, SETUP_TIMEOUT, type TestDb } from "./pg.ts";

const HOUR = 3_600_000;
const DAY = 86_400_000;
const PROMO_START = Date.parse("2026-12-21T19:00:00Z");
const PROMO_END = Date.parse("2027-01-04T00:00:00Z");

describe("usage-multipliers helpers", () => {
  const windows: UsageMultiplierWindow[] = [
    {
      id: 1,
      provider: "claude",
      multiplier: 2,
      startsAtMs: PROMO_START,
      endsAtMs: PROMO_END,
      note: "Anthropic Holiday 2x usage promotion",
    },
    {
      id: 2,
      provider: "claude",
      multiplier: 3,
      startsAtMs: Date.parse("2026-12-25T00:00:00Z"),
      endsAtMs: Date.parse("2026-12-26T00:00:00Z"),
      note: "Christmas 3x boost",
    },
  ];

  test("resolves half-open [startsAt, endsAt) boundaries, overlaps, and provider matching", () => {
    expect(usageMultiplierAt(windows, "claude", PROMO_START - 1)).toBe(1);
    expect(usageMultiplierAt(windows, "claude", PROMO_START)).toBe(2);
    expect(usageMultiplierAt(windows, "CLAUDE", PROMO_START + HOUR)).toBe(2);
    expect(usageMultiplierAt(windows, "claude", Date.parse("2026-12-25T12:00:00Z"))).toBe(3);
    expect(usageMultiplierAt(windows, "claude", Date.parse("2026-12-26T00:00:00Z"))).toBe(2);
    expect(usageMultiplierAt(windows, "claude", PROMO_END - 1)).toBe(2);
    expect(usageMultiplierAt(windows, "claude", PROMO_END)).toBe(1);
    expect(usageMultiplierAt(windows, "codex", PROMO_START + HOUR)).toBe(1);

    const fn = usageMultiplierFnFor(windows, "Claude");
    expect(fn(PROMO_START - 1)).toBe(1);
    expect(fn(PROMO_START)).toBe(2);
    expect(fn(Date.parse("2026-12-25T00:00:00Z"))).toBe(3);
    expect(fn(PROMO_END)).toBe(1);
  });

  test("activeUsageMultiplierAt returns null outside promo or at 1x", () => {
    expect(activeUsageMultiplierAt(windows, "claude", PROMO_START - 1)).toBeNull();
    expect(activeUsageMultiplierAt(windows, "codex", PROMO_START + HOUR)).toBeNull();
    expect(activeUsageMultiplierAt(windows, "claude", PROMO_START + HOUR)).toEqual({
      multiplier: 2,
      startsAt: "2026-12-21T19:00:00.000Z",
      endsAt: "2027-01-04T00:00:00.000Z",
      note: "Anthropic Holiday 2x usage promotion",
    });
  });

  test("averageUsageMultiplierOver computes exact time-weighted averages across boundaries", () => {
    expect(averageUsageMultiplierOver(windows, "claude", PROMO_START - 6 * HOUR, PROMO_START)).toBe(1);
    expect(averageUsageMultiplierOver(windows, "claude", PROMO_START, PROMO_START + 6 * HOUR)).toBe(2);
    // 6h at 1x + 6h at 2x = 1.5x
    expect(averageUsageMultiplierOver(windows, "claude", PROMO_START - 6 * HOUR, PROMO_START + 6 * HOUR)).toBeCloseTo(
      1.5,
      9,
    );
    // 6h at 2x + 6h at 1x around promo end = 1.5x
    expect(averageUsageMultiplierOver(windows, "claude", PROMO_END - 6 * HOUR, PROMO_END + 6 * HOUR)).toBeCloseTo(
      1.5,
      9,
    );
    // 12h at 2x + 24h at 3x + 12h at 2x = 2.5x
    expect(
      averageUsageMultiplierOver(
        windows,
        "claude",
        Date.parse("2026-12-24T12:00:00Z"),
        Date.parse("2026-12-26T12:00:00Z"),
      ),
    ).toBeCloseTo(2.5, 9);
  });

  test("endingUsagePromosFor returns upcoming multiplier step-downs and ignores seamless extensions", () => {
    // Christmas 3x drops to 2x on Dec 26 00:00Z; holiday 2x drops to 1x on Jan 4 00:00Z.
    const both = endingUsagePromosFor(windows, "claude", Date.parse("2026-12-25T12:00:00Z"), PROMO_END + DAY);
    expect(both).toEqual([
      {
        multiplier: 3,
        afterMultiplier: 2,
        startsAtMs: Date.parse("2026-12-25T00:00:00Z"),
        endsAtMs: Date.parse("2026-12-26T00:00:00Z"),
        note: "Christmas 3x boost",
      },
      {
        multiplier: 2,
        afterMultiplier: 1,
        startsAtMs: PROMO_START,
        endsAtMs: PROMO_END,
        note: "Anthropic Holiday 2x usage promotion",
      },
    ]);

    // Horizon excludes cutoffs after horizonEndMs or at/before nowMs.
    expect(endingUsagePromosFor(windows, "claude", PROMO_END, PROMO_END + 7 * DAY)).toEqual([]);
    expect(endingUsagePromosFor(windows, "claude", Date.parse("2026-12-26T00:00:00Z"), PROMO_END - HOUR)).toEqual([]);
    expect(endingUsagePromosFor(windows, "codex", PROMO_START, PROMO_END + DAY)).toEqual([]);

    // Seamlessly extended 2x promo has no cliff at the first window's end — only at the extended end.
    const extended: UsageMultiplierWindow[] = [
      { id: 1, provider: "claude", multiplier: 2, startsAtMs: PROMO_START, endsAtMs: PROMO_END, note: "Initial" },
      {
        id: 2,
        provider: "claude",
        multiplier: 2,
        startsAtMs: PROMO_END,
        endsAtMs: PROMO_END + 3 * DAY,
        note: "Extended",
      },
    ];
    const cutoffs = endingUsagePromosFor(extended, "claude", PROMO_END - 2 * DAY, PROMO_END + 7 * DAY);
    expect(cutoffs).toHaveLength(1);
    expect(cutoffs[0]!.endsAtMs).toBe(PROMO_END + 3 * DAY);
    expect(cutoffs[0]!.note).toBe("Extended");
  });
});

describe("multiplier-aware weight fitting, attribution, and burn sprints", () => {
  const promoWindow: UsageMultiplierWindow[] = [
    {
      id: 1,
      provider: "claude",
      multiplier: 2,
      startsAtMs: PROMO_START,
      endsAtMs: PROMO_END,
      note: "2x holiday promo",
    },
  ];
  const claudeMultAt = usageMultiplierFnFor(promoWindow, "claude");

  test("weight fitting recovers exact 1x baselineRate and relative model weights across 1x -> 2x -> 1x and straddling chunks", () => {
    // True 1x rates: opus = 1/3600 qw/$ (~$3600/wk), fable = 2/3600 qw/$ (~$1800/wk, 2x heavier per API $).
    // During 2x promo, each API $ consumes HALF as much quota.
    const trueRate = (model: string, tsMs: number) =>
      (model === "claude-fable" ? 2 / 3600 : 1 / 3600) / claudeMultAt(tsMs);

    const events: AttrEvent[] = [];
    const samples: QuotaPoint[] = [];
    let id = 0;

    // Generate chunks across 4 periods: before promo, straddling start, inside promo, after promo.
    const starts = [
      PROMO_START - 4 * DAY,
      PROMO_START - 2 * DAY,
      PROMO_START - 30 * 60_000, // chunk straddling promo start!
      PROMO_START + 2 * DAY,
      PROMO_START + 5 * DAY,
      PROMO_START + 9 * DAY,
      PROMO_END - 30 * 60_000, // chunk straddling promo end!
      PROMO_END + 2 * DAY,
    ];

    for (let w = 0; w < starts.length; w++) {
      const baseT = starts[w]!;
      const resetAt = baseT + 6 * DAY;
      let pct = 0;
      samples.push({ tsMs: baseT, usedPct: 0, resetAtMs: resetAt, plan: "max20" });
      for (let c = 0; c < 4; c++) {
        const t1 = baseT + (c * 2 + 1) * 20 * 60_000;
        const t2 = baseT + (c * 2 + 2) * 20 * 60_000;
        // Alternate model mixes across chunks (pure opus, pure fable, mixed) so NNLS identifies both cleanly.
        const opusMult = claudeMultAt(t1);
        const fableMult = claudeMultAt(t2);
        const opusBase = c === 0 ? 180 : c === 1 ? 0 : c === 2 ? 140 : 40;
        const fableBase = c === 0 ? 0 : c === 1 ? 90 : c === 2 ? 20 : 70;
        const opusUsd = opusBase * opusMult;
        const fableUsd = fableBase * fableMult;
        const dqPct = (opusUsd * trueRate("claude-opus", t1) + fableUsd * trueRate("claude-fable", t2)) * 100;
        pct += dqPct;
        events.push(
          {
            eventId: `ev-${id++}`,
            tsMs: t1,
            model: "claude-opus",
            apiCostUsd: opusUsd,
            totalTokens: Math.round(opusUsd * 10_000),
            failed: false,
            quotaUsedPct: null,
            quotaResetAtMs: resetAt,
          },
          {
            eventId: `ev-${id++}`,
            tsMs: t2,
            model: "claude-fable",
            apiCostUsd: fableUsd,
            totalTokens: Math.round(fableUsd * 10_000),
            failed: false,
            quotaUsedPct: pct,
            quotaResetAtMs: resetAt,
          },
        );
      }
    }

    const chunks = collectQuotaChunks(events, samples, { usageMultiplierAt: claudeMultAt });
    expect(chunks.length).toBeGreaterThanOrEqual(20);

    const fitted = fitModelWeights(chunks);
    const opusW = fitted.multipliers.get("claude-opus")!;
    const fableW = fitted.multipliers.get("claude-fable")!;
    expect(fableW / opusW).toBeCloseTo(2.0, 1);
    expect(fitted.baselineRate * opusW).toBeCloseTo(1 / 3600, 4);
    expect(fitted.baselineRate * fableW).toBeCloseTo(2 / 3600, 4);

    // Rolling weekly epoch schedule stays rock-solid across the entire promo lifecycle.
    const schedule = buildWeightSchedule(chunks);
    for (const w of schedule.byEpoch.values()) {
      expect(w.multipliers.get("claude-fable")! / w.multipliers.get("claude-opus")!).toBeCloseTo(2.0, 1);
      expect(w.baselineRate * w.multipliers.get("claude-opus")!).toBeCloseTo(1 / 3600, 4);
    }

    // Contrast: without usageMultiplierAt, the naive fit's baseline rate gets severely dragged down during 2x.
    const naiveFitted = fitModelWeights(collectQuotaChunks(events, samples));
    expect(naiveFitted.baselineRate * naiveFitted.multipliers.get("claude-opus")!).toBeLessThan(0.8 / 3600);
  });

  test("splits boundary-straddling ticks 2:1 (1x vs 2x) and scales open trailing estimates", () => {
    const resetAt = PROMO_START + 5 * DAY;
    const weights = {
      multipliers: new Map([["claude-opus", 1]]),
      baselineRate: 1 / 3600,
      tokenMultipliers: new Map(),
      tokenBaselineRate: 0,
    };

    const events: AttrEvent[] = [
      // Anchor at 0%
      {
        eventId: "anchor",
        tsMs: PROMO_START - 10 * 60_000,
        model: "claude-opus",
        apiCostUsd: 0,
        totalTokens: 0,
        failed: false,
        quotaUsedPct: 0,
        quotaResetAtMs: resetAt,
      },
      // Equal $36 API cost just BEFORE promo (1x) and just AFTER promo (2x) inside one 5% tick
      {
        eventId: "before-promo",
        tsMs: PROMO_START - 60_000,
        model: "claude-opus",
        apiCostUsd: 36,
        totalTokens: 100_000,
        failed: false,
        quotaUsedPct: null,
        quotaResetAtMs: resetAt,
      },
      {
        eventId: "after-promo",
        tsMs: PROMO_START + 60_000,
        model: "claude-opus",
        apiCostUsd: 36,
        totalTokens: 100_000,
        failed: false,
        quotaUsedPct: 5,
        quotaResetAtMs: resetAt,
      },
      // Open trailing event inside 2x promo ($36 API -> 36 / 2 / 3600 = 0.005 qw, NOT 0.01)
      {
        eventId: "trailing-promo",
        tsMs: PROMO_START + 5 * 60_000,
        model: "claude-opus",
        apiCostUsd: 36,
        totalTokens: 100_000,
        failed: false,
        quotaUsedPct: null,
        quotaResetAtMs: resetAt,
      },
    ];

    const res = attributeAccountEvents(events, [], {
      weights,
      usageMultiplierAt: claudeMultAt,
      costPerWeekAt: () => 45,
    });

    const beforeQ = res.get("before-promo")!.quotaWeeks!;
    const afterQ = res.get("after-promo")!.quotaWeeks!;
    // Exact conservation of the 5% tick, split 2/3 (1x) and 1/3 (2x).
    expect(beforeQ + afterQ).toBeCloseTo(0.05, 8);
    expect(beforeQ).toBeCloseTo(0.05 * (2 / 3), 8);
    expect(afterQ).toBeCloseTo(0.05 * (1 / 3), 8);

    // Trailing estimate during 2x promo predicts half quota per API dollar.
    expect(res.get("trailing-promo")!.quotaWeeks).toBeCloseTo(0.005, 8);
    expect(res.get("trailing-promo")!.subCostUsd).toBeCloseTo(0.005 * 45, 8);

    // Right after promo ends, trailing estimate snaps immediately back to 1x (capped at 0.0099 with headers).
    const postRes = attributeAccountEvents(
      [
        { ...events[0]!, tsMs: PROMO_END - 5 * 60_000, quotaResetAtMs: PROMO_END + 5 * DAY },
        {
          ...events[3]!,
          eventId: "trailing-post",
          tsMs: PROMO_END + 60_000,
          apiCostUsd: 18,
          quotaResetAtMs: PROMO_END + 5 * DAY,
        },
      ],
      [],
      { weights, usageMultiplierAt: claudeMultAt, costPerWeekAt: () => 45 },
    );
    expect(postRes.get("trailing-post")!.quotaWeeks).toBeCloseTo(18 / 3600, 8);
  });

  test("burn sprints scale token targets by each sprint window's average usage multiplier", () => {
    const baseTokensPerQuotaWeek = 1_000_000_000;
    const drainCurve = buildDrainCurve(new Array(24 * 7).fill(1.5), 7, baseTokensPerQuotaWeek);

    // Account with 100% remaining expiring inside promo (Dec 28), straddling promo end (Jan 4 12:00Z), and post-promo (Jan 10).
    const planDuring = planProviderSubscriptions(
      "claude",
      [
        {
          provider: "claude",
          source: "promo-slot",
          plan: "max20",
          monthlyCostUsd: 200,
          billingDay: 28,
          billingDayInferred: false,
          upgradeTimeOfDayMs: null,
          cancelledAtMs: Date.parse("2026-12-22T00:00:00Z"),
          endsAtMs: Date.parse("2026-12-28T00:00:00Z"),
          resetAnchorMs: Date.parse("2026-12-27T12:00:00Z"),
          latestUsedPct: 0,
          latestSampleMs: Date.parse("2026-12-27T12:00:00Z"),
        },
      ],
      drainCurve,
      { nowMs: Date.parse("2026-12-27T12:00:00Z"), horizonDays: 14, usageMultipliers: promoWindow },
    );
    expect(planDuring.drainCurve.tokensPerQuotaWeek).toBeCloseTo(2_000_000_000, 0);
    const duringSprint = planDuring.burnSprints.find((b) => b.source === "promo-slot")!;
    expect(duringSprint.requiredTokens).toBe(2_000_000_000);

    // Sprint from Jan 3 00:00Z to Jan 5 00:00Z: 24h at 2x + 24h at 1x => 1.5x average -> 1.5B tokens!
    const planStraddle = planProviderSubscriptions(
      "claude",
      [
        {
          provider: "claude",
          source: "straddle-slot",
          plan: "max20",
          monthlyCostUsd: 200,
          billingDay: 5,
          billingDayInferred: false,
          upgradeTimeOfDayMs: null,
          cancelledAtMs: Date.parse("2026-12-22T00:00:00Z"),
          endsAtMs: Date.parse("2027-01-05T00:00:00Z"),
          resetAnchorMs: Date.parse("2027-01-03T00:00:00Z"),
          latestUsedPct: 0,
          latestSampleMs: Date.parse("2027-01-03T00:00:00Z"),
        },
      ],
      drainCurve,
      { nowMs: Date.parse("2027-01-03T00:00:00Z"), horizonDays: 14, usageMultipliers: promoWindow },
    );
    const straddleSprint = planStraddle.burnSprints.find(
      (b) => b.source === "straddle-slot" && b.kind === "expiry-cliff",
    )!;
    expect(straddleSprint.requiredTokens).toBe(1_500_000_000);
    const straddlePromo = planStraddle.burnSprints.find((b) => b.kind === "promo-end")!;
    expect(straddlePromo).toBeDefined();
    expect(straddlePromo.endMs).toBe(PROMO_END);
    expect(straddlePromo.promoMultiplier).toBe(2);
    expect(straddlePromo.requiredTokens).toBe(2_000_000_000);

    // Post-promo sprint (Jan 9 12:00Z -> Jan 10 00:00Z): 1x -> 1B tokens!
    const planAfter = planProviderSubscriptions(
      "claude",
      [
        {
          provider: "claude",
          source: "after-slot",
          plan: "max20",
          monthlyCostUsd: 200,
          billingDay: 10,
          billingDayInferred: false,
          upgradeTimeOfDayMs: null,
          cancelledAtMs: Date.parse("2026-12-22T00:00:00Z"),
          endsAtMs: Date.parse("2027-01-10T00:00:00Z"),
          resetAnchorMs: Date.parse("2027-01-09T12:00:00Z"),
          latestUsedPct: 0,
          latestSampleMs: Date.parse("2027-01-09T12:00:00Z"),
        },
      ],
      drainCurve,
      { nowMs: Date.parse("2027-01-09T12:00:00Z"), horizonDays: 14, usageMultipliers: promoWindow },
    );
    expect(planAfter.drainCurve.tokensPerQuotaWeek).toBeCloseTo(1_000_000_000, 0);
    const afterSprint = planAfter.burnSprints.find((b) => b.source === "after-slot")!;
    expect(afterSprint.requiredTokens).toBe(1_000_000_000);
  });

  test("emits pool-wide promo-end burn sprint with required %/h, tokens, refills, and 50% promo loss value", () => {
    const nowMs = Date.parse("2027-01-01T20:00:00Z"); // 52h before Jan 4 00:00Z
    const baseTokensPerQuotaWeek = 3_000_000_000; // 6B at 2x
    const drainCurve = buildDrainCurve(new Array(24 * 7).fill(3.5), 7, baseTokensPerQuotaWeek);

    const accounts = [
      // 65% left now, resets after promo
      {
        provider: "claude",
        source: "slot-1@example.com",
        plan: "max20",
        monthlyCostUsd: 200,
        billingDay: 15,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: null,
        endsAtMs: null,
        resetAnchorMs: Date.parse("2027-01-05T12:00:00Z"),
        latestUsedPct: 35,
        latestSampleMs: nowMs,
        currentBurnPctPerHour: 4.2,
      },
      // 30% left now, resets Jan 2 18:00Z (+100% refill before promo end) => 130% total
      {
        provider: "claude",
        source: "slot-2@example.com",
        plan: "max20",
        monthlyCostUsd: 200,
        billingDay: 15,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: null,
        endsAtMs: null,
        resetAnchorMs: Date.parse("2027-01-02T18:00:00Z"),
        latestUsedPct: 70,
        latestSampleMs: nowMs,
        currentBurnPctPerHour: 4.2,
      },
      // 0% left now, resets Jan 3 06:00Z (+100% refill before promo end) => 100% total
      {
        provider: "claude",
        source: "slot-3@example.com",
        plan: "max20",
        monthlyCostUsd: 200,
        billingDay: 15,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: null,
        endsAtMs: null,
        resetAnchorMs: Date.parse("2027-01-03T06:00:00Z"),
        latestUsedPct: 100,
        latestSampleMs: nowMs,
        currentBurnPctPerHour: 4.2,
      },
      // Max5 account (weight 0.5): 60% own remaining = 30% pool remaining, resets after promo
      {
        provider: "claude",
        source: "slot-4@example.com",
        plan: "max5",
        monthlyCostUsd: 100,
        billingDay: 15,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: null,
        endsAtMs: null,
        resetAnchorMs: Date.parse("2027-01-06T00:00:00Z"),
        latestUsedPct: 40,
        latestSampleMs: nowMs,
        currentBurnPctPerHour: 8.4, // 4.2 pool %/h / 0.5 weight
      },
    ];

    const plan = planProviderSubscriptions("claude", accounts, drainCurve, {
      nowMs,
      horizonDays: 14,
      usageMultipliers: promoWindow,
    });
    const promoSprint = plan.burnSprints.find((b) => b.kind === "promo-end")!;
    expect(promoSprint).toBeDefined();
    expect(promoSprint.source).toBe("All 4 accounts");
    expect(promoSprint.promoMultiplier).toBe(2);
    expect(promoSprint.startMs).toBe(nowMs);
    expect(promoSprint.endMs).toBe(PROMO_END);
    expect(promoSprint.runwayHours).toBe(52);
    // 65 + 130 + 100 + 30 = 325% of a standard weekly quota
    expect(promoSprint.quotaPct).toBe(325);
    // 325 / 52 = 6.25 -> 6.3%/h
    expect(promoSprint.requiredPctPerHour).toBe(6.3);
    expect(promoSprint.normalPctPerHour).toBe(4.2);
    expect(promoSprint.paceMultiplier).toBe(1.5);
    // Expected normal = 4.2 * 52 = 218.4%, backlog = 106.6%
    expect(promoSprint.expectedNormalPct).toBe(218);
    expect(promoSprint.backlogPct).toBe(107);
    // Tokens at 2x = 6B per 100% => 3.25 * 6B = 19.5B total
    expect(promoSprint.requiredTokens).toBe(19_500_000_000);
    // At-risk USD: 106.6% * $46/wk * 50% promo loss ≈ $24.52
    expect(promoSprint.atRiskUsd).toBeGreaterThan(24);
    expect(promoSprint.atRiskUsd).toBeLessThan(25.5);
    expect(promoSprint.lostPct).toBe(0);
    expect(promoSprint.lostUsd).toBe(0);

    // Projects cleanly onto Board with activeNow = true and promoMultiplier = 2.
    const ops = extractBoardSubscriptionOps([plan], nowMs);
    const alert = ops.burnSprints.find((b) => b.kind === "promo-end")!;
    expect(alert).toBeDefined();
    expect(alert.activeNow).toBe(true);
    expect(alert.promoMultiplier).toBe(2);
    expect(alert.account).toBe("All 4 accounts");
    expect(alert.requiredPctPerHour).toBe(6.3);
  });

  test("promo-end sprint starts at the next refill when pool is currently empty, and reports on-pace when burn suffices", () => {
    const nowMs = Date.parse("2027-01-01T20:00:00Z"); // 52h before Jan 4 00:00Z
    const refillMs = Date.parse("2027-01-03T12:00:00Z"); // 12h before promo ends
    const drainCurve = buildDrainCurve(new Array(24 * 7).fill(3.5), 7, 3_000_000_000);

    // 1. Currently empty pool with one upcoming refill -> upcoming sprint starting at refillMs (12h runway, 8.3%/h).
    const emptyNowPlan = planProviderSubscriptions(
      "claude",
      [
        {
          provider: "claude",
          source: "empty-1@example.com",
          plan: "max20",
          monthlyCostUsd: 200,
          billingDay: 15,
          billingDayInferred: false,
          upgradeTimeOfDayMs: null,
          cancelledAtMs: null,
          endsAtMs: null,
          resetAnchorMs: refillMs,
          latestUsedPct: 100,
          latestSampleMs: nowMs,
          currentBurnPctPerHour: 3.5,
        },
      ],
      drainCurve,
      { nowMs, horizonDays: 14, usageMultipliers: promoWindow },
    );
    const upcoming = emptyNowPlan.burnSprints.find((b) => b.kind === "promo-end")!;
    expect(upcoming).toBeDefined();
    expect(upcoming.startMs).toBe(refillMs);
    expect(upcoming.runwayHours).toBe(12);
    expect(upcoming.quotaPct).toBe(100);
    expect(upcoming.requiredPctPerHour).toBe(8.3);
    const opsUpcoming = extractBoardSubscriptionOps([emptyNowPlan], nowMs);
    expect(opsUpcoming.burnSprints.find((b) => b.kind === "promo-end")!.activeNow).toBe(false);

    // 2. Pool with quota remaining, already burning fast enough -> still shown with backlogPct 0 and atRiskUsd 0.
    const onPacePlan = planProviderSubscriptions(
      "claude",
      [
        {
          provider: "claude",
          source: "fast-1@example.com",
          plan: "max20",
          monthlyCostUsd: 200,
          billingDay: 15,
          billingDayInferred: false,
          upgradeTimeOfDayMs: null,
          cancelledAtMs: null,
          endsAtMs: null,
          resetAnchorMs: Date.parse("2027-01-06T00:00:00Z"),
          latestUsedPct: 20, // 80% remaining over 52h => 1.5%/h needed
          latestSampleMs: nowMs,
          currentBurnPctPerHour: 5.0,
        },
      ],
      drainCurve,
      { nowMs, horizonDays: 14, usageMultipliers: promoWindow },
    );
    const onPace = onPacePlan.burnSprints.find((b) => b.kind === "promo-end")!;
    expect(onPace).toBeDefined();
    expect(onPace.requiredPctPerHour).toBe(1.5);
    expect(onPace.backlogPct).toBe(0);
    expect(onPace.atRiskUsd).toBe(0);
    expect(onPace.note).toContain("on pace");

    // 3. Already drained (<5% left and no refills before promo end) -> omitted.
    const drainedPlan = planProviderSubscriptions(
      "claude",
      [
        {
          provider: "claude",
          source: "done-1@example.com",
          plan: "max20",
          monthlyCostUsd: 200,
          billingDay: 15,
          billingDayInferred: false,
          upgradeTimeOfDayMs: null,
          cancelledAtMs: null,
          endsAtMs: null,
          resetAnchorMs: Date.parse("2027-01-06T00:00:00Z"),
          latestUsedPct: 98,
          latestSampleMs: nowMs,
          currentBurnPctPerHour: 5.0,
        },
      ],
      drainCurve,
      { nowMs, horizonDays: 14, usageMultipliers: promoWindow },
    );
    expect(drainedPlan.burnSprints.find((b) => b.kind === "promo-end")).toBeUndefined();
  });
});

describe("usage_multipliers Postgres integration", () => {
  let db: TestDb;
  const KEY_ADA = "sk-test-um-ada";

  beforeAll(async () => {
    db = await createTestDb("usage_multipliers");
    await db.sql`insert into people (id, name) values ('ada', 'Ada Lovelace')`;
    await db.sql`insert into api_keys (key_hash, person_id) values (${hashApiKey(KEY_ADA)}, 'ada')`;
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await db?.close();
  });

  test("migration 019 seeds Anthropic Holiday 2x window and usage_multiplier_at matches boundaries", async () => {
    const windows = await loadUsageMultipliers(db.sql);
    const seeded = windows.find((w) => w.provider === "claude");
    expect(seeded).toBeDefined();
    expect(seeded!.multiplier).toBe(2);
    expect(new Date(seeded!.startsAtMs).toISOString()).toBe("2026-12-21T19:00:00.000Z");
    expect(new Date(seeded!.endsAtMs!).toISOString()).toBe("2027-01-04T00:00:00.000Z");

    const checks = await db.sql<{ m: number }[]>`
      select usage_multiplier_at(p, ts::timestamptz) as m
      from (values
        (1, 'claude', '2026-12-21T18:59:59Z'),
        (2, 'claude', '2026-12-21T19:00:00Z'),
        (3, 'Claude', '2027-01-03T23:59:59Z'),
        (4, 'claude', '2027-01-04T00:00:00Z'),
        (5, 'codex',  '2026-12-25T12:00:00Z')
      ) as t(ord, p, ts)
      order by ord`;
    expect(checks.map((r) => r.m)).toEqual([1, 2, 2, 1, 1]);
  });

  test("Board, PersonDetail, pools, rollups, events_v, triggers, and burn sprints report both with-promo and 1x baseline metrics", async () => {
    await db.sql`truncate events, sessions, models, quota_samples, subscriptions, meta, model_prices, model_price_overrides restart identity cascade`;

    // Price both models at $10/M input tokens so 1M input = $10 API list cost.
    await db.sql`
      insert into model_prices (id, provider, mode, input_cost_per_token, output_cost_per_token, cache_read_input_token_cost, raw)
      values
        ('claude-opus-5-5', 'anthropic', 'chat', 0.00001, 0.00001, 0.00001, '{}'::jsonb),
        ('gpt-6.2-astra', 'openai', 'chat', 0.00001, 0.00001, 0.00001, '{}'::jsonb)
    `;

    // Configure $200/mo subscriptions for a 31-day December cycle (cost/wk = 200 * 7 / 31 = $45.16129...).
    await upsertSubscription(db.sql, {
      provider: "claude",
      source: "claude-a@example.com",
      monthlyCostUsd: 200,
      billingDay: 1,
      plan: "max20",
    });
    await upsertSubscription(db.sql, {
      provider: "codex",
      source: "codex-a@example.com",
      monthlyCostUsd: 200,
      billingDay: 1,
      plan: "pro",
    });

    const cpw = (200 * 7) / 31;
    const claudeReset = Date.parse("2026-12-27T00:00:00Z");
    const codexReset = Date.parse("2026-12-27T00:00:00Z");

    const claudeHdr = (frac: number) => ({
      "Anthropic-Ratelimit-Unified-7d-Utilization": [String(frac)],
      "Anthropic-Ratelimit-Unified-7d-Reset": [String(Math.floor(claudeReset / 1000))],
    });
    const codexHdr = (pct: number) => ({
      "X-Codex-Primary-Used-Percent": [String(pct)],
      "X-Codex-Primary-Window-Minutes": ["10080"],
      "X-Codex-Primary-Reset-At": [String(Math.floor(codexReset / 1000))],
      "X-Codex-Active-Limit": ["premium"],
    });
    const tokensForUsd = (usd: number) => ({
      input: Math.round(usd * 100_000),
      cacheRead: 0,
      cacheWrite: 0,
      answer: 0,
      reasoning: 0,
    });

    // Claude:
    //  - 18:00Z (1x): anchor at 0%, then 18:05Z burns 10% (0.1 qw) with $180 API list cost.
    //  - 20:05Z (2x): burns 10% (0.1 qw) with $360 API list cost (2x API value for the same 10% quota!).
    // Codex:
    //  - 20:00Z (1x): anchor at 0%, then 20:05Z burns 10% (0.1 qw) with $90 API list cost.
    await insertEvents(db.sql, [
      {
        ...normalizeRecord(
          usageRecord({
            kind: "claude",
            at: new Date("2026-12-21T18:00:00Z"),
            apiKey: KEY_ADA,
            model: "claude-opus-5-5",
            source: "claude-a@example.com",
            usage: tokensForUsd(0),
            responseHeaders: claudeHdr(0.0),
          }),
        )!,
        event_id: "c-anchor",
      },
      {
        ...normalizeRecord(
          usageRecord({
            kind: "claude",
            at: new Date("2026-12-21T18:05:00Z"),
            apiKey: KEY_ADA,
            model: "claude-opus-5-5",
            source: "claude-a@example.com",
            usage: tokensForUsd(180),
            responseHeaders: claudeHdr(0.1),
          }),
        )!,
        event_id: "c-normal",
      },
      {
        ...normalizeRecord(
          usageRecord({
            kind: "claude",
            at: new Date("2026-12-21T20:05:00Z"),
            apiKey: KEY_ADA,
            model: "claude-opus-5-5",
            source: "claude-a@example.com",
            usage: tokensForUsd(360),
            responseHeaders: claudeHdr(0.2),
          }),
        )!,
        event_id: "c-promo",
      },
      {
        ...normalizeRecord(
          usageRecord({
            kind: "codex",
            at: new Date("2026-12-21T20:00:00Z"),
            apiKey: KEY_ADA,
            model: "gpt-6.2-astra",
            source: "codex-a@example.com",
            usage: tokensForUsd(0),
            responseHeaders: codexHdr(0),
          }),
        )!,
        event_id: "x-anchor",
      },
      {
        ...normalizeRecord(
          usageRecord({
            kind: "codex",
            at: new Date("2026-12-21T20:05:00Z"),
            apiKey: KEY_ADA,
            model: "gpt-6.2-astra",
            source: "codex-a@example.com",
            usage: tokensForUsd(90),
            responseHeaders: codexHdr(10),
          }),
        )!,
        event_id: "x-normal",
      },
    ]);

    await recomputeSubscriptionCosts(db.sql);
    await ensureRollupsFresh(db.sql);

    // Check events_v exposes usage_multiplier accurately.
    const viewRows = await db.sql<{ event_id: string; usage_multiplier: number }[]>`
      select event_id, usage_multiplier::float8 as usage_multiplier
      from events_v
      where event_id in ('c-normal', 'c-promo', 'x-normal')
      order by event_id`;
    expect([...viewRows]).toEqual([
      { event_id: "c-normal", usage_multiplier: 1 },
      { event_id: "c-promo", usage_multiplier: 2 },
      { event_id: "x-normal", usage_multiplier: 1 },
    ]);

    // Check Board contract + both actual (with promo) and 1x baseline (without promo) values!
    resetBoardCaches(db.sql);
    const board = JSON.parse(JSON.stringify(await buildBoard(db.sql, "UTC", "all", 0)));
    assertBoard(board);

    const claudeEcon = board.providerEconomics.find((p: { provider: string }) => p.provider === "claude")!;
    const codexEcon = board.providerEconomics.find((p: { provider: string }) => p.provider === "codex")!;

    // Claude spent 0.2 qw = 0.2 * cpw; API list = $180 + $360 = $540; 1x base API = $180 + $360/2 = $360.
    const claudeSub = 0.2 * cpw;
    expect(claudeEcon.subCostUsd).toBeCloseTo(claudeSub, 4);
    expect(claudeEcon.listCostUsd).toBeCloseTo(540, 4);
    expect(claudeEcon.subsidyMultiplier).toBeCloseTo(540 / claudeSub, 4);
    expect(claudeEcon.baseSubsidyMultiplier).toBeCloseTo(360 / claudeSub, 4);
    expect(claudeEcon.apiUsdPerQuotaWeek).toBeCloseTo(540 / 0.2, 4);
    expect(claudeEcon.baseApiUsdPerQuotaWeek).toBeCloseTo(360 / 0.2, 4);

    // Codex had no promo -> base fields stay null!
    const codexSub = 0.1 * cpw;
    expect(codexEcon.subsidyMultiplier).toBeCloseTo(90 / codexSub, 4);
    expect(codexEcon.baseSubsidyMultiplier).toBeNull();
    expect(codexEcon.baseApiUsdPerQuotaWeek).toBeNull();

    // Model rows match too.
    const opusRow = board.models.find((m: { model: string }) => m.model === "claude-opus-5-5")!;
    const astraRow = board.models.find((m: { model: string }) => m.model === "gpt-6.2-astra")!;
    expect(opusRow.subsidyMultiplier).toBeCloseTo(540 / claudeSub, 4);
    expect(opusRow.baseSubsidyMultiplier).toBeCloseTo(360 / claudeSub, 4);
    expect(astraRow.subsidyMultiplier).toBeCloseTo(90 / codexSub, 4);
    expect(astraRow.baseSubsidyMultiplier).toBeNull();

    // PersonDetail: summary blends Claude (with promo + base) and Codex (1x) dollar-weighted!
    const detail = JSON.parse(JSON.stringify(await buildPersonDetail(db.sql, "UTC", "ada", "2026-12", 0)));
    assertPersonDetail(detail);
    const totalSub = claudeSub + codexSub;
    expect(detail.summary.subsidyMultiplier).toBeCloseTo((540 + 90) / totalSub, 4);
    expect(detail.summary.baseSubsidyMultiplier).toBeCloseTo((360 + 90) / totalSub, 4);

    const pClaude = detail.byProvider.find((p: { provider: string }) => p.provider === "claude")!;
    const pCodex = detail.byProvider.find((p: { provider: string }) => p.provider === "codex")!;
    expect(pClaude.subsidyMultiplier).toBeCloseTo(540 / claudeSub, 4);
    expect(pClaude.baseSubsidyMultiplier).toBeCloseTo(360 / claudeSub, 4);
    expect(pCodex.baseSubsidyMultiplier).toBeNull();

    // PoolStatus surfaces active promo during window and hides it afterwards.
    const windows = await loadUsageMultipliers(db.sql);
    const poolInputs = [
      {
        provider: "claude",
        source: "claude-a@example.com",
        explicitPlan: "max20",
        billingDay: 1,
        cancelledAtMs: null,
        subUpdatedAtMs: null,
        samples: [{ tsMs: PROMO_START + HOUR, usedPct: 20, resetAtMs: claudeReset, plan: "max20" }],
      },
      {
        provider: "codex",
        source: "codex-a@example.com",
        explicitPlan: "pro",
        billingDay: 1,
        cancelledAtMs: null,
        subUpdatedAtMs: null,
        samples: [{ tsMs: PROMO_START + HOUR, usedPct: 10, resetAtMs: codexReset, plan: "pro" }],
      },
    ];
    const duringPools = buildPoolStatuses(poolInputs, PROMO_START + 2 * HOUR, null, windows);
    expect(duringPools.find((p) => p.provider === "claude")!.usageMultiplier?.multiplier).toBe(2);
    expect(duringPools.find((p) => p.provider === "codex")!.usageMultiplier).toBeNull();
    const afterPoolInputs = [
      {
        ...poolInputs[0]!,
        samples: [{ tsMs: PROMO_END + 30 * 60_000, usedPct: 20, resetAtMs: PROMO_END + 4 * DAY, plan: "max20" }],
      },
    ];
    const afterPools = buildPoolStatuses(afterPoolInputs, PROMO_END + HOUR, null, windows);
    expect(afterPools.find((p) => p.provider === "claude")!.usageMultiplier).toBeNull();

    // Burn sprints normalize 21d tokensPerQuotaWeek to 1x baseline:
    // c-normal: 18M tokens at 1x for 0.1 qw; c-promo: 36M tokens at 2x (18M base) for 0.1 qw -> 180M base tokens/qw!
    // During promo (now = Dec 22), drainCurve.tokensPerQuotaWeek = 180M * 2 = 360M!
    // After promo (now = Jan 5), drainCurve.tokensPerQuotaWeek = 180M * 1 = 180M!
    await db.sql`
      insert into quota_samples (provider, source, window_id, ts, used_pct, reset_at, plan)
      values ('claude', 'claude-a@example.com', 'seven_day', '2026-12-21T20:05:00Z'::timestamptz, 20, '2026-12-27T00:00:00Z'::timestamptz, 'max20')
    `;
    const [planDuring] = await buildSubscriptionPlans(db.sql, {
      provider: "claude",
      nowMs: Date.parse("2026-12-22T12:00:00Z"),
    });
    expect(planDuring!.drainCurve.tokensPerQuotaWeek).toBeCloseTo(360_000_000, -4);

    const [planAfter] = await buildSubscriptionPlans(db.sql, {
      provider: "claude",
      nowMs: Date.parse("2027-01-05T12:00:00Z"),
    });
    expect(planAfter!.drainCurve.tokensPerQuotaWeek).toBeCloseTo(180_000_000, -4);

    // Trigger & config-stamp test: inserting a mid-bucket promo (starting 20:07:30Z) splits a single 15m bucket
    // and triggers automatic rollup refresh + SubscriptionSyncEngine config-stamp invalidation.
    const engine = new SubscriptionSyncEngine(db.sql);
    await engine.syncFull({ nowMs: Date.parse("2026-12-21T21:00:00Z") });

    await insertEvents(db.sql, [
      {
        ...normalizeRecord(
          usageRecord({
            kind: "claude",
            at: new Date("2026-12-21T20:10:00Z"),
            apiKey: KEY_ADA,
            model: "claude-opus-5-5",
            source: "claude-a@example.com",
            usage: tokensForUsd(36),
            responseHeaders: claudeHdr(0.21),
          }),
        )!,
        event_id: "c-promo-mid",
      },
    ]);
    await ensureRollupsFresh(db.sql);

    const [inserted] = await db.sql<{ id: number }[]>`
      insert into usage_multipliers (provider, multiplier, starts_at, ends_at, note)
      values ('claude', 4, '2026-12-21T20:07:30Z'::timestamptz, '2026-12-21T20:15:00Z'::timestamptz, 'mid-bucket test')
      returning id`;
    try {
      await ensureRollupsFresh(db.sql);
      const splitRows = await db.sql<{ usage_multiplier: number; total_events: number }[]>`
        select usage_multiplier::float8 as usage_multiplier, sum(total_events)::int as total_events
        from events_bucket_rollup
        where lower(provider) = 'claude'
          and bucket_utc = '2026-12-21T20:00:00Z'::timestamptz
        group by 1
        order by 1`;
      // 20:05Z stays at 2x, 20:10Z moves to 4x inside the same 15-minute bucket!
      expect([...splitRows]).toEqual([
        { usage_multiplier: 2, total_events: 1 },
        { usage_multiplier: 4, total_events: 1 },
      ]);

      // SubscriptionSyncEngine detects the DB edit via configStamp even with empty dirty list!
      const resync = await engine.syncDirtyAccounts([], { nowMs: Date.parse("2026-12-21T21:00:00Z") });
      expect(resync.accounts).toBeGreaterThanOrEqual(2);
    } finally {
      await db.sql`delete from usage_multipliers where id = ${inserted!.id}`;
      await ensureRollupsFresh(db.sql);
    }

    // Deleting the mid-bucket promo restores the single 2x rollup row via delete trigger.
    const restoredRows = await db.sql<{ usage_multiplier: number; total_events: number }[]>`
      select usage_multiplier::float8 as usage_multiplier, sum(total_events)::int as total_events
      from events_bucket_rollup
      where lower(provider) = 'claude'
        and bucket_utc = '2026-12-21T20:00:00Z'::timestamptz
      group by 1
      order by 1`;
    expect([...restoredRows]).toEqual([{ usage_multiplier: 2, total_events: 2 }]);
  });
});
