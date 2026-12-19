import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseUrl } from "./data.ts";
import { HoldersLedger } from "./holders.tsx";
import { mockBoard } from "./mock.ts";
import { Spending } from "./spending.tsx";

const prevLocation = globalThis.location;
if (!prevLocation) {
  (globalThis as unknown as { location: { pathname: string; search: string } }).location = {
    pathname: "/",
    search: "?view=spending&spending=holders",
  };
}

test("parseUrl recognizes spending=holders", () => {
  const url = parseUrl("/", "?view=spending&spending=holders");
  expect(url.view).toBe("spending");
  expect(url.spending).toBe("holders");
});

test("Spending shows Holders tab when holders are configured and renders the ledger", () => {
  const board = mockBoard("7d");
  const html = renderToStaticMarkup(<Spending board={board} section="holders" />);
  const text = html.replace(/<[^>]+>/g, "");
  for (const label of [
    "Holders",
    "Memo",
    "Speed Transfer",
    "TaalimUP",
    "Wizuit",
    "Remainder",
    "Recent swaps",
    "$1,400/mo",
  ]) {
    expect(text).toContain(label);
  }
  expect(html).toContain('aria-pressed="true">Seats');
  expect(html).toContain('aria-pressed="false">Cost');
  expect(html).toContain("2.75 seats");
  expect(html).toContain("39%");
  expect(html).toContain("0.25 to Wizuit");
  expect(html).toContain("6 → 5 seats");
  expect(html).toContain("Covered");
  expect(html).toContain("Split 4 ways");
});

test("Spending omits Holders tab when holders is null", () => {
  const board = mockBoard("7d", "empty");
  const html = renderToStaticMarkup(<Spending board={board} section={null} />);
  expect(html).not.toContain("spending=holders");
});

test("holder icons follow stable IDs and unknown holders keep their initials", () => {
  const overview = mockBoard("7d").holders!;
  overview.holders[0]!.name = "Memo Studio";
  overview.holders.push({ ...overview.holders[0]!, id: "studio", name: "Studio" });
  const html = renderToStaticMarkup(<HoldersLedger overview={overview} />);
  for (const id of ["memo", "wizuit", "speed-transfer", "taalimup"]) {
    expect(html).toContain(`data-holder="${id}"`);
  }
  expect(html.match(/class="holder-icon"/g)).toHaveLength(4);
  expect(html).toMatch(/class="holder-initial"[^>]*>S<\/span>/);
});

test("HoldersLedger separates current over-allocation from shortfalls after cancellations", () => {
  const holders = mockBoard("7d").holders!;
  const overview = {
    ...holders,
    pools: [
      {
        ...holders.pools[0]!,
        overAllocatedSeats: 1.5,
        allocatedSeats: 7.5,
        remainderSeats: 0,
        continuingDeficitSeats: 2.5,
      },
      { ...holders.pools[1]!, continuingSeats: 0.5, continuingDeficitSeats: 0.25 },
    ],
  };
  const html = renderToStaticMarkup(<HoldersLedger overview={overview} />);
  expect(html).toContain("Over by 1.5");
  expect(html).toContain("After cancellations");
  expect(html).toContain("2.5 short");
  expect(html).toContain("1 → 0.5 seats");
  expect(html).toContain("0.25 short");
  expect(html).not.toContain("Covered");
});

test("a single provider keeps unassigned supply in the cost share and omits the unit switch", () => {
  const overview = mockBoard("7d", "normal", ["codex"]).holders!;
  const html = renderToStaticMarkup(
    <HoldersLedger
      overview={{
        ...overview,
        holders: overview.holders.filter((holder) => !holder.isRemainder),
        remainderHolderName: null,
        allocatedMonthlyCostUsd: 150,
      }}
    />,
  );
  expect(html).toContain("0.25 unassigned");
  expect(html).toContain("$150 allocated");
  expect(html).toContain("$50 of $200");
  expect(html).toContain("25%");
  expect(html).not.toContain("Provider columns");
  expect(html).not.toContain("After cancellations");
});

