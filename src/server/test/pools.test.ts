import { describe, expect, test } from "bun:test";
import { buildPoolStatuses, currentPoolBurnRates } from "../pools.ts";
import {
  analyzeBillingCycles,
  attributeAccountEvents,
  filterGlitchSamples,
  type QuotaPoint,
} from "../subscriptions.ts";

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

describe("filterGlitchSamples", () => {
  test("strips a transient wrong-pool Antigravity 0%-used / now+7d spike", () => {
    const resetReal = Date.parse("2026-12-03T07:58:07.000Z");
    const resetBogus = Date.parse("2026-12-04T10:10:17.000Z");
    const pts: QuotaPoint[] = [
      { tsMs: Date.parse("2026-11-27T09:49:11.000Z"), usedPct: 35.79, resetAtMs: resetReal },
      { tsMs: Date.parse("2026-11-27T09:58:13.000Z"), usedPct: 35.98, resetAtMs: resetReal },
      { tsMs: Date.parse("2026-11-27T10:09:16.000Z"), usedPct: 0, resetAtMs: resetBogus },
      { tsMs: Date.parse("2026-11-27T10:18:18.000Z"), usedPct: 36.4, resetAtMs: resetReal },
      { tsMs: Date.parse("2026-11-27T10:28:18.000Z"), usedPct: 36.88, resetAtMs: resetReal },
    ];

    const cleaned = filterGlitchSamples(pts);
    expect(cleaned).toHaveLength(4);
    expect(cleaned.map((p) => p.usedPct)).toEqual([35.79, 35.98, 36.4, 36.88]);

    // Billing cycle analysis should NOT credit a bogus early reset bonus week.
    const cycles = analyzeBillingCycles(pts, {
      provider: "antigravity",
      billingDay: 22,
      explicitMonthlyCost: 200,
      explicitPlan: "ultra",
    });
    const cycle = cycles.get("2026-11-22")!;
    expect(cycle.resets).toHaveLength(0);
    expect(cycle.bonusWeeks).toBe(0);
    expect(cycle.effectiveWeeks).toBeCloseTo(30 / 7, 6);

    // Events after the glitch must still be attributed instead of dropped as staleReset.
    const attributed = attributeAccountEvents(
      [
        {
          eventId: "e1",
          tsMs: Date.parse("2026-11-27T10:15:00.000Z"),
          model: "gemini-4-neon",
          apiCostUsd: null,
          totalTokens: 100_000,
          effectiveTokens: 100_000,
          failed: false,
          quotaUsedPct: null,
          quotaResetAtMs: null,
        },
        {
          eventId: "e2",
          tsMs: Date.parse("2026-11-27T10:24:00.000Z"),
          model: "gemini-4-neon",
          apiCostUsd: null,
          totalTokens: 100_000,
          effectiveTokens: 100_000,
          failed: false,
          quotaUsedPct: null,
          quotaResetAtMs: null,
        },
      ],
      pts,
      {
        weights: { baselineRate: 0, tokenBaselineRate: 1e-9, multipliers: new Map() },
        costPerWeekAt: () => 200 / (30 / 7),
      },
    );
    expect(attributed.get("e1")!.quotaWeeks).toBeCloseTo((36.4 - 35.98) / 100, 6);
    expect(attributed.get("e2")!.quotaWeeks).toBeCloseTo((36.88 - 36.4) / 100, 6);
  });

  test("preserves genuine mid-window and scheduled resets", () => {
    const reset1 = Date.parse("2026-12-03T08:00:00.000Z");
    const reset2 = Date.parse("2026-12-10T08:00:00.000Z");

    // Genuine mid-window reset: drops to 0% and stays low.
    const midWindow: QuotaPoint[] = [
      { tsMs: Date.parse("2026-11-27T08:00:00.000Z"), usedPct: 80, resetAtMs: reset1 },
      { tsMs: Date.parse("2026-11-27T08:10:00.000Z"), usedPct: 0, resetAtMs: reset1 },
      { tsMs: Date.parse("2026-11-27T08:20:00.000Z"), usedPct: 3, resetAtMs: reset1 },
      { tsMs: Date.parse("2026-11-27T08:30:00.000Z"), usedPct: 7, resetAtMs: reset1 },
    ];
    expect(filterGlitchSamples(midWindow).map((p) => p.usedPct)).toEqual([80, 0, 3, 7]);

    // Genuine scheduled reset: resetAt advances and stays advanced.
    const scheduled: QuotaPoint[] = [
      { tsMs: Date.parse("2026-12-03T07:50:00.000Z"), usedPct: 95, resetAtMs: reset1 },
      { tsMs: Date.parse("2026-12-03T08:05:00.000Z"), usedPct: 1, resetAtMs: reset2 },
      { tsMs: Date.parse("2026-12-03T08:15:00.000Z"), usedPct: 4, resetAtMs: reset2 },
    ];
    expect(filterGlitchSamples(scheduled).map((p) => p.usedPct)).toEqual([95, 1, 4]);
  });
});

