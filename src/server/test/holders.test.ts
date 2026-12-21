import { describe, expect, test } from "bun:test";
import {
  type AllocationRow,
  accountEquivalentUnits,
  buildChangeEvents,
  computeHolderMonthlyBilling,
  computeHolderMonthSummary,
  computeHolderOverview,
  type HolderRow,
  parseIsoDate,
  summarizePoolSupply,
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
): AccountSummary {
  return {
    provider,
    source,
    plan,
    monthlyCostUsd,
    billingDay: 1,
    billingDayInferred: false,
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

  test("summarizePoolSupply separates active vs continuing seats and ignores expired accounts", () => {
    const nowMs = Date.parse("2026-12-15T12:00:00Z");
    const subs = [
      makeSub("claude", "a1", "max20", 200, null),
      makeSub("claude", "a2", "max20", 200, "2026-12-18T00:00:00Z"), // cancelling
      makeSub("claude", "a3", "max5", 100, null),
      makeSub("claude", "a4", "max20", 200, "2026-12-10T00:00:00Z"), // already expired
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

  test("the remainder excludes days before each subscription's actual start", () => {
    const subs = ["2026-12-07", "2026-12-10"].map((startsOn) => ({
      ...makeSub("antigravity", startsOn, "ultra", 200),
      startsOn,
    }));
    const billing = computeHolderMonthlyBilling({
      holders: HOLDERS,
      allocations: [{ holderId: "memo", provider: "antigravity", effectiveFrom: "2026-12-20", seats: 1, note: null }],
      supplyForDay: (_, ms) => summarizePoolSupply(subs, ms),
      month: "2026-12",
    });
    // 25 + 22 paid seat-days, of which 12 are assigned to a fixed holder.
    const rest = billing.holders.find((h) => h.isRemainder)!;
    expect(rest).toMatchObject({ startCostUsd: 0, proratedCostUsd: 225.81, nextInvoiceUsd: 425.81 });
    expect(rest.providers[0]!.segments.map((s) => [s.days, s.seats])).toEqual([
      [3, 1],
      [10, 2],
      [12, 1],
    ]);
    expect(billing.totalProratedCostUsd).toBe(303.23);
  });

  test("a tier spanning a restart keeps its price until the upgrade date", () => {
    const upgrade = Date.parse("2024-02-15");
    const sub: AccountSummary = {
      ...makeSub("claude", "restart", "max20", 200),
      startsOn: "2024-02-01",
      periods: [
        {
          startMs: Date.parse("2024-01-01"),
          endMs: Date.parse("2024-01-10"),
          plan: "pro",
          monthlyCostUsd: 18,
          billingDay: 10,
        },
        { startMs: Date.parse("2024-02-01"), endMs: null },
      ],
      tierHistory: [
        { startMs: Date.parse("2024-01-02"), endMs: upgrade, plan: "pro", monthlyCostUsd: 20 },
        { startMs: upgrade, endMs: null, plan: "max20", monthlyCostUsd: 200 },
      ],
    };
    const rate = (date: string) => summarizePoolSupply([sub], Date.parse(date)).get("claude")?.activeMonthlyCostUsd;
    expect(rate("2024-01-05")).toBe(18);
    expect(rate("2024-01-10")).toBeUndefined();
    expect(rate("2024-02-01")).toBe(20);
    expect(rate("2024-02-14")).toBe(20);
    expect(rate("2024-02-15")).toBe(200);
  });

  test("first-day starts, transfers and removals are billed once, even across New Year", () => {
    const supplyByProvider = summarizePoolSupply(
      [makeSub("claude", "c1", "max20", 200), makeSub("claude", "c2", "max20", 200)],
      Date.UTC(2026, 11, 31),
    );
    const allocations: AllocationRow[] = [
      { holderId: "memo", provider: "claude", effectiveFrom: "2026-12-01", seats: 1, note: null },
      { holderId: "memo", provider: "claude", effectiveFrom: "2027-01-01", seats: 0, note: null },
      { holderId: "taalimup", provider: "claude", effectiveFrom: "2027-01-01", seats: 2, note: null },
      { holderId: "taalimup", provider: "claude", effectiveFrom: "2027-02-01", seats: 1, note: null },
      { holderId: "taalimup", provider: "claude", effectiveFrom: "2027-03-01", seats: 2, note: null },
    ];
    const input = { holders: HOLDERS, allocations, supplyByProvider };
    const dec = computeHolderMonthlyBilling({ ...input, month: "2026-12" });
    expect(dec.holders.find((h) => h.holderId === "memo")).toMatchObject({ endCostUsd: 200, nextInvoiceUsd: 0 });
    expect(dec.holders.find((h) => h.holderId === "wizuit")!.nextInvoiceUsd).toBe(0);
    const added = dec.holders.find((h) => h.holderId === "taalimup")!;
    expect(added).toMatchObject({ startCostUsd: 0, endCostUsd: 0, proratedCostUsd: 0, nextInvoiceUsd: 400 });
    expect(added.providers[0]).toMatchObject({ endSeats: 0, segments: [], nextInvoiceUsd: 400 });
    expect(dec.totalNextInvoiceUsd).toBe(400);
    const report = computeHolderMonthSummary({ ...input, month: "2026-12" });
    expect(report.rows.some((r) => r.holderId === "taalimup")).toBeFalse();
    expect(report.changes).toHaveLength(1);
    const jan = computeHolderMonthlyBilling({ ...input, month: "2027-01" });
    const feb = computeHolderMonthlyBilling({ ...input, month: "2027-02" });
    expect(jan.holders.find((h) => h.holderId === "taalimup")).toMatchObject({
      startCostUsd: 400,
      adjustmentUsd: 0,
      nextInvoiceUsd: 200,
    });
    expect(feb.holders.find((h) => h.holderId === "taalimup")).toMatchObject({
      startCostUsd: 200,
      adjustmentUsd: 0,
      nextInvoiceUsd: 400,
    });
  });

  test("an expiry on the invoice date affects the remainder advance but not this month's days", () => {
    const subs = [makeSub("claude", "c1", "max20", 200, "2028-03-01T00:00:00Z")];
    const billing = computeHolderMonthlyBilling({
      holders: HOLDERS,
      allocations: [{ holderId: "memo", provider: "claude", effectiveFrom: "2028-02-29", seats: 0.5, note: null }],
      month: "2028-02",
      supplyForDay: (_, ms) => summarizePoolSupply(subs, ms),
    });
    expect(billing.overAllocatedDates).toEqual([]);
    expect(billing.holders.find((h) => h.holderId === "wizuit")).toMatchObject({
      endCostUsd: 100,
      proratedCostUsd: 196.55,
      adjustmentUsd: -3.45,
      nextInvoiceUsd: -3.45,
    });
    expect(billing.totalNextInvoiceUsd).toBe(100);
  });

  test("computeHolderMonthlyBilling prorates temporary seat dips and tracks per-day pool expiries", () => {
    const subs = [
      makeSub("claude", "c1", "max20", 200),
      makeSub("claude", "c2", "max20", 200),
      makeSub("claude", "c3", "max20", 200),
      makeSub("claude", "c4", "max20", 200),
      makeSub("claude", "c5", "max20", 200),
      makeSub("claude", "c6", "max20", 200),
      makeSub("claude", "c7", "max20", 200, "2026-12-20T00:00:00Z"), // expires Dec 20 -> 6 active
      makeSub("claude", "c8", "max20", 200, "2026-12-18T00:00:00Z"), // expires Dec 18 -> 7 active
    ];
    // Memo drops 4 -> 3 for 2 days (Dec 18-19) then returns to 4 on Dec 20.
    // Speed Transfer holds 2 and TaalimUP holds 1 all month.
    const allocations: AllocationRow[] = [
      { holderId: "memo", provider: "claude", effectiveFrom: "2026-11-01", seats: 4, note: null },
      { holderId: "speed-transfer", provider: "claude", effectiveFrom: "2026-11-01", seats: 2, note: null },
      { holderId: "taalimup", provider: "claude", effectiveFrom: "2026-11-01", seats: 1, note: null },
      { holderId: "memo", provider: "claude", effectiveFrom: "2026-12-18", seats: 3, note: "2-day dip" },
      { holderId: "memo", provider: "claude", effectiveFrom: "2026-12-20", seats: 4, note: "Back to 4" },
    ];

    const billing = computeHolderMonthlyBilling({
      holders: HOLDERS,
      allocations,
      supplyForDay: (_dayStr, dayMs) => summarizePoolSupply(subs, dayMs),
      month: "2026-12",
    });

    expect(billing.days).toBe(31);
    expect(billing.nextInvoiceDate).toBe("2027-01-01");
    // Dec 20-31: active=6, fixed=7 -> 12 over-allocated days.
    expect(billing.overAllocatedDays).toBe(12);
    expect(billing.overAllocatedDates).toEqual(Array.from({ length: 12 }, (_, i) => `2026-12-${20 + i}`));

    const memo = billing.holders.find((h) => h.holderId === "memo")!;
    // 29 days @ 4 + 2 days @ 3 = 122 / 31 -> $787.10 (-$12.90 vs $800 billed on Dec 1 -> $787.10 next invoice)
    expect(memo.avgTotalSeats).toBeCloseTo(122 / 31, 4);
    expect(memo.startCostUsd).toBe(800);
    expect(memo.proratedCostUsd).toBe(787.1);
    expect(memo.endCostUsd).toBe(800);
    expect(memo.adjustmentUsd).toBe(-12.9);
    expect(memo.nextInvoiceUsd).toBe(787.1);
    expect(memo.providers[0]!.segments).toEqual([
      { startDate: "2026-12-01", endDate: "2026-12-17", days: 17, seats: 4 },
      { startDate: "2026-12-18", endDate: "2026-12-19", days: 2, seats: 3 },
      { startDate: "2026-12-20", endDate: "2026-12-31", days: 12, seats: 4 },
    ]);

    // Wizuit (remainder): 1 seat Dec 1-17 (8-7) + 1 seat Dec 18-19 (7-6) = 19 days @ 1, then 0 Dec 20-31.
    const wizuit = billing.holders.find((h) => h.holderId === "wizuit")!;
    expect(wizuit.avgTotalSeats).toBeCloseTo(19 / 31, 4);
    expect(wizuit.startCostUsd).toBe(200);
    expect(wizuit.proratedCostUsd).toBe(122.58);
    expect(wizuit.endCostUsd).toBe(0);
    expect(wizuit.adjustmentUsd).toBe(-77.42);
    expect(wizuit.nextInvoiceUsd).toBe(-77.42);
    expect(wizuit.providers[0]!.segments).toEqual([
      { startDate: "2026-12-01", endDate: "2026-12-19", days: 19, seats: 1 },
    ]);

    // Permanent mid-month drop & upgrade in Feb (28 days): advance-billing carry-over settles exactly.
    const febSupply = summarizePoolSupply(
      [
        makeSub("claude", "c1", "max20", 200),
        makeSub("claude", "c2", "max20", 200),
        makeSub("claude", "c3", "max20", 200),
      ],
      Date.parse("2027-02-15T12:00:00Z"),
    );
    const febBilling = computeHolderMonthlyBilling({
      holders: HOLDERS,
      allocations: [
        // Memo: $400 on Feb 1 -> drops to $200 on Feb 15 -> prorated $300, adj -$100, Mar 1 bill = $200 - $100 = $100
        { holderId: "memo", provider: "claude", effectiveFrom: "2027-02-01", seats: 2, note: null },
        { holderId: "memo", provider: "claude", effectiveFrom: "2027-02-15", seats: 1, note: null },
        // Speed Transfer: $200 on Feb 1 -> upgrades to $400 on Feb 15 -> prorated $300, adj +$100, Mar 1 bill = $400 + $100 = $500
        { holderId: "speed-transfer", provider: "claude", effectiveFrom: "2027-02-01", seats: 1, note: null },
        { holderId: "speed-transfer", provider: "claude", effectiveFrom: "2027-02-15", seats: 2, note: null },
      ],
      supplyByProvider: febSupply,
      month: "2027-02",
    });
    expect(febBilling.nextInvoiceDate).toBe("2027-03-01");
    const febMemo = febBilling.holders.find((h) => h.holderId === "memo")!;
    expect(febMemo).toMatchObject({
      startCostUsd: 400,
      proratedCostUsd: 300,
      endCostUsd: 200,
      adjustmentUsd: -100,
      nextInvoiceUsd: 100,
    });
    const febSpeed = febBilling.holders.find((h) => h.holderId === "speed-transfer")!;
    expect(febSpeed).toMatchObject({
      startCostUsd: 200,
      proratedCostUsd: 300,
      endCostUsd: 400,
      adjustmentUsd: 100,
      nextInvoiceUsd: 500,
    });

    // Checking overview on Dec 22 identifies Dec 20 as the first contiguous over-allocated day.
    const dec22Overview = computeHolderOverview({
      holders: HOLDERS,
      allocations,
      supplyByProvider: summarizePoolSupply(subs, Date.parse("2026-12-22T12:00:00Z")),
      supplyForDay: (_dayStr, dayMs) => summarizePoolSupply(subs, dayMs),
      asOf: "2026-12-22",
    });
    const claudePool = dec22Overview.pools.find((p) => p.provider === "claude")!;
    expect(claudePool.overAllocatedSeats).toBe(1);
    expect(claudePool.overAllocatedSince).toBe("2026-12-20");

    // On Dec 19 (balanced: 7 active vs 6 fixed), overAllocatedSince is null.
    const dec19Overview = computeHolderOverview({
      holders: HOLDERS,
      allocations,
      supplyByProvider: summarizePoolSupply(subs, Date.parse("2026-12-19T12:00:00Z")),
      supplyForDay: (_dayStr, dayMs) => summarizePoolSupply(subs, dayMs),
      asOf: "2026-12-19",
    });
    expect(dec19Overview.pools.find((p) => p.provider === "claude")!.overAllocatedSince).toBeNull();
  });

  test("Codex Pro -> Pro 500 (promax) upgrade scales supply to 2.5 seats ($500) and prorates monthly billing via tierHistory", () => {
    expect(accountEquivalentUnits("codex", "promax", 500)).toBe(2.5);
    expect(accountEquivalentUnits("codex", "pro_max", 500)).toBe(2.5);
    expect(accountEquivalentUnits("codex", "prolite", 100)).toBe(0.5);

    const upgradeMs = Date.parse("2026-12-19T07:13:58.000Z");
    const codexSub: AccountSummary = {
      ...makeSub("codex", "memo.adel.khial@gmail.com", "promax", 500),
      billingDay: 19,
      billingDayInferred: true,
      tierHistory: [
        { startMs: Date.parse("2026-10-27T00:00:00.000Z"), endMs: upgradeMs, plan: "pro", monthlyCostUsd: 200 },
        { startMs: upgradeMs, endMs: null, plan: "promax", monthlyCostUsd: 500 },
      ],
    };

    const allocations: AllocationRow[] = [
      { holderId: "memo", provider: "codex", effectiveFrom: "2026-12-01", seats: 0.25, note: null },
      { holderId: "speed-transfer", provider: "codex", effectiveFrom: "2026-12-01", seats: 0.25, note: null },
      { holderId: "taalimup", provider: "codex", effectiveFrom: "2026-12-01", seats: 0.25, note: null },
      { holderId: "memo", provider: "codex", effectiveFrom: "2026-12-19", seats: 1.0, note: "Pro 500 split" },
      { holderId: "speed-transfer", provider: "codex", effectiveFrom: "2026-12-19", seats: 1.0, note: "Pro 500 split" },
    ];

    const supplyForDay = (_dayStr: string, dayMs: number) =>
      summarizePoolSupply([codexSub], dayMs, { tierAtMs: dayMs + 86_400_000 - 1 });

    // Live overview on Dec 19 afternoon: 2.5 seats ($500), $200/seat, Wizuit remainder = 0.25.
    const overview = computeHolderOverview({
      holders: HOLDERS,
      allocations,
      supplyByProvider: summarizePoolSupply([codexSub], Date.parse("2026-12-19T12:00:00Z")),
      supplyForDay,
      asOf: "2026-12-19",
    });
    const pool = overview.pools.find((p) => p.provider === "codex")!;
    expect(pool).toMatchObject({
      activeSeats: 2.5,
      allocatedSeats: 2.25,
      remainderSeats: 0.25,
      overAllocatedSeats: 0,
      unitMonthlyCostUsd: 200,
      activeMonthlyCostUsd: 500,
    });

    // Monthly billing for Dec 2026: 0 over-allocated days; Memo & Speed Transfer 0.25 (18d) -> 1.0 (13d);
    // Wizuit & TaalimUP steady 0.25 all 31 days.
    const billing = computeHolderMonthlyBilling({
      holders: HOLDERS,
      allocations,
      supplyForDay,
      month: "2026-12",
    });
    expect(billing.overAllocatedDays).toBe(0);
    for (const id of ["memo", "speed-transfer"]) {
      const h = billing.holders.find((e) => e.holderId === id)!;
      expect(h.startCostUsd).toBe(50);
      expect(h.endCostUsd).toBe(200);
      expect(h.proratedCostUsd).toBe(112.9); // (18*50 + 13*200) / 31
      expect(h.adjustmentUsd).toBe(62.9);
      expect(h.nextInvoiceUsd).toBe(262.9);
      expect(h.providers[0]!.segments).toEqual([
        { startDate: "2026-12-01", endDate: "2026-12-18", days: 18, seats: 0.25 },
        { startDate: "2026-12-19", endDate: "2026-12-31", days: 13, seats: 1 },
      ]);
    }
    for (const id of ["taalimup", "wizuit"]) {
      const h = billing.holders.find((e) => e.holderId === id)!;
      expect(h.startCostUsd).toBe(50);
      expect(h.endCostUsd).toBe(50);
      expect(h.proratedCostUsd).toBe(50);
      expect(h.adjustmentUsd).toBe(0);
      expect(h.nextInvoiceUsd).toBe(50);
      expect(h.providers[0]!.segments).toEqual([
        { startDate: "2026-12-01", endDate: "2026-12-31", days: 31, seats: 0.25 },
      ]);
    }
  });
});
