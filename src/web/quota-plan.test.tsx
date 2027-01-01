import { expect, test } from "bun:test";
import { act, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Board } from "../shared/api.ts";
import { mockBoard } from "./mock.ts";
import { QuotaPlan, useQuotaPlan } from "./quota-plan.tsx";
import { renderPage } from "./test-dom.ts";
import { Usage } from "./usage.tsx";

function Plan({ board, isAdmin, onRefresh }: { board: Board; isAdmin?: boolean; onRefresh?: () => void }) {
  const plan = useQuotaPlan(board);
  return <QuotaPlan board={board} plan={plan} isAdmin={isAdmin} onRefresh={onRefresh} />;
}

function Report({ board }: { board: Board }) {
  return <Usage board={board} section="quota" plan={useQuotaPlan(board)} />;
}

test("empty quota plans add no markup", () => {
  expect(renderToStaticMarkup(<Plan board={mockBoard("7d", "empty")} />)).toBe("");
});

test("weekly quota leads the report, with a shortcut to the chronological schedule", () => {
  const board = mockBoard("7d");
  // Usage constructs its tab links from the current URL.
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  if (!location)
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      value: new URL("https://example.org/?view=usage"),
    });
  try {
    const html = renderToStaticMarkup(<Report board={board} />);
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
  for (const label of [
    "Cancel",
    "Today",
    "Resubscribe",
    "Upcoming",
    "5.50B tokens",
    "8.3%/h",
    "+2.15B at risk",
    "$17.71 at risk",
  ]) {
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
  expect(html).toContain("+350K at risk");
  board.burnSprints = [{ ...sprint, backlogTokens: null, quotaPct: 60, backlogPct: 12 }];
  const partial = renderToStaticMarkup(<Plan board={board} />);
  expect(partial).toContain("1.00M tokens");
  expect(partial).toContain("48% normal");
  expect(partial).toContain("+12% at risk");
});

test("5h-capped sprints distinguish yellow at-risk quota from red unburnable lost quota", () => {
  const board = mockBoard("7d");
  board.reminders = [];
  // Achievable 5h-limited sprint: shows 5h cap and yellow at-risk bar without a red lost segment.
  board.burnSprints = [
    {
      ...board.burnSprints[0]!,
      provider: "antigravity",
      quotaPct: 100,
      runwayHours: 32.5,
      requiredPctPerHour: 3.1,
      backlogPct: 71,
      requiredTokens: 4_460_000_000,
      backlogTokens: 3_180_000_000,
      atRiskUsd: 32.83,
      sessionCapPctPerHour: 4.9,
      maxBurnablePct: 100,
      lostPct: 0,
      lostTokens: null,
      lostUsd: 0,
    },
  ];
  const achievable = renderToStaticMarkup(<Plan board={board} />);
  expect(achievable).toContain("u-burn-seg-risk");
  expect(achievable).not.toContain("u-burn-seg-lost");
  expect(achievable).toContain("5h cap 4.9%/h");
  expect(achievable).not.toContain("lost");

  // Unachievable 12h sprint: 27% cannot fit in 3x5h windows -> yellow at-risk + red lost segments.
  board.burnSprints = [
    {
      ...board.burnSprints[0]!,
      quotaPct: 100,
      runwayHours: 12,
      requiredPctPerHour: 8.3,
      backlogPct: 89,
      requiredTokens: 4_460_000_000,
      backlogTokens: 3_970_000_000,
      atRiskUsd: 28.5,
      sessionCapPctPerHour: 4.9,
      maxBurnablePct: 73,
      lostPct: 27,
      lostTokens: 1_204_000_000,
      lostUsd: 12.42,
    },
  ];
  const capped = renderToStaticMarkup(<Plan board={board} />);
  expect(capped).toContain("u-burn-seg-normal");
  expect(capped).toContain("u-burn-seg-risk");
  expect(capped).toContain("u-burn-seg-lost");
  expect(capped).toContain("$28.50 at risk");
  expect(capped).toContain("$12.42 lost");
  expect(capped).toContain("+2.77B at risk");
  expect(capped).toContain("1.20B lost");
  expect(capped).toContain("5h cap 4.9%/h");
});

test("reminder-only schedules keep the UTC due date, timing hint and hold instructions", () => {
  const board = mockBoard("7d");
  board.timezone = "America/Los_Angeles";
  board.burnSprints = [];
  board.reminders = [
    {
      ...board.reminders[0]!,
      dueDate: "2026-12-15",
      action: "uncancel",
      timingHint: "before Tue 21:00Z",
      endsDate: "2026-12-18",
      detail: "uncancel now → hold to 2027-01-18 · 5 resets ($40.00/reset)",
    },
  ];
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
  board.burnSprints = [
    {
      ...board.burnSprints[0]!,
      startAt: "2026-12-15T22:00:00Z",
      endAt: "2026-12-15T23:30:00Z",
      kind: "reset-overflow",
      activeNow: true,
      requiredTokens: null,
      requiredTokensPerHour: null,
      backlogTokens: null,
      cutoffHint: "Renewal is later",
    },
  ];
  const html = renderToStaticMarkup(<Plan board={board} />);
  expect(html).toContain("Active now");
  expect(html).toContain("Burn before reset");
  expect(html).toContain("1h 30m left");
  expect(html).toContain("23:00 – Wed 16 Dec 00:30");
  expect(html).toContain("8.3%/h");
  expect(html).toContain("Renewal is later");
  expect(html).not.toContain("Reminders");
});

