import { expect, test } from "bun:test";
import { useEffect, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Board } from "../shared/api.ts";
import { Models } from "./lists.tsx";
import { mockBoard, mockPersonDetail } from "./mock.ts";
import { PersonPage } from "./person-page.tsx";
import { PoolStrip } from "./pools.tsx";
import { Spending } from "./spending.tsx";
import { renderPage } from "./test-dom.ts";

function MeasuredStrip({ board }: { board: Board }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    Object.defineProperty(window.HTMLElement.prototype, "clientWidth", { configurable: true, value: 420 });
    setReady(true);
  }, []);
  return ready ? <PoolStrip board={board} /> : null;
}

const prevLocation = globalThis.location;
if (!prevLocation) {
  (globalThis as unknown as { location: { pathname: string; search: string } }).location = {
    pathname: "/",
    search: "?view=spending&spending=providers",
  };
}

test("Spending, Models, PoolStrip, and PersonPage show both with-promo and 1x baseline subsidization when active", () => {
  const board = mockBoard("7d");
  const claudeEcon = board.providerEconomics[0]!;
  claudeEcon.subsidyMultiplier = 80;
  claudeEcon.baseSubsidyMultiplier = 40;
  claudeEcon.apiUsdPerQuotaWeek = 3600;
  claudeEcon.baseApiUsdPerQuotaWeek = 1800;

  const claudeModel = board.models[0]!;
  claudeModel.subsidyMultiplier = 80;
  claudeModel.baseSubsidyMultiplier = 40;

  const claudePool = board.pools[0]!;
  claudePool.usageMultiplier = {
    multiplier: 2,
    startsAt: "2026-12-21T19:00:00.000Z",
    endsAt: "2027-01-04T00:00:00.000Z",
    note: "Anthropic Holiday 2x usage promotion",
  };

  const providersHtml = renderToStaticMarkup(<Spending board={board} section="providers" />);
  expect(providersHtml).toContain("80.0×");
  expect(providersHtml).toContain("40.0× base");
  expect(providersHtml).toContain("40.0× without promo");
  expect(providersHtml).toContain("$1,800 without promo");
  expect(providersHtml).toContain("usage-multiplier promotions");

  const modelsHtml = renderToStaticMarkup(<Spending board={board} section="models" />);
  expect(modelsHtml).toContain("80.0×");
  expect(modelsHtml).toContain("40.0× base");
  expect(modelsHtml).toContain("40.0× without promo");

  const usageModelsHtml = renderToStaticMarkup(<Models board={board} />);
  expect(usageModelsHtml).toContain("80.0× subsidy (40.0× without promo)");

  const poolsHtml = renderToStaticMarkup(<PoolStrip board={board} />);
  expect(poolsHtml).toContain("u-promo-pill");
  expect(poolsHtml).toContain("2× usage");
  expect(poolsHtml).toContain("4 Jan 01:00");
  expect(poolsHtml).toContain("Anthropic Holiday 2x usage promotion");

  const detail = mockPersonDetail("mira")!;
  detail.summary.subsidyMultiplier = 80;
  detail.summary.baseSubsidyMultiplier = 40;
  detail.models[0]!.subsidyMultiplier = 80;
  detail.models[0]!.baseSubsidyMultiplier = 40;
  detail.byProvider[0]!.subsidyMultiplier = 80;
  detail.byProvider[0]!.baseSubsidyMultiplier = 40;

  const personHtml = renderToStaticMarkup(
    <PersonPage detail={detail} requestedMonth={null} switching={false} section={null} />,
  );
  expect(personHtml).toContain("80.0×");
  expect(personHtml).toContain("(40.0× base)");

  const personModelsHtml = renderToStaticMarkup(
    <PersonPage detail={detail} requestedMonth={null} switching={false} section="models" />,
  );
  expect(personModelsHtml).toContain("80.0×");
  expect(personModelsHtml).toContain("(40.0× base)");
});

test("Spending, Models, PoolStrip, and PersonPage omit promo baseline labels when no promo applied", () => {
  const board = mockBoard("7d");
  const providersHtml = renderToStaticMarkup(<Spending board={board} section="providers" />);
  expect(providersHtml).not.toContain("without promo");
  expect(providersHtml).not.toContain("sp-base");
  expect(providersHtml).not.toContain("usage-multiplier promotions");

  const usageModelsHtml = renderToStaticMarkup(<Models board={board} />);
  expect(usageModelsHtml).not.toContain("without promo");

  const poolsHtml = renderToStaticMarkup(<PoolStrip board={board} />);
  expect(poolsHtml).not.toContain("u-promo-pill");

  const detail = mockPersonDetail("mira")!;
  const personHtml = renderToStaticMarkup(
    <PersonPage detail={detail} requestedMonth={null} switching={false} section={null} />,
  );
  expect(personHtml).not.toContain(" base)");
});

test("PoolStrip draws a vertical promo-end line on the quota forecast graph when promo ends within the forecast window", async () => {
  const board = mockBoard("7d");
  board.timezone = "Africa/Algiers";
  board.generatedAt = "2027-01-01T20:00:00.000Z";
  const claudePool = board.pools[0]!;
  const promoEndIso = "2027-01-04T00:00:00.000Z";
  claudePool.usageMultiplier = {
    multiplier: 2,
    startsAt: "2026-12-21T19:00:00.000Z",
    endsAt: promoEndIso,
    note: "Anthropic Holiday 2x usage promotion",
  };
  claudePool.recorded = [
    { at: "2026-12-27T00:00:00.000Z", remaining: 340 },
    { at: "2027-01-01T20:00:00.000Z", remaining: 255 },
  ];
  claudePool.projected = [
    { at: "2027-01-01T20:00:00.000Z", remaining: 255 },
    { at: promoEndIso, remaining: 145 },
    { at: "2027-01-09T20:00:00.000Z", remaining: 80 },
  ];

  await using _page = await renderPage(<MeasuredStrip board={board} />, () => ({}));
  const marker = document.querySelector(".u-promo-marker");
  expect(marker).not.toBeNull();
  expect(marker?.getAttribute("data-promo-end")).toBe(promoEndIso);
  expect(document.querySelector(".u-promo-line")).not.toBeNull();
  expect(document.querySelector(".u-promo-dot")).not.toBeNull();
  expect(document.querySelector(".u-promo-label")?.textContent).toBe("2× ends · Mon 01:00");
  expect(document.querySelector(".u-promo-pill")?.textContent).toContain("4 Jan 01:00");
});