describe("buildPoolStatuses", () => {
  test("weights Claude plans (Pro=0.1x, Max5=0.5x, Max20=1x) and computes 1h burn", () => {
    const now = Date.parse("2026-11-27T10:30:00.000Z");
    const resetSat = Date.parse("2026-11-28T07:00:00.000Z");
    const resetMon = Date.parse("2026-11-30T05:00:00.000Z");
    const mk = (
      source: string,
      plan: string,
      used6hAgo: number,
      used1hAgo: number,
      usedNow: number,
      resetAtMs: number,
    ) => ({
      provider: "claude",
      source,
      explicitPlan: plan,
      samples: [
        { tsMs: now - 6 * HOUR, usedPct: used6hAgo, resetAtMs, plan },
        { tsMs: now - 1 * HOUR, usedPct: used1hAgo, resetAtMs, plan },
        { tsMs: now - 5 * MIN, usedPct: usedNow, resetAtMs, plan },
      ],
    });

    const inputs = [
      mk("m1", "max20", 100, 100, 100, resetSat),
      mk("m2", "max20", 100, 100, 100, resetMon),
      mk("m3", "max20", 100, 100, 100, resetMon),
      mk("m4", "max20", 100, 100, 100, resetMon),
      // Burned 15% over the earlier 5h (3%/h), then 6% in the last ~55m (~6.5%/h).
      mk("m5", "max20", 70, 85, 91, resetMon),
      mk("mid", "max5", 0, 0, 0, resetSat), // 50% pool remaining
      mk("pro", "pro", 100, 100, 100, resetMon), // 0% pool remaining
    ];
    const pools = buildPoolStatuses(inputs, now);

    expect(pools).toHaveLength(1);
    const claude = pools[0]!;
    expect(claude.provider).toBe("claude");
    expect(claude.accounts).toBe(7);
    expect(claude.accountRemainingPct).toEqual([0, 0, 0, 0, 9, 100, 0]);
    expect(claude.accountResetAt).toEqual(
      [resetSat, resetMon, resetMon, resetMon, resetMon, resetSat, resetMon].map((t) => new Date(t).toISOString()),
    );
    expect(claude.capacity).toBe(560);
    // 9% from m5 + 50% from max5 = 59%
    expect(claude.remaining).toBeCloseTo(59, 1);
    // Should reflect the 1h rate (~6 / (55/60) ≈ 6.55%/h), not the 6h average (~3.5%/h).
    expect(claude.burnPerHour).toBeGreaterThan(6.3);
    expect(claude.burnPerHour).toBeLessThan(6.8);

    // The planner's live burn is the same pool rate, rescaled into each account's own quota units.
    const live = currentPoolBurnRates(inputs, now).get("claude")!;
    expect(live.get("m1")).toBeCloseTo(claude.burnPerHour!, 2);
    expect(live.get("mid")).toBeCloseTo(claude.burnPerHour! * 2, 1);
    expect(live.get("pro")).toBeCloseTo(claude.burnPerHour! * 10, 0);
    expect(claude.nextResetAt).toBe(new Date(resetSat).toISOString());
    expect(claude.recorded.length).toBeGreaterThanOrEqual(2);
    expect(claude.recorded.length).toBeLessThanOrEqual(48);
    expect(claude.projected.length).toBeGreaterThanOrEqual(2);
  });

  test("ignores Antigravity 100% glitch spike when computing burn rate and emptyAt", () => {
    const now = Date.parse("2026-11-27T10:20:00.000Z");
    const resetReal = Date.parse("2026-12-03T07:58:07.000Z");
    const resetBogus = Date.parse("2026-12-04T10:10:17.000Z");

    const pools = buildPoolStatuses(
      [
        {
          provider: "antigravity",
          source: "ag-1",
          explicitPlan: "ultra",
          samples: [
            { tsMs: now - 1 * HOUR, usedPct: 36.0, resetAtMs: resetReal },
            { tsMs: now - 22 * MIN, usedPct: 36.25, resetAtMs: resetReal },
            { tsMs: now - 11 * MIN, usedPct: 0, resetAtMs: resetBogus }, // bogus cloudcode-pa fallback!
            { tsMs: now - 2 * MIN, usedPct: 36.4, resetAtMs: resetReal },
          ],
        },
      ],
      now,
    );

    expect(pools).toHaveLength(1);
    const ag = pools[0]!;
    expect(ag.capacity).toBe(100);
    expect(ag.accountRemainingPct).toEqual([63.6]);
    expect(ag.remaining).toBeCloseTo(63.6, 1);
    // True burn over the last 1h is ~0.4% over 58m = ~0.41%/h, NOT ~38%/h!
    expect(ag.burnPerHour).toBeGreaterThan(0.3);
    expect(ag.burnPerHour).toBeLessThan(0.5);
    expect(ag.emptyAt).toBeNull();
  });

  test("respects provider filter and skips stale accounts older than 7 days", () => {
    const now = Date.parse("2026-11-27T10:20:00.000Z");
    const reset = now + 3 * DAY;
    const pools = buildPoolStatuses(
      [
        {
          provider: "codex",
          source: "c1",
          explicitPlan: "pro",
          samples: [
            { tsMs: now - 3 * HOUR, usedPct: 45, resetAtMs: reset },
            { tsMs: now - 5 * MIN, usedPct: 46, resetAtMs: reset },
          ],
        },
        {
          provider: "codex",
          source: "retired",
          explicitPlan: "pro",
          samples: [{ tsMs: now - 10 * DAY, usedPct: 10, resetAtMs: now - 3 * DAY }],
        },
        {
          provider: "claude",
          source: "cl1",
          explicitPlan: "max20",
          samples: [{ tsMs: now - 10 * MIN, usedPct: 50, resetAtMs: reset }],
        },
      ],
      now,
      ["codex"],
    );

    expect(pools).toHaveLength(1);
    expect(pools[0]!.provider).toBe("codex");
    expect(pools[0]!.accounts).toBe(1);
    expect(pools[0]!.accountRemainingPct).toEqual([54]);
    expect(pools[0]!.capacity).toBe(100);
    expect(pools[0]!.remaining).toBeCloseTo(54, 1);
  });

  test("excludes expired cancelled accounts immediately and drops upcoming expirations from projections", () => {
    // 1. Before Dec 15: account ending Dec 15 is still active, but its Dec 16 reset
    //    must NOT be projected and its remaining quota must drop to 0 at Dec 15 00:00Z.
    const beforeExpiry = Date.parse("2026-12-12T12:00:00.000Z");
    const dec15 = Date.parse("2026-12-15T00:00:00.000Z");
    const dec16Reset = Date.parse("2026-12-16T07:00:00.000Z");
    const dec17Reset = Date.parse("2026-12-17T07:00:00.000Z");

    const beforePools = buildPoolStatuses(
      [
        {
          provider: "claude",
          source: "cancelling",
          explicitPlan: "max20",
          endsAtMs: dec15,
          samples: [{ tsMs: beforeExpiry - 10 * MIN, usedPct: 20, resetAtMs: dec16Reset }],
        },
        {
          provider: "claude",
          source: "active",
          explicitPlan: "max20",
          samples: [{ tsMs: beforeExpiry - 10 * MIN, usedPct: 40, resetAtMs: dec17Reset }],
        },
      ],
      beforeExpiry,
    );

    expect(beforePools).toHaveLength(1);
    const before = beforePools[0]!;
    expect(before.accounts).toBe(2);
    expect(before.accountResetAt).toEqual([null, new Date(dec17Reset).toISOString()]);
    expect(before.capacity).toBe(200);
    expect(before.remaining).toBeCloseTo(140, 1);
    // Next refill must be the active account on Dec 17 (60%), NOT the cancelled account on Dec 16!
    expect(before.nextResetAt).toBe(new Date(dec17Reset).toISOString());
    expect(before.nextResetAmount).toBeCloseTo(40, 1);
    // At Dec 15 00:00Z, projected remaining steps down from 140 to 60 (dropping the 80% left on the cancelled account).
    const atDec15 = before.projected.filter((p) => p.at === new Date(dec15).toISOString());
    expect(atDec15.length).toBeGreaterThanOrEqual(2);
    expect(atDec15[0]!.remaining).toBeCloseTo(140, 1);
    expect(atDec15[atDec15.length - 1]!.remaining).toBeCloseTo(60, 1);

    // 2. After Dec 15 (even with a fresh sample < 7d old and resetAt passed): immediately excluded!
    const afterExpiry = Date.parse("2026-12-16T12:00:00.000Z");
    const afterPools = buildPoolStatuses(
      [
        {
          provider: "claude",
          source: "cancelling",
          explicitPlan: "max20",
          endsAtMs: dec15,
          samples: [{ tsMs: Date.parse("2026-12-14T23:00:00.000Z"), usedPct: 90, resetAtMs: dec16Reset }],
        },
        {
          provider: "claude",
          source: "active",
          explicitPlan: "max20",
          samples: [{ tsMs: afterExpiry - 10 * MIN, usedPct: 40, resetAtMs: dec17Reset }],
        },
      ],
      afterExpiry,
    );

    expect(afterPools).toHaveLength(1);
    expect(afterPools[0]!.accounts).toBe(1);
    expect(afterPools[0]!.capacity).toBe(100);
    expect(afterPools[0]!.remaining).toBeCloseTo(60, 1);
  });

  test("drains an expiring cancelled account ahead of later-resetting accounts in pool projection", () => {
    const now = Date.parse("2026-12-14T00:00:00.000Z");
    const dec15 = Date.parse("2026-12-15T00:00:00.000Z"); // 24h from now
    const dec17Reset = Date.parse("2026-12-17T00:00:00.000Z"); // 72h from now
    const dec18Reset = Date.parse("2026-12-18T00:00:00.000Z"); // 96h from now

    // Cancelled account has 40% remaining (weekly reset Dec 18, billing ends Dec 15 in 24h).
    // Active account has 100% remaining and burned 2%/h in the last hour (weekly reset Dec 17).
    // At 2%/h over 24h (= 48% total burn), deadline-ordered projection drains all 40% of the
    // cancelled account BEFORE Dec 15 (no 40% wasted cliff at Dec 15).
    const pools = buildPoolStatuses(
      [
        {
          provider: "claude",
          source: "expiring",
          explicitPlan: "max20",
          endsAtMs: dec15,
          samples: [
            { tsMs: now - 1 * HOUR, usedPct: 60, resetAtMs: dec18Reset, plan: "max20" },
            { tsMs: now - 5 * MIN, usedPct: 60, resetAtMs: dec18Reset, plan: "max20" },
          ],
        },
        {
          provider: "claude",
          source: "active",
          explicitPlan: "max20",
          samples: [
            { tsMs: now - 1 * HOUR, usedPct: 10, resetAtMs: dec17Reset, plan: "max20" },
            { tsMs: now - 5 * MIN, usedPct: 11.833, resetAtMs: dec17Reset, plan: "max20" },
          ],
        },
      ],
      now,
    );

    expect(pools).toHaveLength(1);
    const projected = pools[0]!.projected;
    // There should be NO downward cliff at Dec 15 00:00Z because the cancelled account emptied first (~20h).
    const atDec15 = projected.filter((p) => p.at === new Date(dec15).toISOString());
    if (atDec15.length >= 2) {
      expect(Math.abs(atDec15[0]!.remaining - atDec15[atDec15.length - 1]!.remaining)).toBeLessThan(0.5);
    }

    // Even when an active account resets only 30 minutes later than expiry (inside 1h),
    // the idle expiring account still takes burn first instead of losing to the active account's 1h share.
    const dec15Plus30m = dec15 + 30 * MIN;
    const tightPools = buildPoolStatuses(
      [
        {
          provider: "claude",
          source: "expiring-idle",
          explicitPlan: "max20",
          endsAtMs: dec15,
          samples: [
            { tsMs: now - 1 * HOUR, usedPct: 60, resetAtMs: dec18Reset, plan: "max20" },
            { tsMs: now - 5 * MIN, usedPct: 60, resetAtMs: dec18Reset, plan: "max20" },
          ],
        },
        {
          provider: "claude",
          source: "active-30m-later",
          explicitPlan: "max20",
          samples: [
            { tsMs: now - 1 * HOUR, usedPct: 10, resetAtMs: dec15Plus30m, plan: "max20" },
            { tsMs: now - 5 * MIN, usedPct: 11.833, resetAtMs: dec15Plus30m, plan: "max20" },
          ],
        },
      ],
      now,
    );
    const tightAtDec15 = tightPools[0]!.projected.filter((p) => p.at === new Date(dec15).toISOString());
    if (tightAtDec15.length >= 2) {
      expect(Math.abs(tightAtDec15[0]!.remaining - tightAtDec15[tightAtDec15.length - 1]!.remaining)).toBeLessThan(0.5);
    }
  });

  test("scales Codex Pro 500 (promax) to 250% pool capacity and supersedes stale pre-upgrade explicit plan", () => {
    const now = Date.parse("2026-12-19T09:00:00.000Z");
    const upgradeTs = Date.parse("2026-12-19T07:13:58.000Z");
    const proReset = Date.parse("2026-12-21T20:04:52.000Z");
    const promaxReset = Date.parse("2026-12-26T07:01:29.000Z");

    const inputs = [
      {
        provider: "codex",
        source: "codex-promax",
        explicitPlan: "pro", // stale pre-upgrade explicit plan from Nov 26
        subUpdatedAtMs: Date.parse("2026-11-26T19:47:14.000Z"),
        samples: [
          { tsMs: Date.parse("2026-12-18T10:00:00.000Z"), usedPct: 80, resetAtMs: proReset, plan: "pro" },
          { tsMs: Date.parse("2026-12-19T06:51:52.000Z"), usedPct: 100, resetAtMs: proReset, plan: "pro" },
          { tsMs: upgradeTs, usedPct: 0, resetAtMs: promaxReset, plan: "promax" },
          { tsMs: now - 1 * HOUR, usedPct: 10, resetAtMs: promaxReset, plan: "promax" },
          { tsMs: now - 5 * MIN, usedPct: 14, resetAtMs: promaxReset, plan: "promax" },
        ],
      },
    ];

    const pools = buildPoolStatuses(inputs, now);
    expect(pools).toHaveLength(1);
    const codex = pools[0]!;
    expect(codex.accounts).toBe(1);
    // 1 Pro 500 account = 2.5 standard $200 seats -> 250% capacity; 14% used = 86% own -> 215% pool remaining.
    expect(codex.capacity).toBe(250);
    expect(codex.accountRemainingPct).toEqual([86]);
    expect(codex.remaining).toBeCloseTo(215, 1);
    // Burned 4% of promax (= 10% of a standard $200 Pro seat) in 55m -> ~10.9%/h pool burn.
    expect(codex.burnPerHour).toBeGreaterThan(10.5);
    expect(codex.burnPerHour).toBeLessThan(11.3);
    // Live planner rate rescales back into the account's own 0-100% scale (~4.36%/h).
    const live = currentPoolBurnRates(inputs, now).get("codex")!;
    expect(live.get("codex-promax")).toBeCloseTo(codex.burnPerHour! / 2.5, 2);
    // Next refill is the account's full 250% window (minus any remaining at refill time, which is 0 at 10.9%/h over 7d).
    expect(codex.nextResetAt).toBe(new Date(promaxReset).toISOString());
    expect(codex.nextResetAmount).toBe(250);

    // A lone Codex Plus pool still normalizes to 100% capacity instead of shrinking to 10%.
    const plusOnly = buildPoolStatuses(
      [
        {
          provider: "codex",
          source: "codex-plus",
          explicitPlan: "plus",
          samples: [{ tsMs: now - 5 * MIN, usedPct: 20, resetAtMs: promaxReset, plan: "plus" }],
        },
      ],
      now,
    );
    expect(plusOnly[0]!.capacity).toBe(100);
    expect(plusOnly[0]!.remaining).toBe(80);
  });

  test("records an exact projected waypoint when an active usage-multiplier promo ends within the forecast horizon", () => {
    const now = Date.parse("2027-01-01T20:00:00.000Z");
    const promoEnd = Date.parse("2027-01-04T00:00:00.000Z"); // 52h ahead
    const reset = Date.parse("2027-01-06T00:00:00.000Z");
    const pools = buildPoolStatuses(
      [
        {
          provider: "claude",
          source: "c1",
          explicitPlan: "max20",
          samples: [
            { tsMs: now - 1 * HOUR, usedPct: 19, resetAtMs: reset },
            { tsMs: now - 5 * MIN, usedPct: 20, resetAtMs: reset },
          ],
        },
      ],
      now,
      null,
      [
        {
          id: 1,
          provider: "claude",
          multiplier: 2,
          startsAtMs: Date.parse("2026-12-21T19:00:00.000Z"),
          endsAtMs: promoEnd,
          note: "Anthropic Holiday 2x usage promotion",
        },
      ],
    );

    expect(pools).toHaveLength(1);
    const claude = pools[0]!;
    expect(claude.usageMultiplier?.endsAt).toBe("2027-01-04T00:00:00.000Z");
    const atPromoEnd = claude.projected.find((p) => p.at === "2027-01-04T00:00:00.000Z");
    expect(atPromoEnd).toBeDefined();
    // 80% remaining burning ~1.09%/h for 52h => ~23.3% left at promo end.
    expect(atPromoEnd!.remaining).toBeGreaterThan(20);
    expect(atPromoEnd!.remaining).toBeLessThan(30);
  });
});
