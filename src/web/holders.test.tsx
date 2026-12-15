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
  for (const label of ["Holders", "Memo", "Speed Transfer", "TaalimUP", "Wizuit", "Remainder", "Recent swaps", "$1,400/mo"]) {
    expect(html).toContain(label);
  }
});

test("Spending omits Holders tab when holders is null", () => {
  const board = mockBoard("7d", "empty");
  const html = renderToStaticMarkup(<Spending board={board} section={null} />);
  expect(html).not.toContain("spending=holders");
});

test("HoldersLedger highlights over-allocated and shrinking pools", () => {
  const board = mockBoard("7d");
  const overview = {
    ...board.holders!,
    pools: [
      { ...board.holders!.pools[0]!, overAllocatedSeats: 1.5, allocatedSeats: 7.5 },
      { ...board.holders!.pools[1]!, continuingSeats: 0.5, continuingDeficitSeats: 0.25 },
    ],
  };
  const html = renderToStaticMarkup(<HoldersLedger overview={overview} />);
  expect(html).toContain("Over by 1.5");
  expect(html).toContain("Drops to 0.5");
});
