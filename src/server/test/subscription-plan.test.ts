import { describe, expect, test } from "bun:test";
import { recommendedSlotsForTarget } from "../../shared/api.ts";
import {
  buildDrainCurve,
  computeFiveHourBurnCap,
  computeStagger,
  evaluateCycle,
  extractBoardSubscriptionOps,
  findBestResubscribeWindow,
  maxBurnableFraction,
  measureFiveHourSharePct,
  type PlanAccountInput,
  parseSubscriptionTargets,
  parseTargetRange,
  planProviderSubscriptions,
  resolveProviderTarget,
} from "../subscription-plan.ts";
import { billingCycleFor } from "../subscriptions.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Steady 5.6%/hr burn (~1.34 quota-wks/day, full 100% drain in 18h). */
function steadyBurnCurve(pctPerHour = 5.6) {
  const series = Array.from({ length: 21 * 24 }, () => pctPerHour);
  return buildDrainCurve(series, 21);
}

/** Realistic variable burn: alternating quiet/busy hours (avg ~5.5%/h, 12h ~62%, 48h 100%). */
function variableBurnCurve() {
  const pattern = [2, 2, 2, 3, 4, 5, 6, 8, 9, 10, 8, 6, 4, 3, 3, 4, 6, 8, 9, 10, 7, 5, 3, 2];
  const series: number[] = [];
  for (let d = 0; d < 21; d++) series.push(...pattern);
  return buildDrainCurve(series, 21);
}

describe("parseTargetRange", () => {
  test("parses single integer and MIN-MAX ranges", () => {
    expect(parseTargetRange("5")).toEqual({ min: 5, max: 5 });
    expect(parseTargetRange("5-6")).toEqual({ min: 5, max: 6 });
    expect(parseTargetRange(" 4 - 7 ")).toEqual({ min: 4, max: 7 });
  });

  test("rejects invalid ranges", () => {
    expect(() => parseTargetRange("0")).toThrow();
    expect(() => parseTargetRange("6-5")).toThrow();
    expect(() => parseTargetRange("abc")).toThrow();
    expect(() => parseTargetRange("5-")).toThrow();
  });

  test("parses per-provider SUBSCRIPTION_TARGET maps", () => {
    const globalTarget = parseSubscriptionTargets("5-6");
    expect(resolveProviderTarget(globalTarget, "claude")).toEqual({ min: 5, max: 6 });
    expect(resolveProviderTarget(globalTarget, "antigravity")).toEqual({ min: 5, max: 6 });

    const scoped = parseSubscriptionTargets("claude:5-6,antigravity:1");
    expect(resolveProviderTarget(scoped, "claude")).toEqual({ min: 5, max: 6 });
    expect(resolveProviderTarget(scoped, "antigravity")).toEqual({ min: 1, max: 1 });
    expect(resolveProviderTarget(scoped, "codex")).toBeNull();
  });
});

describe("buildDrainCurve", () => {
  test("computes empirical rolling-window expected drain and demand", () => {
    const curve = steadyBurnCurve(5.0);
    expect(curve.source).toBe("empirical");
    expect(curve.avgPctPerHour).toBeCloseTo(5.0, 5);
    expect(curve.avgWeeklyDemand).toBeCloseTo(8.4, 2);
    expect(curve.usableFraction(0)).toBe(0);
    expect(curve.usableFraction(10)).toBeCloseTo(0.5, 4);
    expect(curve.usableFraction(20)).toBeCloseTo(1.0, 4);
    expect(curve.usableFraction(48)).toBe(1);
  });

  test("falls back cleanly when history is shorter than 48 hours", () => {
    const curve = buildDrainCurve([10, 10, 10]);
    expect(curve.source).toBe("fallback");
    expect(curve.avgWeeklyDemand).toBeNull();
    expect(curve.usableFraction(10)).toBeCloseTo(0.4, 4);
    expect(curve.usableFraction(30)).toBe(1);
  });
});

describe("evaluateCycle", () => {
  test("identifies 5-reset vs 4-reset cycles accurately", () => {
    const curve = variableBurnCurve();

    // education.appdev: Dec 15 -> Jan 15 (31d), Wed 07:00Z => 5 resets, 41h runway => $40.00/reset
    const eduCycle = billingCycleFor(Date.parse("2026-12-15T09:00:00Z"), 15);
    const edu = evaluateCycle(eduCycle, Date.parse("2026-12-16T07:00:00Z"), 200, curve);
    expect(edu.resetCount).toBe(5);
    expect(edu.lastResetRunwayHours).toBe(41);
    expect(edu.lastResetUsableFrac).toBeCloseTo(1.0, 2);
    expect(edu.exitCostPerReset).toBeCloseTo(40.0, 1);

    // frankyhwiki: Nov 20 -> Dec 20 (30d), Wed 01:00Z => 4 resets, 95h runway => $50.00/reset
    const frankCycle = billingCycleFor(Date.parse("2026-12-15T09:00:00Z"), 20);
    const frank = evaluateCycle(frankCycle, Date.parse("2026-12-16T01:00:00Z"), 200, curve);
    expect(frank.resetCount).toBe(4);
    expect(frank.lastResetRunwayHours).toBe(95);
    expect(frank.exitCostPerReset).toBeCloseTo(50.0, 2);

    // memo: Nov 18 -> Dec 18 (30d), Thu 12:00Z => 5 resets, 12h runway.
    // Without a 5h limit, 100% is physically achievable via backlog burn => $40.00/reset.
    const memoCycle = billingCycleFor(Date.parse("2026-12-15T09:00:00Z"), 18);
    const memo = evaluateCycle(memoCycle, Date.parse("2026-12-17T12:00:00Z"), 200, curve);
    expect(memo.resetCount).toBe(5);
    expect(memo.lastResetRunwayHours).toBe(12);
    expect(memo.lastResetUsableFrac).toBe(1);
    expect(memo.exitCostPerReset).toBeCloseTo(40.0, 2);

    // With a 5h limit of 24%/window, 12h fits ceil(12/5) = 3 windows => 72% physically burnable.
    const memoCapped = evaluateCycle(memoCycle, Date.parse("2026-12-17T12:00:00Z"), 200, curve, null, 24);
    expect(memoCapped.lastResetUsableFrac).toBeCloseTo(0.72, 4);
    expect(memoCapped.exitCostPerReset).toBeCloseTo(200 / 4.72, 2);

    // With a 5h limit of 35%/window, 3 windows cover 105% => capped at 100% burnable.
    const memoCappedFull = evaluateCycle(memoCycle, Date.parse("2026-12-17T12:00:00Z"), 200, curve, null, 35);
    expect(memoCappedFull.lastResetUsableFrac).toBe(1);
    expect(memoCappedFull.exitCostPerReset).toBeCloseTo(40.0, 2);
  });
});

