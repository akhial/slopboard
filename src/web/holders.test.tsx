import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseUrl } from "./data.ts";
import { HoldersLedger, MonthlyBilling } from "./holders.tsx";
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

test("over-allocation shows a compact visual alert without exposing monthly billing on the public board", () => {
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
    },
  };

  const adminHtml = renderToStaticMarkup(<Spending isAdmin board={overBoard} section="holders" />);
  expect(adminHtml).toContain("billing-dot");
  expect(adminHtml).toContain("Over-allocated · +$200/mo");
  expect(adminHtml).toContain("7 fixed → 6 seats active");
  expect(adminHtml).toContain("−1 seat");
  expect(adminHtml).toContain("since 20 Dec");
  expect(adminHtml).toContain("Adjust seats");
  expect(adminHtml).not.toContain("Monthly billing");
  expect(adminHtml).not.toContain("Lower a holder");

  const publicHtml = renderToStaticMarkup(<Spending isAdmin={false} board={overBoard} section="holders" />);
  expect(publicHtml).toContain("Over-allocated · +$200/mo");
  expect(publicHtml).not.toContain("billing-dot");
  expect(publicHtml).not.toContain("Adjust seats");
  expect(publicHtml).not.toContain("Monthly billing");
});

test("monthly seat warnings are urgent only on affected days in the board timezone", () => {
  const month = {
    month: "2026-12",
    nextInvoiceDate: "2027-01-01",
    days: 31,
    overAllocatedDays: 12,
    overAllocatedDates: Array.from({ length: 12 }, (_, i) => `2026-12-${20 + i}`),
    totalProratedCostUsd: 200,
    totalNextInvoiceUsd: 200,
    holders: [
      {
        holderId: "memo",
        holderName: "Memo",
        isRemainder: false,
        avgTotalSeats: 1,
        startCostUsd: 200,
        endCostUsd: 200,
        nextAdvanceUsd: 200,
        proratedCostUsd: 200,
        adjustmentUsd: 0,
        nextInvoiceUsd: 200,
        providers: [],
      },
    ],
  };
  const render = (today: string) => renderToStaticMarkup(<MonthlyBilling months={[month]} today={today} />);
  const forecast = render("2026-12-19");
  expect(forecast).not.toContain("billing-warning");
  expect(forecast.replace(/<[^>]+>/g, "")).toContain("Seat shortage projected for 20 Dec. No action needed today.");
  const current = render("2026-12-20");
  expect(current).toContain("billing-warning");
  expect(current).toContain("Too many seats assigned today.");
  expect(current).not.toContain("projected");
  const history = render("2027-01-01");
  expect(history).not.toContain("billing-warning");
  expect(history).toContain("Seat assignments exceeded capacity on 12 days.");
});
