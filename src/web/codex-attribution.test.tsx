import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { CodexAttributionReport } from "../shared/api.ts";
import { CodexAttribution } from "./codex-attribution.tsx";
import { parseUrl } from "./data.ts";
import { mockBoard } from "./mock.ts";
import { Spending } from "./spending.tsx";
import { renderPage } from "./test-dom.ts";

const report: CodexAttributionReport = {
  observedUsd: 20,
  modeledUsd: 15,
  apiUsd: 600,
  unexplainedUsd: 3,
  idleUsd: 1,
  pendingUsd: 2,
  appliedUsd: 0,
  checkedPoints: 15,
  appliedPoints: 0,
  periods: [
    {
      start: "2026-09-05T21:40:00Z",
      end: "2026-09-05T22:10:00Z",
      points: 5,
      gapPoints: 3,
      gapUsd: 3,
      applied: false,
      idle: false,
    },
    {
      start: "2026-09-05T15:00:00Z",
      end: "2026-09-05T15:10:00Z",
      points: 1,
      gapPoints: 1,
      gapUsd: 1,
      applied: false,
      idle: true,
    },
  ],
};

test("Spending compares matched usage, distinguishes idle gaps and links to the same range of speeds", async () => {
  const board = { ...mockBoard("30d"), timezone: "Europe/Paris", codexAttribution: report };
  await using page = await renderPage(
    <Spending board={board} section="providers" />,
    () => null,
    "https://example.org/?view=spending&spending=providers&range=30d",
  );
  const card = document.querySelector<HTMLDetailsElement>(".ca")!;
  expect(card.hasAttribute("open")).toBe(false);
  expect(card.querySelector(".ca-facts")!.textContent).toContain("Unexplained $4.00");
  expect(card.querySelector(".ca-facts")!.textContent).toContain("Unchecked $4.00");
  expect(card.querySelector(".ca-facts")!.textContent).toContain("Proxy estimate $12.00");
  expect(card.querySelector("table")!.textContent).toContain("75% checked");
  expect([...card.querySelectorAll("td")].map((cell) => cell.textContent)).toEqual([
    "$15.00",
    "$12.00",
    "40.0×",
    "50.0×",
  ]);
  expect(card.textContent).toContain("Preview only");
  expect(card.textContent).toContain("No proxy requests");
  expect(card.textContent).toContain("Sat 5 Sept 23:40–Sun 6 Sept 00:10");
  expect(card.querySelector("a")!.getAttribute("href")).toBe("/?view=usage&range=30d&usage=models&providers=codex");
  expect(page.calls).toEqual([]);
});

test("partial rollout shows how much was actually excluded and no comparison is invented during warmup", async () => {
  const board = mockBoard("7d", "empty");
  board.costMode = "subscription";
  board.codexAttribution = { ...report, appliedUsd: 1.5, appliedPoints: 10 };
  {
    await using page = await renderPage(<CodexAttribution board={board} />, () => null);
    expect(document.body.textContent).toContain("Partly applied");
    expect(document.body.textContent).toContain("exclude $1.50 of the $3.00 gap");
    expect(page.calls).toEqual([]);
  }
  board.codexAttribution = {
    ...report,
    modeledUsd: 0,
    apiUsd: 0,
    unexplainedUsd: 0,
    idleUsd: 0,
    checkedPoints: 0,
    periods: [],
  };
  {
    await using page = await renderPage(<CodexAttribution board={board} />, () => null);
    expect(document.body.textContent).toContain("Collecting data");
    expect(document.body.textContent).toContain("No reliable estimate yet");
    expect(document.body.textContent).not.toContain("Unexplained $0");
    expect(document.querySelector("table")).toBeNull();
    expect(page.calls).toEqual([]);
  }
});

test("a direct link opens the quota explanation above provider spend and focuses the disclosure", async () => {
  const search = "?view=spending&spending=codex&providers=codex&range=30d";
  const route = parseUrl("/", search);
  const board = { ...mockBoard(route.range), codexAttribution: report };
  await using page = await renderPage(
    <Spending board={board} section={route.spending} />,
    () => null,
    `https://example.org/${search}`,
  );
  expect(document.querySelector<HTMLDetailsElement>(".ca")?.open).toBe(true);
  expect(document.activeElement).toBe(document.querySelector(".ca > summary"));
  expect(document.querySelector('.sp-controls [aria-current="page"]')?.textContent).toBe("Providers");
  expect(page.calls).toEqual([]);
});

test("Codex estimates are absent without metered Codex usage or in list price mode", () => {
  const filtered = mockBoard("7d", "normal", ["claude"]);
  expect(renderToStaticMarkup(<CodexAttribution board={filtered} />)).toBe("");
  expect(
    renderToStaticMarkup(<CodexAttribution board={{ ...filtered, costMode: "list", codexAttribution: report }} />),
  ).toBe("");
});

test("an idle account shows the unassigned amount without sending readers to an empty speed report", async () => {
  const board = mockBoard("7d", "empty");
  board.costMode = "subscription";
  board.codexAttribution = {
    ...report,
    observedUsd: 1,
    idleUsd: 1,
    modeledUsd: 0,
    checkedPoints: 0,
    apiUsd: 0,
    unexplainedUsd: 0,
    pendingUsd: 0,
    periods: report.periods.filter((p) => p.idle),
  };
  await using page = await renderPage(<CodexAttribution board={board} />, () => null);
  expect(document.body.textContent).toContain("No requests");
  expect(document.body.textContent).toContain("$1.00 had no proxy requests");
  expect(document.querySelector(".ca table, .ca a")).toBeNull();
  expect(page.calls).toEqual([]);
});