describe("findBestResubscribeWindow", () => {
  test("a fast drain curve cannot overcome a 5h cap on the final reset", () => {
    const win = findBestResubscribeWindow(
      Date.parse("2026-11-18T00:00:00Z"),
      Date.parse("2026-11-19T04:00:00Z"),
      200,
      steadyBurnCurve(6),
      0,
      { fiveHourSharePct: 10 },
    )!;
    expect(win.resetCount).toBe(5);
    expect(win.lastResetRunwayHours).toBe(20);
    expect(win.lastResetUsableFrac).toBeCloseTo(0.4, 4);
    expect(win.costPerReset).toBeCloseTo(200 / 4.4, 2);
  });

  test("re-anchors a lapsed Saturday account onto Dec 25 for 5 full resets with 0 missed resets", () => {
    const curve = variableBurnCurve();
    const availableFrom = Date.parse("2026-12-20T00:00:00Z"); // right after Dec 20 expiry
    const satAnchor = Date.parse("2026-12-19T07:00:00Z");
    const win = findBestResubscribeWindow(availableFrom, satAnchor, 200, curve);
    expect(win).not.toBeNull();
    expect(win!.startDate).toBe("2026-12-25");
    expect(win!.endDate).toBe("2027-01-25");
    expect(win!.resetCount).toBe(5);
    expect(win!.missedWeeklyResets).toBe(0);
    expect(win!.lastResetRunwayHours).toBe(41);
    expect(win!.costPerReset).toBeCloseTo(40.0, 1);
  });

  test("skips 28-day February 2027 trap and finds a 5-reset March window", () => {
    const curve = steadyBurnCurve(5.0);
    // Starting Feb 1, 2027: any 1-month sub starting Feb 1..28 lasts only 28 days (4 resets max).
    const availableFrom = Date.parse("2027-02-01T00:00:00Z");
    const wedAnchor = Date.parse("2027-02-03T07:00:00Z");
    const win = findBestResubscribeWindow(availableFrom, wedAnchor, 200, curve, 40);
    expect(win).not.toBeNull();
    expect(win!.startDate >= "2027-03-01").toBe(true);
    expect(win!.resetCount).toBe(5);
    expect(win!.costPerReset).toBeCloseTo(40.0, 1);
  });
});

