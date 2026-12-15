import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Board } from "../shared/api.ts";
import { mockBoard } from "./mock.ts";
import { QuotaPlan, useQuotaPlan } from "./quota-plan.tsx";
import { Usage } from "./usage.tsx";

function Plan({ board }: { board: Board }) {
  const plan = useQuotaPlan(board);
  return <QuotaPlan board={board} plan={plan} />;
}

test("empty quota plans add no markup", () => {
  expect(renderToStaticMarkup(<Plan board={mockBoard("7d", "empty")} />)).toBe("");
});

test("weekly quota leads the report, with a shortcut to the chronological schedule", () => {
  const board = mockBoard("7d");
  function Report() {
    return <Usage board={board} section="quota" plan={useQuotaPlan(board)} />;
  }
  // Usage constructs its tab links from the current URL.
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  if (!location) Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("https://example.org/?view=usage") });
  try {
    const html = renderToStaticMarkup(<Report />);
    expect(html).toContain('href="#quota-schedule"');
    expect(html).toContain("1 due now");
    expect(html).toContain("Filter schedule");
    const headings = ["Weekly quota", "Quota schedule", "Cancel renewal", "8.3%/h", "5.9%/h", "Resubscribe"];
    const positions = headings.map((heading) => html.indexOf(heading));
    expect(positions).not.toContain(-1);
    expect(positions).toEqual(positions.toSorted((a, b) => a - b));
  } finally {
    if (!location) Reflect.deleteProperty(globalThis, "location");
  }
});

test("quota plans show the action, timing and estimated token targets", () => {
  const board = mockBoard("7d");
  const html = renderToStaticMarkup(<Plan board={board} />);
  for (const label of ["Cancel", "Today", "Resubscribe", "Upcoming", "5.50B tokens", "8.3%/h", "+2.15B backlog", "$17.71 at risk"]) {
    expect(html).toContain(label);
  }
  expect(html).not.toContain("458M/h");
  expect(html).not.toContain("<details");
  expect(html).not.toContain("Dismiss");
});

test("burn targets include the backlog in the total and preserve a partial estimate", () => {
  const board = mockBoard("7d");
  const sprint = { ...board.burnSprints[0]!, requiredTokens: 1_000_000, backlogTokens: 350_000 };
  board.burnSprints = [sprint];
  const html = renderToStaticMarkup(<Plan board={board} />);
  expect(html).toContain("1.00M tokens");
  expect(html).toContain("650K normal");
  expect(html).toContain("+350K backlog");
  board.burnSprints = [{ ...sprint, backlogTokens: null, quotaPct: 60, backlogPct: 12 }];
  const partial = renderToStaticMarkup(<Plan board={board} />);
  expect(partial).toContain("1.00M tokens");
  expect(partial).toContain("48% normal");
  expect(partial).toContain("+12% backlog");
});

test("reminder-only schedules keep the UTC due date, timing hint and hold instructions", () => {
  const board = mockBoard("7d");
  board.timezone = "America/Los_Angeles";
  board.burnSprints = [];
  board.reminders = [{
    ...board.reminders[0]!,
    dueDate: "2026-12-15",
    action: "uncancel",
    timingHint: "before Tue 21:00Z",
    endsDate: "2026-12-18",
    detail: "uncancel now → hold to 2027-01-18 · 5 resets ($40.00/reset)",
  }];
  const html = renderToStaticMarkup(<Plan board={board} />);
  for (const label of ["15 Dec", "Keep active", "before Tue 21:00Z", "18 Jan", "5 resets ($40.00/reset)"]) {
    expect(html).toContain(label);
  }
  expect(html).not.toContain("Filter schedule");
});

test("active sprints show quota pace without token estimates and local dates across midnight", () => {
  const board = mockBoard("7d");
  board.timezone = "Africa/Algiers";
  board.reminders = [];
  board.burnSprints = [{
    ...board.burnSprints[0]!,
    startAt: "2026-12-15T22:00:00Z",
    endAt: "2026-12-15T23:30:00Z",
    kind: "reset-overflow",
    activeNow: true,
    requiredTokens: null,
    requiredTokensPerHour: null,
    backlogTokens: null,
    cutoffHint: "Renewal is later",
  }];
  const html = renderToStaticMarkup(<Plan board={board} />);
  expect(html).toContain("Active now");
  expect(html).toContain("Burn before reset");
  expect(html).toContain("1h 30m left");
  expect(html).toContain("23:00 – Wed 16 Dec 00:30");
  expect(html).toContain("8.3%/h");
  expect(html).toContain("Renewal is later");
  expect(html).not.toContain("Reminders");
});