test("a holder without pools still has a readable row and note", () => {
  const overview = mockBoard("7d").holders!;
  const holder = { ...overview.holders[0]!, providers: [], totalSeats: 0, monthlyCostUsd: 0, note: "On hold" };
  const empty = {
    ...overview,
    totalMonthlyCostUsd: 0,
    allocatedMonthlyCostUsd: 0,
    pools: [],
    holders: [holder],
    recentChanges: [],
  };
  const html = renderToStaticMarkup(<HoldersLedger overview={empty} />);
  expect(html).toContain("No seats currently assigned.");
  expect(html).toContain("On hold");
  expect(html).not.toContain("NaN");
  expect(html).not.toContain("Recent swaps");
});

test("over-allocation shows a billing alert, tab indicator, and prorated monthly billing with discounts", () => {
  const board = mockBoard("7d");
  const holders = board.holders!;
  const overBoard = {
    ...board,
    holders: {
      ...holders,
      allocatedMonthlyCostUsd: 1600,
      pools: [
        {
          ...holders.pools[0]!,
          activeSeats: 6,
          allocatedSeats: 7,
          remainderSeats: 0,
          overAllocatedSeats: 1,
          overAllocatedSince: "2026-12-20",
          unitMonthlyCostUsd: 200,
          activeMonthlyCostUsd: 1200,
        },
        holders.pools[1]!,
      ],
      monthlyBilling: [
        {
          month: "2026-12",
          nextInvoiceDate: "2027-01-01",
          days: 31,
          overAllocatedDays: 2,
          totalProratedCostUsd: 1387.1,
          totalNextInvoiceUsd: 1287.1,
          holders: [
            {
              holderId: "memo",
              holderName: "Memo",
              isRemainder: false,
              avgTotalSeats: 3.9355,
              startCostUsd: 800,
              proratedCostUsd: 787.1,
              endCostUsd: 800,
              adjustmentUsd: -12.9,
              nextInvoiceUsd: 787.1,
              providers: [
                {
                  provider: "claude",
                  startSeats: 4,
                  avgSeats: 3.9355,
                  endSeats: 4,
                  startCostUsd: 800,
                  proratedCostUsd: 787.1,
                  endCostUsd: 800,
                  adjustmentUsd: -12.9,
                  nextInvoiceUsd: 787.1,
                  segments: [
                    { startDate: "2026-12-01", endDate: "2026-12-17", days: 17, seats: 4 },
                    { startDate: "2026-12-18", endDate: "2026-12-19", days: 2, seats: 3 },
                    { startDate: "2026-12-20", endDate: "2026-12-31", days: 12, seats: 4 },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };

  const adminHtml = renderToStaticMarkup(<Spending isAdmin board={overBoard} section="holders" />);
  expect(adminHtml).toContain("billing-dot");
  expect(adminHtml).toContain("Billing over-allocated · +$200/mo");
  expect(adminHtml).toContain("since 20 Dec");
  expect(adminHtml).toContain("$6.45/day");
  expect(adminHtml).toContain("Adjust seats");
  expect(adminHtml).toContain("Monthly billing");
  expect(adminHtml).toContain("Bill 1 Jan");
  expect(adminHtml).toContain("2 days over-allocated");
  expect(adminHtml).toContain("$787.10");
  expect(adminHtml).toContain("−$12.90");
  expect(adminHtml).toContain("1–17 Dec (4) · 18–19 Dec (3) · 20–31 Dec (4)");

  const publicHtml = renderToStaticMarkup(<Spending isAdmin={false} board={overBoard} section="holders" />);
  expect(publicHtml).toContain("Billing over-allocated · +$200/mo");
  expect(publicHtml).not.toContain("Adjust seats");
});