describe("planProviderSubscriptions", () => {
  const nowMs = Date.parse("2026-12-15T09:00:00Z");

  function makeFleet(): PlanAccountInput[] {
    return [
      {
        provider: "claude",
        source: "education.appdev@gmail.com",
        plan: "max20",
        monthlyCostUsd: 200,
        billingDay: 15,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: null,
        endsAtMs: null,
        resetAnchorMs: Date.parse("2026-12-16T07:00:00Z"),
        latestUsedPct: 100,
        latestSampleMs: nowMs,
      },
      {
        provider: "claude",
        source: "nouicer.aniss@gmail.com",
        plan: "max20",
        monthlyCostUsd: 200,
        billingDay: 7,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: Date.parse("2026-12-15T07:51:00Z"),
        endsAtMs: Date.parse("2027-01-07T00:00:00Z"),
        resetAnchorMs: Date.parse("2026-12-21T21:00:00Z"),
        latestUsedPct: 0,
        latestSampleMs: nowMs,
      },
      {
        provider: "claude",
        source: "achourouneselma@gmail.com",
        plan: "max20",
        monthlyCostUsd: 200,
        billingDay: 5,
        billingDayInferred: true,
        upgradeTimeOfDayMs: 19 * HOUR_MS + 11 * 60_000,
        cancelledAtMs: Date.parse("2026-12-15T07:51:00Z"),
        endsAtMs: Date.parse("2027-01-05T00:00:00Z"),
        resetAnchorMs: Date.parse("2026-12-21T12:00:00Z"),
        latestUsedPct: 0,
        latestSampleMs: nowMs,
      },
      {
        provider: "claude",
        source: "oubaye.rouaki@gmail.com",
        plan: "max20",
        monthlyCostUsd: 200,
        billingDay: 20,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: Date.parse("2026-12-11T22:00:00Z"),
        endsAtMs: Date.parse("2026-12-20T00:00:00Z"),
        resetAnchorMs: Date.parse("2026-12-19T07:00:00Z"),
        latestUsedPct: 100,
        latestSampleMs: nowMs,
      },
      {
        provider: "claude",
        source: "memo.adel.khial@gmail.com",
        plan: "max20",
        monthlyCostUsd: 200,
        billingDay: 18,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: Date.parse("2026-12-11T22:00:00Z"),
        endsAtMs: Date.parse("2026-12-18T00:00:00Z"),
        resetAnchorMs: Date.parse("2026-12-17T12:00:00Z"),
        latestUsedPct: 100,
        latestSampleMs: nowMs,
      },
      {
        provider: "claude",
        source: "adel.khial@gmail.com",
        plan: "max20",
        monthlyCostUsd: 200,
        billingDay: 26,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: null,
        endsAtMs: null,
        resetAnchorMs: Date.parse("2026-12-21T05:00:00Z"),
        latestUsedPct: 30,
        latestSampleMs: nowMs,
      },
      {
        provider: "claude",
        source: "frankyhwiki@gmail.com",
        plan: "max20",
        monthlyCostUsd: 200,
        billingDay: 20,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: null,
        endsAtMs: null,
        resetAnchorMs: Date.parse("2026-12-16T01:00:00Z"),
        latestUsedPct: 100,
        latestSampleMs: nowMs,
      },
      {
        provider: "claude",
        source: "achselma08@gmail.com",
        plan: "max20",
        monthlyCostUsd: 200,
        billingDay: 30,
        billingDayInferred: true,
        upgradeTimeOfDayMs: 23 * HOUR_MS + 33 * 60_000,
        cancelledAtMs: null,
        endsAtMs: null,
        resetAnchorMs: Date.parse("2026-12-19T18:00:00Z"),
        latestUsedPct: 100,
        latestSampleMs: nowMs,
      },
    ];
  }

  test("recommends cancelling education.appdev, keeping 5-reset exits, and rotating lapsed slots onto $40/reset cycles", () => {
    const plan = planProviderSubscriptions("claude", makeFleet(), variableBurnCurve(), {
      nowMs,
      target: { min: 5, max: 6 },
      horizonDays: 75,
    });

    const bySource = new Map(plan.accounts.map((a) => [a.source, a]));
    expect(bySource.get("education.appdev@gmail.com")!.action).toBe("cancel");
    expect(bySource.get("nouicer.aniss@gmail.com")!.action).toBe("keep-cancelled");
    expect(bySource.get("achourouneselma@gmail.com")!.action).toBe("keep-cancelled");
    expect(bySource.get("oubaye.rouaki@gmail.com")!.action).toBe("keep-cancelled");
    expect(bySource.get("adel.khial@gmail.com")!.action).toBe("keep");
    expect(bySource.get("frankyhwiki@gmail.com")!.action).toBe("keep");

    // adel.khial enters a 5-reset cycle on Dec 26 and gets a scheduled cancel in the timeline
    const adelCancel = plan.schedule.find((s) => s.source === "adel.khial@gmail.com" && s.kind === "cancel");
    expect(adelCancel).toBeDefined();
    expect(adelCancel!.date).toBe("2026-12-26");

    // Resubscribe events are scheduled on 5-reset 1-mo ($40) or 9-reset 2-mo Feb bridge ($44.44) windows — never $50 traps
    const resubs = plan.schedule.filter((s) => s.kind === "resubscribe");
    expect(resubs.length).toBeGreaterThanOrEqual(2);
    for (const r of resubs) {
      expect(r.resetCount === 5 || r.resetCount === 9).toBe(true);
      expect(r.costPerReset!).toBeLessThan(45);
    }

    // Blended cost beats steady-state ($46.00/reset)
    expect(plan.plannedCostPerReset).not.toBeNull();
    expect(plan.plannedCostPerReset!).toBeLessThan(44.0);

    // Real-anchor cutoff note for achourouneselma and Feb 28-day warning are surfaced
    expect(plan.warnings.some((w) => w.includes("achourouneselma@gmail.com"))).toBe(true);
    expect(plan.warnings.some((w) => w.includes("Feb 2027 is 28 days"))).toBe(true);

    // Burn sprints surface tight expiry cliffs (Thu Dec 17 memo 12h, Sat Dec 19 oubaye 17h, Mon Jan 4 achourouneselma 12h)
    const memoSprint = plan.burnSprints.find(
      (b) => b.source === "memo.adel.khial@gmail.com" && b.kind === "expiry-cliff",
    );
    expect(memoSprint).toBeDefined();
    expect(memoSprint!.runwayHours).toBe(12);
    expect(memoSprint!.severity).toBe("high");
    expect(memoSprint!.backlogPct).toBeGreaterThan(20);
    expect(memoSprint!.requiredPctPerHour).toBeCloseTo(8.3, 1);

    const achSprint = plan.burnSprints.find(
      (b) => b.source === "achourouneselma@gmail.com" && b.kind === "expiry-cliff",
    );
    expect(achSprint).toBeDefined();
    expect(achSprint!.realAnchorRunwayHours).toBeGreaterThan(30);
  });

  test("projects plans into compact Board reminders and burnSprints with token burn estimates", () => {
    const curveWithTokens = buildDrainCurve(
      Array.from(
        { length: 21 * 24 },
        (_, i) => [2, 2, 2, 3, 4, 5, 6, 8, 9, 10, 8, 6, 4, 3, 3, 4, 6, 8, 9, 10, 7, 5, 3, 2][i % 24]!,
      ),
      21,
      5_500_000_000,
    );
    const plan = planProviderSubscriptions("claude", makeFleet(), curveWithTokens, {
      nowMs,
      target: { min: 5, max: 6 },
      horizonDays: 60,
    });
    const ops = extractBoardSubscriptionOps([plan], nowMs);

    // Immediate cancel reminder for education.appdev
    const cancelNow = ops.reminders.find((r) => r.account === "education.appdev@gmail.com" && r.action === "cancel");
    expect(cancelNow).toBeDefined();
    expect(cancelNow!.urgency).toBe("now");
    expect(cancelNow!.dueDate).toBe("2026-12-15");
    expect(cancelNow!.endsDate).toBe("2027-01-15");
    expect(cancelNow!.resetCount).toBe(5);
    expect(cancelNow!.costPerReset).toBeCloseTo(40.0, 1);

    // Passive "expires" events are excluded from operator reminders
    expect(
      ops.reminders.every((r) => r.action === "cancel" || r.action === "resubscribe" || r.action === "uncancel"),
    ).toBe(true);

    // Burn sprint includes required token burn derived from 5.5B tokens/quota-week
    const memoSprint = ops.burnSprints.find((b) => b.account === "memo.adel.khial@gmail.com");
    expect(memoSprint).toBeDefined();
    expect(memoSprint!.activeNow).toBe(false);
    expect(memoSprint!.requiredTokens).toBe(5_500_000_000);
    expect(memoSprint!.requiredTokensPerHour).toBeCloseTo(5_500_000_000 / 12, -5);
    expect(memoSprint!.backlogTokens!).toBeGreaterThan(1_000_000_000);

    // Provider filtering excludes non-matching providers
    const codexOnly = extractBoardSubscriptionOps([plan], nowMs, ["codex"]);
    expect(codexOnly.burnSprints).toEqual([]);
    expect(codexOnly.reminders).toEqual([]);
  });

  test("flags near-term weekly reset overflow when unburned quota exceeds normal remaining burn", () => {
    const account: PlanAccountInput = {
      provider: "claude",
      source: "overflow@example.com",
      plan: "max20",
      monthlyCostUsd: 200,
      billingDay: 26,
      billingDayInferred: false,
      upgradeTimeOfDayMs: null,
      cancelledAtMs: null,
      endsAtMs: null,
      // Weekly reset is only 8h away, with 90% quota still left!
      resetAnchorMs: nowMs + 8 * HOUR_MS,
      latestUsedPct: 10,
      latestSampleMs: nowMs,
    };
    const plan = planProviderSubscriptions("claude", [account], steadyBurnCurve(5.0), {
      nowMs,
      target: { min: 1, max: 1 },
      horizonDays: 14,
    });
    const sprint = plan.burnSprints.find((b) => b.kind === "reset-overflow");
    expect(sprint).toBeDefined();
    expect(sprint!.quotaPct).toBe(90);
    expect(sprint!.runwayHours).toBe(8);
    expect(sprint!.backlogPct).toBe(50);
    expect(sprint!.severity).toBe("high");
  });

  test("active sprints split normal vs at-risk by the last-hour burn, not the 21-day average", () => {
    const account: PlanAccountInput = {
      provider: "claude",
      source: "live@example.com",
      plan: "max20",
      monthlyCostUsd: 200,
      billingDay: 26,
      billingDayInferred: false,
      upgradeTimeOfDayMs: null,
      cancelledAtMs: null,
      endsAtMs: null,
      resetAnchorMs: nowMs + 8 * HOUR_MS,
      latestUsedPct: 10,
      latestSampleMs: nowMs,
    };
    const sprintAt = (currentBurnPctPerHour: number | null) =>
      planProviderSubscriptions("claude", [{ ...account, currentBurnPctPerHour }], steadyBurnCurve(5.0), {
        nowMs,
        target: { min: 1, max: 1 },
        horizonDays: 14,
      }).burnSprints.find((b) => b.kind === "reset-overflow")!;

    // 21-day average 5%/h → 40% normal, 50% at risk.
    const historical = sprintAt(null);
    expect(historical.normalPctPerHour).toBe(5);
    expect(historical.backlogPct).toBe(50);

    // Burning 8%/h right now → 64% normal, only 26% at risk.
    const live = sprintAt(8);
    expect(live.normalPctPerHour).toBe(8);
    expect(live.expectedNormalPct).toBe(64);
    expect(live.backlogPct).toBe(26);
    expect(live.paceMultiplier).toBeCloseTo(90 / 8 / 8, 1);
    expect(live.atRiskUsd).toBeLessThan(historical.atRiskUsd);
    // Whether the alert exists and how severe it is still follows the stable 21-day curve.
    expect(live.severity).toBe(historical.severity);

    // Fast enough to finish: nothing left at risk.
    expect(sprintAt(12).backlogPct).toBe(0);
    expect(sprintAt(12).atRiskUsd).toBe(0);

    // Idle last hour: all of it is at risk.
    const idle = sprintAt(0);
    expect(idle.backlogPct).toBe(90);
    expect(idle.paceMultiplier).toBe(0);
  });

  test("charges for a two-month resubscription land in separate months within the forecast", () => {
    const account = {
      ...makeFleet()[0]!,
      endsAtMs: Date.parse("2027-01-15T00:00:00Z"),
      cancelledAtMs: Date.parse("2027-01-05T00:00:00Z"),
      resetAnchorMs: Date.parse("2027-02-02T07:00:00Z"),
    };
    const forecast = (horizonDays: number) =>
      planProviderSubscriptions("claude", [account], buildDrainCurve([]), {
        nowMs: Date.parse("2027-02-01T09:00:00Z"),
        target: { min: 1, max: 1 },
        horizonDays,
        billingForecast: true,
      });
    expect(forecast(27).charges).toHaveLength(1);
    expect(forecast(28).charges).toEqual([
      { source: account.source, date: "2027-02-01", kind: "resubscribe" },
      { source: account.source, date: "2027-03-01", kind: "renewal" },
    ]);
  });

  test("the forecast budgets a restart now if waiting for a cheaper window would break the minimum", () => {
    const account = {
      ...makeFleet()[0]!,
      endsAtMs: Date.parse("2027-01-15T00:00:00Z"),
      cancelledAtMs: Date.parse("2027-01-05T00:00:00Z"),
      resetAnchorMs: Date.parse("2027-02-07T07:00:00Z"),
    };
    const opts = { nowMs: Date.parse("2027-02-01T09:00:00Z"), target: { min: 1, max: 1 }, horizonDays: 5 };
    const regular = planProviderSubscriptions("claude", [account], buildDrainCurve([]), opts);
    expect(regular.minActive).toBe(0);
    const forecast = planProviderSubscriptions("claude", [account], buildDrainCurve([]), {
      ...opts,
      billingForecast: true,
    });
    expect(forecast.minActive).toBe(1);
    expect(forecast.charges).toEqual([{ source: account.source, date: "2027-02-01", kind: "resubscribe" }]);
  });

  test("trims excess ongoing accounts down to targetMax", () => {
    const fleet = makeFleet().map((a) => ({ ...a, cancelledAtMs: null, endsAtMs: null }));
    const plan = planProviderSubscriptions("claude", fleet, variableBurnCurve(), {
      nowMs,
      target: { min: 2, max: 2 },
      horizonDays: 30,
    });
    const keptOngoing = plan.accounts.filter((a) => a.action === "keep");
    expect(keptOngoing.length).toBe(2);
  });

  test("recommends immediate resubscribe when active count is below targetMin and a lapsed slot hits 5 resets today", () => {
    const lapsedReady: PlanAccountInput = {
      provider: "claude",
      source: "lapsed@example.com",
      plan: "max20",
      monthlyCostUsd: 200,
      billingDay: 15,
      billingDayInferred: false,
      upgradeTimeOfDayMs: null,
      cancelledAtMs: Date.parse("2026-11-20T00:00:00Z"),
      endsAtMs: Date.parse("2026-12-15T00:00:00Z"),
      resetAnchorMs: Date.parse("2026-12-16T07:00:00Z"), // Wed 07:00Z -> Tue Dec 15 is ideal 5-reset day!
      latestUsedPct: 100,
      latestSampleMs: nowMs - DAY_MS,
    };
    const activeOne: PlanAccountInput = {
      provider: "claude",
      source: "active@example.com",
      plan: "max20",
      monthlyCostUsd: 200,
      billingDay: 20,
      billingDayInferred: false,
      upgradeTimeOfDayMs: null,
      cancelledAtMs: null,
      endsAtMs: null,
      resetAnchorMs: Date.parse("2026-12-19T18:00:00Z"),
      latestUsedPct: 20,
      latestSampleMs: nowMs,
    };
    const plan = planProviderSubscriptions("claude", [activeOne, lapsedReady], steadyBurnCurve(5.0), {
      nowMs,
      target: { min: 2, max: 2 },
      horizonDays: 30,
    });
    const rec = plan.accounts.find((a) => a.source === "lapsed@example.com")!;
    expect(rec.action).toBe("resubscribe");
    expect(rec.nextResubscribe?.startDate).toBe("2026-12-15");
    expect(rec.nextResubscribe?.resetCount).toBe(5);
  });

  test("never recommends uncancel for Antigravity (Google One) and schedules unpaid pause + resubscribe", () => {
    const accounts: PlanAccountInput[] = [
      {
        provider: "antigravity",
        source: "memo@example.com",
        plan: "ultra",
        monthlyCostUsd: 200,
        billingDay: 22,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: Date.parse("2026-12-11T22:00:00Z"),
        endsAtMs: Date.parse("2026-12-22T00:00:00Z"),
        resetAnchorMs: Date.parse("2026-12-22T15:30:00Z"),
        latestUsedPct: 0,
        latestSampleMs: nowMs,
      },
      {
        provider: "antigravity",
        source: "khial@example.com",
        plan: "ultra",
        monthlyCostUsd: 200,
        billingDay: 7,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: Date.parse("2026-12-11T22:00:00Z"),
        endsAtMs: Date.parse("2027-01-07T00:00:00Z"),
        resetAnchorMs: Date.parse("2026-12-22T15:30:00Z"),
        latestUsedPct: 0,
        latestSampleMs: nowMs,
      },
      {
        provider: "antigravity",
        source: "demo@example.com",
        plan: "ultra",
        monthlyCostUsd: 200,
        billingDay: 10,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: null,
        endsAtMs: null,
        resetAnchorMs: Date.parse("2026-12-17T09:10:00Z"),
        latestUsedPct: 95,
        latestSampleMs: nowMs,
      },
    ];
    const plan = planProviderSubscriptions("antigravity", accounts, steadyBurnCurve(1.0), {
      nowMs,
      target: { min: 2, max: 3 },
      horizonDays: 60,
    });
    for (const acc of plan.accounts) {
      expect(acc.action).not.toBe("uncancel");
    }
    const memo = plan.accounts.find((a) => a.source === "memo@example.com")!;
    expect(memo.action).toBe("keep-cancelled");
    const memoResub = plan.schedule.find((s) => s.source === "memo@example.com" && s.kind === "resubscribe");
    expect(memoResub).toBeDefined();
    expect(memoResub!.resetCount).toBe(5);
  });

  test("marks guaranteed unburnable quota as lost on 5h-limited expiry cliffs while keeping achievable sprints at 0 lost", () => {
    const accounts: PlanAccountInput[] = [
      {
        provider: "antigravity",
        source: "tight@example.com",
        plan: "ultra",
        monthlyCostUsd: 200,
        billingDay: 18,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: Date.parse("2026-12-10T00:00:00Z"),
        endsAtMs: Date.parse("2026-12-18T00:00:00Z"),
        // 12h runway before 00:00Z expiry => ceil(12/5) = 3 windows * 24% = 72% max burnable, 28% lost!
        resetAnchorMs: Date.parse("2026-12-17T12:00:00Z"),
        latestUsedPct: 80,
        latestSampleMs: nowMs,
        fiveHourSharePct: 24,
      },
      {
        provider: "antigravity",
        source: "achievable@example.com",
        plan: "ultra",
        monthlyCostUsd: 200,
        billingDay: 20,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: Date.parse("2026-12-10T00:00:00Z"),
        endsAtMs: Date.parse("2026-12-20T00:00:00Z"),
        // 32.5h runway => ceil(32.5/5) = 7 windows * 24% => 100% burnable, 0% lost!
        resetAnchorMs: Date.parse("2026-12-18T15:30:00Z"),
        latestUsedPct: 80,
        latestSampleMs: nowMs,
        fiveHourSharePct: 24,
      },
    ];
    const plan = planProviderSubscriptions("antigravity", accounts, steadyBurnCurve(1.0), {
      nowMs,
      target: { min: 1, max: 2 },
      horizonDays: 30,
    });
    const tight = plan.burnSprints.find((b) => b.source === "tight@example.com" && b.kind === "expiry-cliff")!;
    expect(tight).toBeDefined();
    expect(tight.sessionCapPctPerHour).toBe(4.8);
    expect(tight.maxBurnablePct).toBe(72);
    expect(tight.lostPct).toBe(28);
    expect(tight.lostUsd).toBeGreaterThan(0);
    expect(tight.atRiskUsd).toBeGreaterThan(0);

    const achievable = plan.burnSprints.find(
      (b) => b.source === "achievable@example.com" && b.kind === "expiry-cliff",
    )!;
    expect(achievable).toBeDefined();
    expect(achievable.sessionCapPctPerHour).toBe(4.8);
    expect(achievable.maxBurnablePct).toBe(100);
    expect(achievable.lostPct).toBe(0);
    expect(achievable.lostUsd).toBe(0);
  });

  test("an exhausted session resetting after expiry leaves only the weekly quota already used", () => {
    const nowMs = Date.parse("2026-12-17T22:00:00Z");
    const account: PlanAccountInput = {
      provider: "claude",
      source: "exhausted@example.com",
      plan: "max20",
      monthlyCostUsd: 200,
      billingDay: 18,
      billingDayInferred: false,
      upgradeTimeOfDayMs: null,
      cancelledAtMs: Date.parse("2026-12-11T22:00:00Z"),
      endsAtMs: Date.parse("2026-12-18T00:00:00Z"),
      resetAnchorMs: Date.parse("2026-12-17T12:00:00Z"),
      latestUsedPct: 10,
      latestSampleMs: nowMs,
      fiveHourSharePct: 35,
      latestFiveHourUsedPct: 100,
      latestFiveHourResetAtMs: Date.parse("2026-12-18T01:00:00Z"),
    };
    const curve = steadyBurnCurve(4);
    const plan = planProviderSubscriptions("claude", [account], curve, { nowMs });
    const rec = plan.accounts[0]!;
    expect(rec.currentCycle!.lastResetUsableFrac).toBeCloseTo(0.1, 4);
    expect(rec.currentCycle!.exitCostPerReset).toBeCloseTo(200 / 4.1, 2);
    expect(rec.action).toBe("uncancel");

    const forecast = planProviderSubscriptions("claude", [account], curve, {
      nowMs,
      billingForecast: true,
      horizonDays: 1,
    });
    expect(forecast.accounts[0]!.action).toBe("keep-cancelled");
    expect(forecast.charges.some((c) => c.kind === "renewal")).toBeFalse();

    // Where undoing cancellation isn't possible, the expiry sprint must agree with the cycle price.
    const locked = planProviderSubscriptions("antigravity", [{ ...account, provider: "antigravity" }], curve, {
      nowMs,
    });
    const sprint = locked.burnSprints.find((s) => s.kind === "expiry-cliff" && s.endMs === account.endsAtMs)!;
    expect(sprint.lostPct).toBe(90);
    expect(locked.accounts[0]!.currentCycle!.lastResetUsableFrac).toBeCloseTo(1 - sprint.lostPct / 100, 4);
  });

  test("only recommends uncancel on a tight 5-reset cliff when a 5-hour limit makes burning physically impossible", () => {
    const baseAccount: PlanAccountInput = {
      provider: "claude",
      source: "cliff@example.com",
      plan: "max20",
      monthlyCostUsd: 200,
      billingDay: 18,
      billingDayInferred: false,
      upgradeTimeOfDayMs: null,
      cancelledAtMs: Date.parse("2026-12-11T22:00:00Z"),
      endsAtMs: Date.parse("2026-12-18T00:00:00Z"),
      // 12h runway before 00:00Z expiry (Thu 12:00Z -> Fri 00:00Z)
      resetAnchorMs: Date.parse("2026-12-17T12:00:00Z"),
      latestUsedPct: 100,
      latestSampleMs: nowMs,
    };
    // Slow passive burn (4%/h => only 48% normal drain in 12h): should still keep-cancelled and emit a burn sprint!
    const slowCurve = steadyBurnCurve(4.0);

    // 1. No 5h limit => physically achievable => keep-cancelled + burn sprint, NEVER uncancel.
    const uncappedPlan = planProviderSubscriptions("claude", [baseAccount], slowCurve, {
      nowMs,
      target: { min: 1, max: 1 },
      horizonDays: 30,
    });
    expect(uncappedPlan.accounts[0]!.action).toBe("keep-cancelled");
    const uncappedSprint = uncappedPlan.burnSprints.find(
      (b) => b.source === "cliff@example.com" && b.kind === "expiry-cliff",
    );
    expect(uncappedSprint).toBeDefined();
    expect(uncappedSprint!.runwayHours).toBe(12);
    expect(uncappedSprint!.quotaPct).toBe(100);
    expect(uncappedSprint!.lostPct).toBe(0);

    // 2. 5h limit of 35%/window => 12h fits ceil(12/5) = 3 windows (not 2!) => 100% burnable => keep-cancelled + burn sprint.
    const threeWindowAchievable = planProviderSubscriptions(
      "claude",
      [{ ...baseAccount, fiveHourSharePct: 35 }],
      slowCurve,
      { nowMs, target: { min: 1, max: 1 }, horizonDays: 30 },
    );
    expect(threeWindowAchievable.accounts[0]!.action).toBe("keep-cancelled");
    expect(
      threeWindowAchievable.burnSprints.some((b) => b.source === "cliff@example.com" && b.kind === "expiry-cliff"),
    ).toBe(true);

    // 3. 5h limit of 15%/window => 3 windows = 45% max burnable (55% physically impossible) => uncancel!
    const impossiblePlan = planProviderSubscriptions("claude", [{ ...baseAccount, fiveHourSharePct: 15 }], slowCurve, {
      nowMs,
      target: { min: 1, max: 1 },
      horizonDays: 30,
    });
    expect(impossiblePlan.accounts[0]!.action).toBe("uncancel");
    expect(impossiblePlan.accounts[0]!.reason).toContain("5h cap");
    expect(impossiblePlan.accounts[0]!.reason).toContain("3 windows");
  });

  test("warns when provisioned slots are below the 5-reset rotation recommendation or min equals max", () => {
    const plan = planProviderSubscriptions("claude", makeFleet(), variableBurnCurve(), {
      nowMs,
      target: { min: 8, max: 8 },
      horizonDays: 60,
    });
    expect(plan.warnings.some((w) => w.includes("11–13 total slots (+3 to +5 over your 8)"))).toBe(true);
    expect(plan.warnings.some((w) => w.includes("raise max to 9"))).toBe(true);
  });
});

