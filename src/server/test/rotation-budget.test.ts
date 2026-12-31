import { expect, test } from "bun:test";
import {
  buildDrainCurve,
  extractBoardSubscriptionOps,
  type PlanAccountInput,
  planProviderSubscriptions,
} from "../subscription-plan.ts";

const nowMs = Date.parse("2027-01-01T12:00Z");
const budget = { monthlyUsd: 270, maxGapDays: 1, startsOn: "2026-12-27" };
const target = { min: 1, max: 2, budget };
const quiet = buildDrainCurve([]);
const active: PlanAccountInput = {
  provider: "antigravity",
  source: "active",
  plan: "ultra",
  billingDay: 10,
  billingDayInferred: false,
  upgradeTimeOfDayMs: null,
  monthlyCostUsd: 200,
  resetAnchorMs: Date.parse("2026-12-31T09:10Z"),
  cancelledAtMs: null,
  endsAtMs: null,
  latestUsedPct: null,
  latestSampleMs: null,
  fiveHourSharePct: 25,
};
const ending = {
  ...active,
  source: "ending",
  billingDay: 7,
  resetAnchorMs: Date.parse("2026-12-29T15:30Z"),
  cancelledAtMs: Date.parse("2026-12-20"),
  endsAtMs: Date.parse("2027-01-07"),
};
const lapsed = {
  ...active,
  source: "lapsed",
  billingDay: 14,
  resetAnchorMs: Date.parse("2026-12-29T18:30Z"),
  cancelledAtMs: Date.parse("2026-11-30"),
  endsAtMs: Date.parse("2026-12-14"),
};
const fleet = [active, ending, lapsed];

test("carry funds into two January purchases and cover a 28-day February without a four-reset term", () => {
  const plan = planProviderSubscriptions("antigravity", fleet, quiet, { nowMs, target, horizonDays: 364 });
  expect(plan.budget).toMatchObject({
    days: 365,
    availableUsd: 540,
    plannedUsd: 2400,
    shortfallDays: 1,
    overlapDays: 17,
    longestGapDays: 1,
    firstBreach: null,
  });
  const buys = plan.schedule.filter((s) => s.kind === "resubscribe");
  expect(buys).toHaveLength(12);
  expect(buys.every((s) => s.resetCount === 5 && s.costPerReset === 40 && s.activeAfter <= 2)).toBeTrue();
  expect(plan.charges.map((c) => c.date)).toEqual(buys.map((s) => s.date));
  expect(buys.slice(0, 3).map((s) => s.cycleLabel)).toEqual([
    "2027-01-10..2027-02-10",
    "2027-01-30..2027-02-28",
    "2027-03-01..2027-04-01",
  ]);
  const { reminders } = extractBoardSubscriptionOps([plan], nowMs);
  expect(reminders.find((r) => r.dueDate === "2027-01-30")).toMatchObject({
    action: "resubscribe",
    timingHint: null,
    resetCount: 5,
  });
  expect(reminders.find((r) => r.action === "cancel")?.account).toBe("active");

  // Spare cash alone never fills Max. The shorter card forecast has the same dates.
  const rich = planProviderSubscriptions("antigravity", fleet, quiet, {
    nowMs,
    target: { ...target, budget: { ...budget, monthlyUsd: 5000 } },
    billingForecast: true,
    horizonDays: 89,
  });
  expect(rich.charges).toEqual(plan.charges.filter((c) => c.date < "2027-04-01"));
});

test("a budget uses a fresh reset clock only for providers that restart it", () => {
  for (const resetAnchorMs of [null, lapsed.resetAnchorMs]) {
    const slot = { ...lapsed, resetAnchorMs };
    const plan = planProviderSubscriptions("antigravity", [slot], quiet, { nowMs, target, horizonDays: 10 });
    expect(plan.accounts[0]?.nextResubscribe?.resets[0]).toBe(nowMs);
    expect(plan.charges).toEqual([{ source: "lapsed", kind: "resubscribe", date: "2027-01-01" }]);
    expect(plan.warnings).toEqual([]);
  }
  const fixed = fleet.map((account) => ({ ...account, provider: "claude" }));
  const plan = planProviderSubscriptions("claude", fixed, quiet, { nowMs, target, horizonDays: 364 });
  expect(plan.budget).toMatchObject({ plannedUsd: 2600, shortfallDays: 3, overlapDays: 38, firstBreach: null });
  expect(extractBoardSubscriptionOps([plan], nowMs).reminders.find((r) => r.dueDate === "2027-01-28")).toMatchObject({
    action: "resubscribe",
    timingHint: "before Thu 09:10Z",
    resetCount: 5,
  });
});

test("a restart with five usable resets cannot be replaced by a renewal with a short final reset", () => {
  const slot = { ...active, resetAnchorMs: Date.parse("2027-01-12T21:00Z") };
  const plan = planProviderSubscriptions("antigravity", [slot], quiet, { nowMs, target, horizonDays: 10 });
  expect(plan.accounts[0]?.nextCycle).toMatchObject({ resetCount: 5, lastResetUsableFrac: 0.25 });
  expect(plan.accounts[0]?.action).toBe("cancel");
  expect(plan.accounts[0]?.nextResubscribe?.lastResetUsableFrac).toBe(1);
  expect(plan.charges).toEqual([{ source: "active", kind: "resubscribe", date: "2027-01-10" }]);
});

