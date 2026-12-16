import { describe, expect, test } from "bun:test";
import {
  accountEquivalentUnits,
  buildChangeEvents,
  computeHolderMonthSummary,
  computeHolderOverview,
  parseIsoDate,
  summarizePoolSupply,
  type AllocationRow,
  type HolderRow,
} from "../holders.ts";
import type { AccountSummary } from "../subscriptions.ts";

const HOLDERS: HolderRow[] = [
  { id: "memo", name: "Memo", isRemainder: false, note: null, createdAt: "2026-10-01T00:00:00.000Z" },
  { id: "taalimup", name: "TaalimUP", isRemainder: false, note: null, createdAt: "2026-10-01T00:00:00.000Z" },
  {
    id: "speed-transfer",
    name: "Speed Transfer",
    isRemainder: false,
    note: null,
    createdAt: "2026-10-01T00:00:00.000Z",
  },
  { id: "wizuit", name: "Wizuit", isRemainder: true, note: "Company remainder", createdAt: "2026-10-01T00:00:00.000Z" },
];

function makeSub(
  provider: string,
  source: string,
  plan: string,
  monthlyCostUsd: number,
  endsAt: string | null = null,
  ignored = false,
): AccountSummary {
  return {
    provider,
    source,
    plan,
    monthlyCostUsd,
    billingDay: 1,
    billingDayInferred: false,
    ignored,
    configured: true,
    cancelledAt: endsAt ? "2026-12-10T00:00:00.000Z" : null,
    endsAt,
    events: 100,
    quotaWeeks: 1,
    subCostUsd: 50,
    apiCostUsd: 500,
    currentCycle: null,
  };
}