describe("5-hour session cap helpers", () => {
  test("maxBurnableFraction uses ceil(runway / 5h) windows when 5h-limited and 1.0 when uncapped", () => {
    expect(maxBurnableFraction(0, 25)).toBe(0);
    expect(maxBurnableFraction(12 * HOUR_MS, null)).toBe(1);
    expect(maxBurnableFraction(10 * HOUR_MS, 25)).toBeCloseTo(0.5, 5); // 2 windows
    expect(maxBurnableFraction(12 * HOUR_MS, 25)).toBeCloseTo(0.75, 5); // 3 windows
    expect(maxBurnableFraction(12 * HOUR_MS, 35)).toBe(1); // 3 windows * 35% = 105% -> 100%
  });
  test("measureFiveHourSharePct measures weekly % per full 5h window from paired samples", () => {
    const now = Date.parse("2026-12-15T16:00:00Z");
    const weekReset = Date.parse("2026-12-22T00:00:00Z");
    const sessReset = Date.parse("2026-12-15T15:00:00Z");
    const fiveHour = [
      { tsMs: Date.parse("2026-12-15T10:00:00Z"), usedPct: 10, resetAtMs: sessReset, plan: null },
      { tsMs: Date.parse("2026-12-15T13:00:00Z"), usedPct: 60, resetAtMs: sessReset + 1000, plan: null },
    ];
    const sevenDay = [
      { tsMs: Date.parse("2026-12-15T10:00:00Z"), usedPct: 20, resetAtMs: weekReset, plan: null },
      { tsMs: Date.parse("2026-12-15T13:00:00Z"), usedPct: 32.5, resetAtMs: weekReset, plan: null },
    ];
    // +50% of 5h window used +12.5% of week => 25% of week per full 5h window.
    expect(measureFiveHourSharePct(fiveHour, sevenDay, now)).toBe(25);
  });

  test("computeFiveHourBurnCap accounts for partially-used active 5h windows", () => {
    const now = Date.parse("2026-12-15T16:00:00Z");
    // 3h left until expiry, 40% weekly quota left, current 5h window is 80% used and resets AFTER expiry.
    const cap = computeFiveHourBurnCap({
      quotaPct: 40,
      startMs: now - HOUR_MS,
      endMs: now + 3 * HOUR_MS,
      nowMs: now,
      fiveHourSharePct: 25,
      latestFiveHourUsedPct: 80,
      latestFiveHourResetAtMs: now + 4 * HOUR_MS,
    });
    expect(cap.sessionCapPctPerHour).toBe(5);
    expect(cap.maxBurnablePct).toBe(5);
    expect(cap.lostPct).toBe(35);
  });

  test("marks impossible short-runway burn as lost even when a fresh 5h window has room", () => {
    const now = Date.parse("2026-12-31T09:04:00Z");
    const end = Date.parse("2026-12-31T09:10:00Z"); // 6m left -> 160%/h required for 16% quota
    const fiveHourCapped = computeFiveHourBurnCap({
      quotaPct: 16,
      startMs: now,
      endMs: end,
      nowMs: now,
      fiveHourSharePct: 25.5,
      latestFiveHourUsedPct: 10,
      latestFiveHourResetAtMs: now + 4 * HOUR_MS,
      currentBurnPctPerHour: 3.5,
    });
    expect(fiveHourCapped.sessionCapPctPerHour).toBe(5.1);
    expect(fiveHourCapped.maxBurnablePct).toBeCloseTo(2.5, 4);
    expect(fiveHourCapped.lostPct).toBeCloseTo(13.5, 4);

    // Without a 5h cap, an impossible 160%/h pace still marks the unburnable remainder as lost.
    const uncapped = computeFiveHourBurnCap({
      quotaPct: 16,
      startMs: now,
      endMs: end,
      nowMs: now,
      fiveHourSharePct: null,
      currentBurnPctPerHour: 3.5,
    });
    expect(uncapped.sessionCapPctPerHour).toBeNull();
    expect(uncapped.maxBurnablePct).toBeCloseTo(2.5, 4);
    expect(uncapped.lostPct).toBeCloseTo(13.5, 4);

    // maxBurnableFraction caps tiny runways and short partial tails after a 5h boundary.
    expect(maxBurnableFraction(6 * 60_000, 25.5)).toBeCloseTo(0.025, 4);
    expect(maxBurnableFraction(10 * HOUR_MS + 6 * 60_000, 25)).toBeCloseTo(0.525, 4);
  });

  test("reset-overflow sprint with 5m left marks unburnable quota as lost in USD and tokens", () => {
    const now = Date.parse("2026-12-31T09:04:15Z");
    const reset = Date.parse("2026-12-31T09:10:00Z"); // 5m45s left, 16% quota => ~167%/h
    const account: PlanAccountInput = {
      provider: "antigravity",
      source: "memo.developer.demo@gmail.com",
      plan: "ultra",
      monthlyCostUsd: 200,
      billingDay: 15,
      billingDayInferred: false,
      upgradeTimeOfDayMs: null,
      cancelledAtMs: null,
      endsAtMs: null,
      resetAnchorMs: reset,
      latestUsedPct: 84,
      latestSampleMs: now,
      fiveHourSharePct: 25.5,
      latestFiveHourUsedPct: 20,
      latestFiveHourResetAtMs: now + 4 * HOUR_MS,
      currentBurnPctPerHour: 3.5,
    };
    const curve = buildDrainCurve(Array(72).fill(3.5), 21, 4_380_000_000);
    const plan = planProviderSubscriptions("antigravity", [account], curve, { nowMs: now });
    const sprint = plan.burnSprints.find((b) => b.kind === "reset-overflow")!;
    expect(sprint).toBeDefined();
    expect(sprint.sessionCapPctPerHour).toBe(5.1);
    expect(sprint.lostPct).toBeGreaterThanOrEqual(13);
    expect(sprint.lostUsd).toBeGreaterThan(5);
    expect(sprint.lostTokens).toBeGreaterThan(500_000_000);
    expect(sprint.atRiskUsd).toBeLessThan(2);
    expect(sprint.severity).toBe("high");
  });

  test("computeFiveHourBurnCap respects higher live burn rates when not blocked by 5h cap", () => {
    const now = Date.parse("2026-12-31T09:00:00Z");
    const cap = computeFiveHourBurnCap({
      quotaPct: 30,
      startMs: now,
      endMs: now + HOUR_MS,
      nowMs: now,
      fiveHourSharePct: null,
      currentBurnPctPerHour: 30,
    });
    expect(cap.lostPct).toBe(0);
    expect(cap.maxBurnablePct).toBeNull();
  });
});

