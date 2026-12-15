import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Board } from "../shared/api.ts";
import { mockBoard } from "./mock.ts";
import { QuotaPlan, useQuotaPlan } from "./quota-plan.tsx";

function Plan({ board }: { board: Board }) {
  const plan = useQuotaPlan(board);
  return <QuotaPlan board={board} plan={plan} />;
}

test("empty quota plans add no markup", () => {
  expect(renderToStaticMarkup(<Plan board={mockBoard("7d", "empty")} />)).toBe("");
});

test("quota plans show the action, timing and estimated token targets", () => {
  const board = mockBoard("7d");
  const html = renderToStaticMarkup(<Plan board={board} />);
  for (const label of ["Cancel", "Today", "Resubscribe", "Upcoming", "5.50B tokens", "458M/h", "+2.15B backlog", "$17.71 at risk"]) {
    expect(html).toContain(label);
  }
});

test("active sprints fall back to quota pace and show both local dates across midnight", () => {
  const board = mockBoard("7d");
  board.timezone = "Africa/Algiers";
  board.reminders = [];
  board.burnSprints = [{
    ...board.burnSprints[0]!,
    startAt: "2026-12-15T22:00:00Z",
    endAt: "2026-12-15T23:30:00Z",
    activeNow: true,
    requiredTokens: null,
    requiredTokensPerHour: null,
    backlogTokens: null,
    cutoffHint: "Renewal is later",
  }];
  const html = renderToStaticMarkup(<Plan board={board} />);
  expect(html).toContain("Active now");
  expect(html).toContain("Tue 15 Dec 23:00 – Wed 16 Dec 00:30");
  expect(html).toContain("8.3%/h");
  expect(html).toContain("Renewal is later");
  expect(html).not.toContain("Reminders");
});
