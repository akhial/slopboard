import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SpeedUsage } from "../shared/api.ts";
import { unzipSync, strFromU8 } from "fflate";
import { zipPngs } from "./share-card.ts";
import { mockPersonDetail } from "./mock.ts";
import { ShareStatsButton } from "./share-dialog.tsx";
import { shareDescription, shareStats } from "./share-stats.ts";

function report() {
  return mockPersonDetail("mira", "2026-10", "normal", null, Date.parse("2026-10-27T15:00:00Z"))!;
}

test("only list prices reach the card and alt text, independent of cost mode and report sort order", () => {
  const detail = report();
  detail.summary.listCostUsd = 12345.67;
  for (const row of detail.models) row.listCostUsd = 1;
  const stats = shareStats(detail)!;
  expect(stats.apiValue).toBe("$12,346");
  expect(shareDescription(stats, "totals")).toContain("$12,346 API equivalent");

  detail.costMode = "list";
  detail.summary.costUsd = 364.12;
  detail.summary.subsidyMultiplier = 33.9;
  detail.summary.teamCostUsd = 4000;
  detail.person.id = "private-id";
  detail.people[0]!.name = "Hidden teammate";
  detail.recent = [];
  detail.models.reverse();
  for (const row of [...detail.daily, ...detail.models]) row.costUsd = 17.12;
  expect(shareStats(detail)).toEqual(stats);
  expect(JSON.stringify(stats)).not.toMatch(/costUsd|subsidy|quota|team|recent|private-id|Hidden teammate/i);
});

test("missing prices are marked even if subscription costs are known", () => {
  const detail = report();
  detail.models[0]!.listCostUsd = null;
  detail.summary.listCostUsd = 999.98;
  expect(shareStats(detail)?.apiValue).toBe("$999+");
  detail.summary.listCostUsd = null;
  expect(shareStats(detail)?.apiValue).toBe("Unpriced");
  detail.summary.tokens.total = 0;
  expect(shareStats(detail)).toBeNull();
  expect(renderToStaticMarkup(<ShareStatsButton detail={detail} disabled={false} />)).toBe("");
});

test("the model grid uses tokens and the speed totals include every model, even those grouped together", () => {
  const detail = report();
  const speed = (speed: SpeedUsage["speed"], requests: number) => ({
    speed,
    requests,
    tokens: 0,
    firstTokenMs: 0,
    timedRequests: 0,
  });
  const row = detail.models[0]!;
  const model = (model: string, tokens: number, codexSpeeds: SpeedUsage[] = []) => ({
    ...row,
    model,
    displayName: model,
    provider: "mixed",
    tokens: { ...row.tokens, total: tokens },
    codexSpeeds,
  });
  detail.models = [
    model("gemini-4-neon", 20),
    model("gpt-astra", 24, [speed("fast", 12), speed("ultrafast", 4), speed("auto", 100)]),
    model("claude-opus", 40),
    ...Array.from({ length: 4 }, (_, i) => model(`model-${i}`, 3)),
    model("tiny", 2, [speed("fast", 9)]),
    model("extra", 2),
    model("no-usage", 0),
  ];
  const stats = shareStats(detail)!;
  expect(stats.mix.count).toBe(9);
  expect(stats.mix.rows).toHaveLength(7);
  expect(stats.mix.rows.slice(0, 3).map((m) => m.family)).toEqual(["claude", "openai", "gemini"]);
  expect(stats.mix.rows[0]?.share).toBe(0.4);
  expect(stats.mix.rows.at(-1)).toEqual({ name: "3 other models", family: "other", share: 0.07 });
  expect(stats.highlights).toContainEqual({ label: "Fast requests", value: "21" });
  expect(stats.highlights).toContainEqual({ label: "Ultrafast requests", value: "4" });
});

test("the date range, peak and streak follow the filtered profile, preserving inactive days and sparse histories", () => {
  const detail = report();
  detail.providers = ["codex"];
  detail.person.streakDays = 40;
  detail.summary.daysInPeriod = 3;
  const day = (date: string, n: number) => ({
    ...detail.daily[0]!,
    day: date,
    tokens: { ...detail.daily[0]!.tokens, total: n },
  });
  detail.daily = [day("2026-10-01", 7), day("2026-10-02", 0), day("2026-10-03", 13)];
  const stats = shareStats(detail)!;
  expect(stats.chart.bars).toEqual([7, 0, 13]);
  expect(stats.chart.cumulative).toEqual([0, 7, 7, 20]);
  expect(stats.chart.peakDay).toBe("2026-10-03");
  expect(stats.streak).toBe(40);
  expect(stats.filter).toBe("Codex");
  expect(stats.period).toBe("1–3 Oct 2026");
  detail.month = "all";
  detail.daily.unshift(day("2020-01-01", 10));
  detail.summary.daysInPeriod = 2468;
  const all = shareStats(detail)!;
  expect(all.period).toStartWith("All time");
  expect(all.chart.bars.length).toBeLessThanOrEqual(90);
  expect(all.chart.bars.at(-1)).toBe(13);
  expect(all.chart.peak).toBe(13);
});