describe("recommendedSlotsForTarget", () => {
  test("returns empirically calibrated slot counts and overlap guidance", () => {
    expect(recommendedSlotsForTarget(0, 1)).toBeNull();
    expect(recommendedSlotsForTarget(5, 4)).toBeNull();
    expect(recommendedSlotsForTarget(1, 2)).toEqual({ minSlots: 2, idealSlots: 3, needsOverlapBand: false });
    expect(recommendedSlotsForTarget(2, 3)).toEqual({ minSlots: 3, idealSlots: 4, needsOverlapBand: false });
    expect(recommendedSlotsForTarget(5, 6)).toEqual({ minSlots: 8, idealSlots: 9, needsOverlapBand: false });
    expect(recommendedSlotsForTarget(7, 8)).toEqual({ minSlots: 10, idealSlots: 11, needsOverlapBand: false });
    expect(recommendedSlotsForTarget(8, 9)).toEqual({ minSlots: 11, idealSlots: 13, needsOverlapBand: false });
    expect(recommendedSlotsForTarget(8, 8)).toEqual({ minSlots: 11, idealSlots: 13, needsOverlapBand: true });
  });
});

describe("resubscribe cost consistency", () => {
  test("slow idle burn does not inflate costPerReset or skip 5-reset Antigravity resubscribes when 5h-burnable", () => {
    const slowCurve = steadyBurnCurve(0.9);
    const win = findBestResubscribeWindow(
      Date.parse("2026-12-22T00:00:00Z"),
      Date.parse("2026-12-22T15:30:00Z"),
      200,
      slowCurve,
      40,
      { allowTwoMonthBridge: true, fiveHourSharePct: 24.5 },
    )!;
    expect(win.months).toBe(1);
    expect(win.startDate).toBe("2026-12-22");
    expect(win.endDate).toBe("2027-01-22");
    expect(win.resetCount).toBe(5);
    expect(win.lastResetUsableFrac).toBe(1);
    expect(win.costPerReset).toBeCloseTo(40.0, 2);
  });
});