describe("holders engine", () => {
  test("accountEquivalentUnits maps tiers consistently with pools", () => {
    expect(accountEquivalentUnits("claude", "max20", 200)).toBe(1);
    expect(accountEquivalentUnits("claude", "max5", 100)).toBe(0.5);
    expect(accountEquivalentUnits("claude", "pro", 20)).toBe(0.1);
    expect(accountEquivalentUnits("codex", "pro", 200)).toBe(1);
    expect(accountEquivalentUnits("antigravity", "ultra", 200)).toBe(1);
    expect(accountEquivalentUnits("antigravity", "free", 0)).toBe(0);
  });

  test("parseIsoDate validates calendar dates strictly", () => {
    expect(parseIsoDate("2026-12-15")).toBe("2026-12-15");
    expect(() => parseIsoDate("2026-02-30")).toThrow();
    expect(() => parseIsoDate("15/12/2026")).toThrow();
  });

  test("summarizePoolSupply separates active vs continuing seats and ignores expired/ignored", () => {
    const nowMs = Date.parse("2026-12-15T12:00:00Z");
    const subs = [
      makeSub("claude", "a1", "max20", 200, null),
      makeSub("claude", "a2", "max20", 200, "2026-12-18T00:00:00Z"), // cancelling
      makeSub("claude", "a3", "max5", 100, null),
      makeSub("claude", "a4", "max20", 200, "2026-12-10T00:00:00Z"), // already expired
      makeSub("claude", "a5", "max20", 200, null, true), // ignored
      makeSub("codex", "c1", "pro", 200, null),
    ];
    const supply = summarizePoolSupply(subs, nowMs);
    const claude = supply.get("claude")!;
    expect(claude.activeAccounts).toBe(3);
    expect(claude.cancellingAccounts).toBe(1);
    expect(claude.activeSeats).toBe(2.5);
    expect(claude.continuingSeats).toBe(1.5);
    expect(claude.activeMonthlyCostUsd).toBe(500);
    expect(claude.unitMonthlyCostUsd).toBe(200);
    expect(supply.get("codex")!.activeSeats).toBe(1);
  });

  test("computeHolderOverview splits shared accounts and routes unallocated supply to remainder holder", () => {
    const nowMs = Date.parse("2026-12-15T12:00:00Z");
    const supply = summarizePoolSupply(
      [
        makeSub("claude", "c1", "max20", 200),
        makeSub("claude", "c2", "max20", 200),
        makeSub("claude", "c3", "max20", 200),
        makeSub("claude", "c4", "max20", 200),
        makeSub("claude", "c5", "max20", 200),
        makeSub("claude", "c6", "max20", 200, "2026-12-20T00:00:00Z"),
        makeSub("codex", "x1", "pro", 200),
      ],
      nowMs,
    );
    const allocations: AllocationRow[] = [
      { holderId: "memo", provider: "claude", effectiveFrom: "2026-10-20", seats: 3, note: null },
      { holderId: "taalimup", provider: "claude", effectiveFrom: "2026-10-20", seats: 1, note: null },
      { holderId: "speed-transfer", provider: "claude", effectiveFrom: "2026-11-20", seats: 1, note: null },
      { holderId: "memo", provider: "codex", effectiveFrom: "2026-10-04", seats: 0.5, note: null },
      { holderId: "memo", provider: "codex", effectiveFrom: "2026-12-04", seats: 0.25, note: "4-way split" },
      { holderId: "taalimup", provider: "codex", effectiveFrom: "2026-12-04", seats: 0.25, note: "4-way split" },
      { holderId: "speed-transfer", provider: "codex", effectiveFrom: "2026-12-04", seats: 0.25, note: "4-way split" },
    ];

    const overview = computeHolderOverview({
      holders: HOLDERS,
      allocations,
      supplyByProvider: supply,
      asOf: "2026-12-15",
    });

    expect(overview.totalMonthlyCostUsd).toBe(1400);
    expect(overview.allocatedMonthlyCostUsd).toBe(1400);
    expect(overview.remainderHolderName).toBe("Wizuit");

    const claudePool = overview.pools.find((p) => p.provider === "claude")!;
    expect(claudePool.activeSeats).toBe(6);
    expect(claudePool.continuingSeats).toBe(5);
    expect(claudePool.allocatedSeats).toBe(5);
    expect(claudePool.remainderSeats).toBe(1);
    expect(claudePool.overAllocatedSeats).toBe(0);
    expect(claudePool.continuingDeficitSeats).toBe(0);

    const codexPool = overview.pools.find((p) => p.provider === "codex")!;
    expect(codexPool.allocatedSeats).toBe(0.75);
    expect(codexPool.remainderSeats).toBe(0.25);

    const wizuit = overview.holders.find((h) => h.id === "wizuit")!;
    expect(wizuit.monthlyCostUsd).toBe(250);
    expect(wizuit.providers.map((p) => [p.provider, p.seats, p.isRemainder])).toEqual([
      ["claude", 1, true],
      ["codex", 0.25, true],
    ]);

    const memo = overview.holders.find((h) => h.id === "memo")!;
    expect(memo.monthlyCostUsd).toBe(650);
  });

  test("computeHolderOverview detects over-allocation and shrinking-pool deficits", () => {
    const nowMs = Date.parse("2026-12-15T12:00:00Z");
    const supply = summarizePoolSupply(
      [
        makeSub("claude", "c1", "max20", 200),
        makeSub("claude", "c2", "max20", 200, "2026-12-20T00:00:00Z"),
        makeSub("codex", "x1", "pro", 200),
      ],
      nowMs,
    );
    const allocations: AllocationRow[] = [
      { holderId: "memo", provider: "claude", effectiveFrom: "2026-11-01", seats: 1.5, note: null },
      { holderId: "taalimup", provider: "codex", effectiveFrom: "2026-11-01", seats: 1.25, note: null },
    ];
    const overview = computeHolderOverview({
      holders: HOLDERS,
      allocations,
      supplyByProvider: supply,
      asOf: "2026-12-15",
    });

    const claudePool = overview.pools.find((p) => p.provider === "claude")!;
    expect(claudePool.overAllocatedSeats).toBe(0);
    expect(claudePool.continuingDeficitSeats).toBe(0.5);

    const codexPool = overview.pools.find((p) => p.provider === "codex")!;
    expect(codexPool.overAllocatedSeats).toBe(0.25);
    expect(codexPool.remainderSeats).toBe(0);
  });

  test("dated swaps preserve historical snapshots and prorate mid-month changes", () => {
    const nowMs = Date.parse("2026-12-15T12:00:00Z");
    const supply = summarizePoolSupply([makeSub("codex", "x1", "pro", 200)], nowMs);
    const allocations: AllocationRow[] = [
      { holderId: "memo", provider: "codex", effectiveFrom: "2026-10-04", seats: 0.5, note: "50/50" },
      { holderId: "memo", provider: "codex", effectiveFrom: "2026-12-04", seats: 0.25, note: "4-way split" },
      { holderId: "taalimup", provider: "codex", effectiveFrom: "2026-12-04", seats: 0.25, note: "4-way split" },
      { holderId: "speed-transfer", provider: "codex", effectiveFrom: "2026-12-04", seats: 0.25, note: "4-way split" },
    ];

    const nov = computeHolderOverview({ holders: HOLDERS, allocations, supplyByProvider: supply, asOf: "2026-11-30" });
    expect(nov.holders.find((h) => h.id === "memo")!.monthlyCostUsd).toBe(100);
    expect(nov.holders.find((h) => h.id === "wizuit")!.monthlyCostUsd).toBe(100);
    expect(nov.holders.find((h) => h.id === "taalimup")!.monthlyCostUsd).toBe(0);

    const decMonth = computeHolderMonthSummary({
      holders: HOLDERS,
      allocations,
      supplyByProvider: supply,
      month: "2026-12",
    });
    expect(decMonth.days).toBe(31);
    const memoDec = decMonth.rows.find((r) => r.holderId === "memo" && r.provider === "codex")!;
    // 3 days at 0.5 + 28 days at 0.25 = 8.5 / 31 = 0.2742 seats
    expect(memoDec.avgSeats).toBeCloseTo(8.5 / 31, 4);
    expect(memoDec.endSeats).toBe(0.25);
    expect(decMonth.changes.length).toBe(3);

    const history = buildChangeEvents(HOLDERS, allocations);
    const memoChange = history.find((e) => e.holderId === "memo" && e.date === "2026-12-04")!;
    expect(memoChange.previousSeats).toBe(0.5);
    expect(memoChange.seats).toBe(0.25);
  });
});