test("each image gets its own alt text and the combined GIF describes all three once", () => {
  const stats = shareStats(report())!;
  const totals = shareDescription(stats, "totals");
  const activity = shareDescription(stats, "activity");
  const models = shareDescription(stats, "models");
  expect(totals).toContain(`${stats.tokens} tokens`);
  expect(totals).not.toMatch(/peak|streak|model ·/i);
  expect(activity).toContain(`${stats.streak}-day current streak`);
  expect(activity).toContain(`${stats.dailyAverage} on average`);
  expect(activity).not.toMatch(/equivalent|requests|share by model/i);
  expect(models).toContain(stats.mix.rows[0]!.name);
  expect(models).not.toMatch(/equivalent|requests|streak/i);
  const combined = shareDescription(stats, "all");
  expect(combined.split(stats.period)).toHaveLength(2);
  for (const alt of [totals, activity, models]) {
    expect(combined).toContain(alt.split("\n").slice(1).join("\n"));
    expect(alt).toStartWith(`${stats.name} · ${stats.period}`);
  }
});

test("a long history sums every day for totals but charts the peak in each activity interval", () => {
  const detail = report();
  detail.summary.daysInPeriod = 92;
  detail.summary.activeDays = 3;
  detail.summary.tokens.total = 9200;
  detail.daily = [4000, 4200, 1000].map((total, i) => ({
    ...detail.daily[0]!,
    day: ["2026-10-01", "2026-10-02", "2026-12-31"][i]!,
    tokens: { ...detail.daily[0]!.tokens, total },
  }));
  const stats = shareStats(detail)!;
  expect(stats.dailyAverage).toBe("100");
  expect(stats.chart.step).toBe(2);
  expect(stats.chart.bars.slice(0, 2)).toEqual([4200, 0]);
  expect(stats.chart.cumulative.slice(0, 3)).toEqual([0, 8200, 8200]);
  expect(stats.chart.cumulative.at(-1)).toBe(9200);
});

test("the ZIP pairs each preview with the correct alt text and cancels between images", async () => {
  const stats = shareStats(report())!;
  const controller = new AbortController();
  const getPng = async (name: string) => new Blob([name]);
  const file = await zipPngs(stats, getPng, controller.signal);
  expect(file.type).toBe("application/zip");
  const files = unzipSync(new Uint8Array(await file.arrayBuffer()));
  expect(Object.keys(files)).toHaveLength(6);
  for (const [i, name] of (["totals", "activity", "models"] as const).entries()) {
    const base = `${i + 1}-${name}`;
    expect(strFromU8(files[`${base}.png`]!)).toBe(name);
    expect(strFromU8(files[`${base}-alt.txt`]!)).toBe(shareDescription(stats, name));
  }
  let count = 0;
  await expect(
    zipPngs(
      stats,
      async (card) => {
        count++;
        controller.abort();
        return getPng(card);
      },
      controller.signal,
    ),
  ).rejects.toThrow();
  expect(count).toBe(1);
});

test("MP4 offers both sizes and all cards, even when the browser lacks H.264 encoding", async () => {
  const { renderPage } = await import("./test-dom.ts");
  await using page = await renderPage(<ShareStatsButton detail={report()} disabled={false} />, () => null);
  await page.click("Export");
  await page.click("MP4");
  const sizes = document.querySelector<HTMLSelectElement>('select[aria-label="Video resolution"]')!;
  expect(sizes.value).toBe("1080");
  expect(Array.from(sizes.options, (o) => o.value)).toEqual(["1080", "720"]);
  await page.click("All 3");
  expect(page.button("All 3").getAttribute("aria-pressed")).toBe("true");
  expect(document.querySelector(".share-preview [role=alert]")?.textContent).toContain("H.264");
  expect(page.button("Download MP4").disabled).toBe(true);
  await page.click("PNG");
  expect(page.button("Totals").getAttribute("aria-pressed")).toBe("true");
  expect(document.querySelector("dialog select")).toBeNull();
  expect(page.calls).toEqual([]);
});