describe("Antigravity reset-on-resubscribe", () => {
  const curve = steadyBurnCurve(1.0);

  test("starts a 5-reset cycle immediately on any 30/31-day month without needing historical reset_at", () => {
    const decWin = findBestResubscribeWindow(Date.parse("2026-12-29T12:00:00Z"), null, 200, curve, 40, {
      resetsOnResubscribe: true,
    })!;
    expect(decWin.startDate).toBe("2026-12-29");
    expect(decWin.endDate).toBe("2027-01-29");
    expect(decWin.resetCount).toBe(5);
    expect(decWin.lastResetRunwayHours).toBe(60);
    expect(decWin.costPerReset).toBeCloseTo(40.0, 2);
    expect(decWin.beforeResetLabel).toBeNull();

    const aprWin = findBestResubscribeWindow(Date.parse("2027-04-10T12:00:00Z"), null, 200, curve, 40, {
      resetsOnResubscribe: true,
    })!;
    expect(aprWin.startDate).toBe("2027-04-10");
    expect(aprWin.endDate).toBe("2027-05-10");
    expect(aprWin.resetCount).toBe(5);
    expect(aprWin.lastResetRunwayHours).toBe(36);
    expect(aprWin.costPerReset).toBeCloseTo(40.0, 2);

    // Non-5-minute boundary start time rounds up so the first reset is never dropped.
    const oddMinWin = findBestResubscribeWindow(Date.parse("2026-12-29T12:01:30Z"), null, 200, curve, 40, {
      resetsOnResubscribe: true,
    })!;
    expect(oddMinWin.startDate).toBe("2026-12-29");
    expect(oddMinWin.resetCount).toBe(5);
    expect(oddMinWin.resets[0]).toBe(Date.parse("2026-12-29T12:05:00Z"));
  });

  test("accounts for actual start time on tight 29-day cutoffs (Jan 30 19:00Z with 24% 5h cap)", () => {
    // Only 5h runway before Feb 28 00:00Z cutoff => 1 window * 24% = 24% burnable => $47.17/reset.
    const tightOnly = findBestResubscribeWindow(Date.parse("2027-01-30T19:00:00Z"), null, 200, curve, 0, {
      resetsOnResubscribe: true,
      fiveHourSharePct: 24,
    })!;
    expect(tightOnly.startDate).toBe("2027-01-30");
    expect(tightOnly.resetCount).toBe(5);
    expect(tightOnly.lastResetRunwayHours).toBe(5);
    expect(tightOnly.lastResetUsableFrac).toBeCloseTo(0.24, 2);
    expect(tightOnly.costPerReset).toBeCloseTo(200 / 4.24, 2);

    // With a 40-day lookahead, skips the tight Jan 30 cliff for Mar 1's clean $40/reset window.
    const fullSearch = findBestResubscribeWindow(Date.parse("2027-01-30T19:00:00Z"), null, 200, curve, 40, {
      resetsOnResubscribe: true,
      fiveHourSharePct: 24,
    })!;
    expect(fullSearch.startDate).toBe("2027-03-01");
    expect(fullSearch.costPerReset).toBeCloseTo(40.0, 2);
  });

  test("still avoids 28-day February trap when reset starts on resubscribe", () => {
    const marWin = findBestResubscribeWindow(Date.parse("2027-02-05T12:00:00Z"), null, 200, curve, 40, {
      resetsOnResubscribe: true,
    })!;
    expect(marWin.startDate).toBe("2027-03-01");
    expect(marWin.endDate).toBe("2027-04-01");
    expect(marWin.resetCount).toBe(5);
    expect(marWin.costPerReset).toBeCloseTo(40.0, 2);

    // Within a short lookahead inside Feb, falls back to a 2-month 9-reset bridge ($44.44/reset) over $50 4-reset.
    const bridgeWin = findBestResubscribeWindow(Date.parse("2027-02-05T12:00:00Z"), null, 200, curve, 6, {
      resetsOnResubscribe: true,
      allowTwoMonthBridge: true,
    })!;
    expect(bridgeWin.months).toBe(2);
    expect(bridgeWin.startDate).toBe("2027-02-05");
    expect(bridgeWin.endDate).toBe("2027-04-05");
    expect(bridgeWin.resetCount).toBe(9);
    expect(bridgeWin.costPerReset).toBeCloseTo(400 / 9, 2);
  });

  test("resubscribes lapsed Antigravity immediately below targetMin regardless of stale or missing resetAnchorMs", () => {
    const now = Date.parse("2026-12-29T12:00:00Z"); // Tuesday
    const accounts: PlanAccountInput[] = [
      {
        provider: "antigravity",
        source: "active@example.com",
        plan: "ultra",
        monthlyCostUsd: 200,
        billingDay: 10,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: null,
        endsAtMs: null,
        resetAnchorMs: Date.parse("2026-12-29T12:00:00Z"),
        latestUsedPct: 40,
        latestSampleMs: now,
      },
      {
        provider: "antigravity",
        source: "lapsed-stale@example.com",
        plan: "ultra",
        monthlyCostUsd: 200,
        billingDay: 15,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: Date.parse("2026-12-01T00:00:00Z"),
        endsAtMs: Date.parse("2026-12-15T00:00:00Z"),
        // Stale Monday reset would have forced waiting 6 days until Jan 4 under fixed-phase logic.
        resetAnchorMs: Date.parse("2026-12-14T15:00:00Z"),
        latestUsedPct: 0,
        latestSampleMs: Date.parse("2026-12-14T00:00:00Z"),
      },
      {
        provider: "antigravity",
        source: "lapsed-fresh@example.com",
        plan: "ultra",
        monthlyCostUsd: 200,
        billingDay: 1,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: Date.parse("2026-12-01T00:00:00Z"),
        endsAtMs: Date.parse("2026-12-10T00:00:00Z"),
        resetAnchorMs: null,
        latestUsedPct: null,
        latestSampleMs: null,
      },
    ];

    const plan = planProviderSubscriptions("antigravity", accounts, curve, {
      nowMs: now,
      target: { min: 2, max: 3 },
      horizonDays: 45,
    });
    const stale = plan.accounts.find((a) => a.source === "lapsed-stale@example.com")!;
    const fresh = plan.accounts.find((a) => a.source === "lapsed-fresh@example.com")!;
    expect(stale.resetLabel).toBe("on resub");
    expect(fresh.resetLabel).toBe("on resub");
    expect(stale.nextResubscribe?.startDate).toBe("2026-12-29");
    expect(fresh.nextResubscribe?.startDate).toBe("2026-12-29");
    // Immediate resubscribe today to restore targetMin = 2 without starving the pool.
    expect(plan.accounts.some((a) => a.action === "resubscribe")).toBe(true);
    const firstResub = plan.schedule.find((s) => s.kind === "resubscribe")!;
    expect(firstResub.date).toBe("2026-12-29");
    expect(firstResub.resetCount).toBe(5);
    expect(firstResub.runwayHours).toBe(60);
  });

  test("spreads three lapsed Antigravity slots across distinct weekdays instead of stacking them on day 0", () => {
    const now = Date.parse("2026-12-29T00:00:00Z"); // Tuesday 00:00Z
    const makeLapsed = (source: string): PlanAccountInput => ({
      provider: "antigravity",
      source,
      plan: "ultra",
      monthlyCostUsd: 200,
      billingDay: 15,
      billingDayInferred: false,
      upgradeTimeOfDayMs: null,
      cancelledAtMs: Date.parse("2026-12-01T00:00:00Z"),
      endsAtMs: Date.parse("2026-12-15T00:00:00Z"),
      resetAnchorMs: Date.parse("2026-12-15T00:00:00Z"),
      latestUsedPct: 0,
      latestSampleMs: Date.parse("2026-12-14T00:00:00Z"),
    });
    const plan = planProviderSubscriptions(
      "antigravity",
      [makeLapsed("a@example.com"), makeLapsed("b@example.com"), makeLapsed("c@example.com")],
      curve,
      { nowMs: now, target: { min: 1, max: 3 }, horizonDays: 30 },
    );
    const resubs = plan.schedule.filter((s) => s.kind === "resubscribe");
    expect(resubs.map((s) => s.date)).toEqual(["2026-12-29", "2027-01-01", "2027-01-03"]);
    expect(plan.staggerTarget.maxGapHours).toBe(72);
    expect(plan.minActive).toBe(1);
  });

  test("picks optimal stagger weekday when filling Antigravity above targetMin and updates target stagger", () => {
    const now = Date.parse("2026-12-29T12:00:00Z"); // Tuesday
    const accounts: PlanAccountInput[] = [
      {
        provider: "antigravity",
        source: "active-tue@example.com",
        plan: "ultra",
        monthlyCostUsd: 200,
        billingDay: 10,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: null,
        endsAtMs: null,
        // Active slot resets Tuesday 12:00Z (36h from Mon 00:00Z).
        resetAnchorMs: Date.parse("2026-12-29T12:00:00Z"),
        latestUsedPct: 30,
        latestSampleMs: now,
      },
      {
        provider: "antigravity",
        source: "lapsed-old-tue@example.com",
        plan: "ultra",
        monthlyCostUsd: 200,
        billingDay: 22,
        billingDayInferred: false,
        upgradeTimeOfDayMs: null,
        cancelledAtMs: Date.parse("2026-12-10T00:00:00Z"),
        endsAtMs: Date.parse("2026-12-22T00:00:00Z"),
        // Stale Tuesday anchor; without floating reset this would stack another Tuesday reset (168h gap).
        resetAnchorMs: Date.parse("2026-12-22T12:00:00Z"),
        latestUsedPct: 0,
        latestSampleMs: Date.parse("2026-12-21T00:00:00Z"),
      },
    ];

    const plan = planProviderSubscriptions("antigravity", accounts, curve, {
      nowMs: now,
      target: { min: 1, max: 2 },
      horizonDays: 30,
    });
    const resub = plan.schedule.find((s) => s.source === "lapsed-old-tue@example.com" && s.kind === "resubscribe")!;
    expect(resub).toBeDefined();
    // Opposite side of the 168h week from Tue 12:00Z (36h) is Sat 00:00Z (120h -> 84h gap!).
    expect(resub.date).toBe("2027-01-02");
    expect(resub.resetCount).toBe(5);
    expect(resub.runwayHours).toBe(72);
    expect(plan.staggerTarget.maxGapHours).toBeLessThanOrEqual(84);
  });
});

describe("computeStagger", () => {
  test("computes circular max gap across 168h week", () => {
    // Mon 05Z (5), Wed 01Z (49), Thu 12Z (84), Sat 18Z (138) => gaps: 44, 35, 54, 35
    const s = computeStagger([5, 49, 84, 138], ["Mon 05Z", "Wed 01Z", "Thu 12Z", "Sat 18Z"]);
    expect(s.maxGapHours).toBe(54);
    expect(s.slots).toEqual(["Mon 05Z", "Wed 01Z", "Thu 12Z", "Sat 18Z"]);
  });

  test("returns 168h max gap when all active slots share the exact same reset phase", () => {
    const s = computeStagger([24, 24, 24], ["Tue 00Z", "Tue 00Z", "Tue 00Z"]);
    expect(s.maxGapHours).toBe(168);
  });
});