test("a natural five-reset renewal is kept and charged exactly once across planning horizons", () => {
  const renewing = { ...active, billingDay: 11, resetAnchorMs: ending.resetAnchorMs };
  for (const horizonDays of [7, 30, 50]) {
    const plan = planProviderSubscriptions("antigravity", [renewing], quiet, { nowMs, target, horizonDays });
    expect(plan.accounts[0]?.action).toBe("keep");
    expect(plan.charges).toEqual(horizonDays === 7 ? [] : [{ source: "active", date: "2027-01-11", kind: "renewal" }]);
    expect(plan.budget?.plannedUsd).toBe(plan.charges.length * 200);
    if (horizonDays > 7) expect(plan.schedule[0]).toMatchObject({ kind: "cancel", date: "2027-01-11", resetCount: 5 });
  }
});

test("no guessed resets, short final reset or February bridge even to meet a hard minimum", () => {
  for (const slot of [
    lapsed,
    { ...lapsed, provider: "claude", resetAnchorMs: null },
    { ...lapsed, fiveHourSharePct: 1 },
  ]) {
    const feb = slot === lapsed;
    const start = feb ? "2027-02-01" : "2027-01-11";
    const plan = planProviderSubscriptions(slot.provider, [slot], quiet, {
      nowMs: Date.parse(`${start}T12:00Z`),
      billingForecast: true,
      horizonDays: feb ? 27 : 10,
      target: { ...target, budget: { ...budget, maxGapDays: 0 } },
    });
    expect(plan.charges).toHaveLength(0);
    expect(plan.budget).toMatchObject({ firstBreach: start, longestGapDays: feb ? 28 : 11, plannedUsd: 0 });
    expect(plan.warnings.join(" ")).toContain("exceeds the gap limit");
  }
});

test("lapsed accounts can start today but cannot borrow next month's money", () => {
  const start = Date.parse("2027-01-12T12:00Z");
  const run = (monthlyUsd: number) =>
    planProviderSubscriptions("antigravity", [lapsed], quiet, {
      nowMs: start,
      horizonDays: 10,
      target: { ...target, budget: { ...budget, startsOn: "2027-01-12", monthlyUsd } },
    });
  const enough = run(200);
  expect(enough.accounts[0]?.action).toBe("resubscribe");
  expect(enough.charges).toEqual([{ source: "lapsed", kind: "resubscribe", date: "2027-01-12" }]);
  expect(enough.budget).toMatchObject({ plannedUsd: 200, overlapDays: 0, shortfallDays: 0 });
  const short = run(199.99);
  expect(short.charges).toHaveLength(0);
  expect(short.budget).toMatchObject({ plannedUsd: 0, firstBreach: "2027-01-13" });
});

test("measured demand can use surplus only after funding coverage, within the rolling annual cap", () => {
  const run = (pct: number) =>
    planProviderSubscriptions("antigravity", fleet, buildDrainCurve(Array(504).fill(pct)), {
      nowMs,
      target,
      horizonDays: 364,
    });
  const baseline = run(0.2);
  const busy = run(2);
  expect(busy.charges.length).toBeGreaterThan(baseline.charges.length);
  for (const c of baseline.charges) expect(busy.charges).toContainEqual(c);
  expect(busy.budget?.firstBreach).toBeNull();
  expect(busy.budget!.plannedUsd).toBeLessThanOrEqual(12 * budget.monthlyUsd);
  expect(busy.charges.length * 200).toBe(busy.budget!.plannedUsd);
  expect(busy.schedule.every((s) => s.activeAfter <= 2)).toBeTrue();
});

test("three-account coverage allows at most one simultaneous extra term with measured demand", () => {
  const slots = Array.from({ length: 7 }, (_, day) => ({
    ...lapsed,
    provider: "claude",
    source: String(day),
    resetAnchorMs: Date.UTC(2027, 2, 1 + day, 9, 10),
  }));
  const opts = {
    nowMs: Date.parse("2027-03-01"),
    horizonDays: 89,
    target: { min: 3, max: 4, budget: { monthlyUsd: 800, maxGapDays: 1 } },
  };
  const baseline = planProviderSubscriptions("claude", slots, quiet, opts);
  const busy = planProviderSubscriptions("claude", slots, buildDrainCurve(Array(504).fill(3)), opts);
  expect(baseline.budget?.firstBreach).toBeNull();
  // Two synchronized renewals can otherwise leave almost all of February below target.
  const year = planProviderSubscriptions("claude", slots, quiet, { ...opts, horizonDays: 364 });
  expect(year.budget!.longestGapDays).toBeLessThanOrEqual(4);
  expect(year.budget!.firstBreach).not.toBeNull();
  expect(year.budget!.plannedUsd).toBeLessThanOrEqual(12 * 800);
  expect(busy.budget!.plannedUsd).toBeLessThanOrEqual(2400);
  expect(busy.budget!.overlapDays).toBeGreaterThan(baseline.budget!.overlapDays);
  expect(busy.schedule.every((s) => s.activeAfter <= 4)).toBeTrue();
  for (const month of [3, 4, 5]) {
    const charges = busy.charges.filter((c) => new Date(c.date).getUTCMonth() < month);
    expect(charges.length * 200).toBeLessThanOrEqual((month - 2) * 800);
  }
});