test("promo-end sprints show the promo multiplier, pool target, required %/h, and on-pace state", () => {
  const board = mockBoard("7d");
  board.timezone = "Africa/Algiers";
  board.reminders = [];
  board.burnSprints = [
    {
      ...board.burnSprints[0]!,
      provider: "claude",
      account: "All 6 accounts",
      kind: "promo-end",
      promoMultiplier: 2,
      startAt: "2027-01-01T20:00:00Z",
      endAt: "2027-01-04T00:00:00Z",
      activeNow: true,
      quotaPct: 455,
      runwayHours: 52,
      requiredPctPerHour: 8.8,
      normalPctPerHour: 4.2,
      paceMultiplier: 2.1,
      backlogPct: 237,
      requiredTokens: 27_300_000_000,
      requiredTokensPerHour: 525_000_000,
      backlogTokens: 14_200_000_000,
      atRiskUsd: 54.42,
      lostPct: 0,
      lostTokens: null,
      lostUsd: 0,
    },
  ];
  const html = renderToStaticMarkup(<Plan board={board} />);
  for (const label of [
    "Active now",
    "Burn before 2× promo ends",
    "All 6 accounts",
    "21:00 – Mon 4 Jan 01:00",
    "2d 4h left",
    "27.3B tokens",
    "(455%)",
    "$54.42 at risk",
    "8.8%/h",
    "2.1× normal",
  ]) {
    expect(html).toContain(label);
  }

  // On-pace promo-end sprint without token estimates shows "of pool" and "On pace".
  board.burnSprints = [
    {
      ...board.burnSprints[0]!,
      backlogPct: 0,
      requiredTokens: null,
      requiredTokensPerHour: null,
      backlogTokens: null,
      atRiskUsd: 0,
    },
  ];
  const onPaceHtml = renderToStaticMarkup(<Plan board={board} />);
  expect(onPaceHtml).toContain("455% of pool");
  expect(onPaceHtml).toContain("On pace");
  expect(onPaceHtml).not.toContain("$0 at risk");
});

test("only admins can mark cancellation and undo it on due-now reminder rows", async () => {
  const board = mockBoard("7d");
  const reminder = board.reminders[0]!;
  board.reminders = [
    { ...reminder, action: "cancel" },
    { ...reminder, id: "undo", action: "uncancel", account: "second" },
    { ...reminder, id: "renew", action: "resubscribe" },
    { ...reminder, id: "later", action: "cancel", urgency: "soon", account: "future" },
    { ...reminder, id: "later-undo", action: "uncancel", urgency: "upcoming", account: "future-undo" },
  ];
  const html = renderToStaticMarkup(<Plan board={board} />);
  expect(html).not.toContain("Mark cancelled");
  expect(html).not.toContain("Undo cancellation");
  let refreshed = 0;
  await using page = await renderPage(<Plan board={board} isAdmin onRefresh={() => refreshed++} />, () => ({
    ok: true,
  }));
  expect(document.querySelectorAll(".u-plan-action button")).toHaveLength(2);
  await page.click("Mark cancelled");
  await page.click("Undo cancellation");
  const request = { path: "/api/admin/subscriptions/cancel", method: "POST", credentials: "same-origin" } as const;
  expect(page.calls).toEqual([
    {
      ...request,
      body: {
        provider: reminder.provider,
        source: reminder.account,
        cancelled: true,
        expectedEndsDate: reminder.endsDate,
      },
    },
    { ...request, body: { provider: reminder.provider, source: "second", cancelled: false } },
  ]);
  expect(refreshed).toBe(2);
});

test("a failed quota update stays on the reminder and allows retry", async () => {
  const board = mockBoard("7d");
  let refreshed = false;
  await using page = await renderPage(
    <Plan
      board={board}
      isAdmin
      onRefresh={() => {
        refreshed = true;
      }}
    />,
    () => Response.json({ error: "Could not update" }, { status: 500 }),
  );
  await page.click("Mark cancelled");
  expect(document.querySelector(".u-plan-action [role=alert]")?.textContent).toBe("Could not update");
  expect(page.button("Mark cancelled").disabled).toBeFalse();
  expect(refreshed).toBeFalse();
});

function Schedule({ initial }: { initial: Board }) {
  const [board, setBoard] = useState(initial);
  return <Plan board={board} isAdmin onRefresh={() => setBoard({ ...board, reminders: [] })} />;
}

test("saving disables the action and a proxy warning survives removal of the last reminder", async () => {
  const initial = mockBoard("7d");
  initial.reminders = [initial.reminders[0]!];
  initial.burnSprints = [];
  const response = Promise.withResolvers<unknown>();
  await using page = await renderPage(<Schedule initial={initial} />, () => response.promise);
  await page.click("Mark cancelled");
  expect(page.button("Saving…").disabled).toBeTrue();
  await act(async () => response.resolve({ ok: true, proxyError: "Could not sync end dates" }));
  expect(document.querySelector(".u-plan-action")).toBeNull();
  expect(document.querySelector("[role=alert]")?.textContent).toContain("Could not sync end dates");
});
