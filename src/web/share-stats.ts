import type { PersonDetail, PersonModelRow } from "../shared/api.ts";
import { providerLabel } from "./data.ts";
import { compact, dayLabel, full, pct, usd } from "./format.ts";

function family({ model, provider }: PersonModelRow): "claude" | "gemini" | "openai" | "other" {
  if (/claude/i.test(model) || /^(claude|anthropic)$/.test(provider)) return "claude";
  if (/gemini|neon/i.test(model) || /^(gemini|antigravity|google)$/.test(provider)) return "gemini";
  if (/gpt|astra/i.test(model) || /^(openai|codex)$/.test(provider)) return "openai";
  return "other";
}

function modelMix(models: PersonModelRow[]) {
  const rows = models
    .filter((row) => row.tokens.total > 0)
    .sort((a, b) => b.tokens.total - a.tokens.total || a.model.localeCompare(b.model));
  const total = rows.reduce((sum, row) => sum + row.tokens.total, 0);
  const top = rows.slice(0, rows.length > 7 ? 6 : 7).map((row) => ({
    name: row.displayName,
    family: family(row),
    share: row.tokens.total / total,
  }));
  if (rows.length > top.length) {
    const rest = rows.slice(top.length);
    top.push({
      name: `${rest.length} other models`,
      family: "other",
      share: rest.reduce((sum, row) => sum + row.tokens.total, 0) / total,
    });
  }
  return { count: rows.length, rows: top };
}

// Keep the daily scale for short reports. For long histories show the highest day
// in each interval so the annotated peak and every bar still have the same unit.
function activity({ daily, summary }: PersonDetail) {
  const first = daily[0]!.day;
  const last = daily[daily.length - 1]!.day;
  const span = summary.daysInPeriod;
  const step = Math.max(1, Math.ceil(span / 90));
  const bars = Array<number>(Math.ceil(span / step)).fill(0);
  const totals = Array<number>(bars.length).fill(0);
  let peak = 0;
  let peakDay = first;
  for (const row of daily) {
    const index = Math.floor((Date.parse(row.day) - Date.parse(first)) / 86_400_000 / step);
    totals[index] = (totals[index] ?? 0) + row.tokens.total;
    bars[index] = Math.max(bars[index] ?? 0, row.tokens.total);
    if (row.tokens.total > peak) {
      peak = row.tokens.total;
      peakDay = row.day;
    }
  }
  const cumulative = [0];
  for (const tokens of totals) cumulative.push(cumulative.at(-1)! + tokens);
  return { first, last, step, peak, peakDay, bars, cumulative };
}

const dateRange = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});
const total = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

/** Only this snapshot reaches the renderer. Never pass the report, its cost mode or private spend to it. */
export function shareStats(detail: PersonDetail) {
  const { person, summary, models, month, providers } = detail;
  if (!summary.tokens.total || !detail.daily.length) return null;
  const price = summary.listCostUsd;
  const partial = price !== null && models.some((row) => row.tokens.total > 0 && row.listCostUsd === null);
  const value =
    price === null
      ? "Unpriced"
      : partial
        ? `$${price.toLocaleString("en-US", { maximumFractionDigits: price < 100 ? 2 : 0, roundingMode: "floor" })}+`
        : price < 100
          ? usd(price)
          : `$${full(price)}`;
  const speeds = models.flatMap((row) => row.codexSpeeds);
  const requests = (speed: "fast" | "ultrafast") =>
    speeds.reduce((n, row) => n + (row.speed === speed ? row.requests : 0), 0);
  const fast = requests("fast");
  const ultra = requests("ultrafast");
  const chart = activity(detail);
  const dates = dateRange.formatRange(new Date(chart.first), new Date(chart.last)).replace(/\s*–\s*/g, "–");
  const period = month === "all" ? `All time · ${dates}` : dates;
  const highlights = [
    { label: "Requests", value: full(summary.requests) },
    ...(fast ? [{ label: "Fast requests", value: full(fast) }] : []),
    ...(ultra ? [{ label: "Ultrafast requests", value: full(ultra) }] : []),
    ...(summary.subagents ? [{ label: "Subagents", value: full(summary.subagents) }] : []),
    { label: "Threads", value: full(summary.threads) },
    { label: "Output tokens", value: compact(summary.tokens.output) },
    { label: "Cache hit rate", value: pct(summary.cacheHitRate) },
  ].slice(0, 4);
  return {
    name: person.name,
    period,
    filter: providers?.map(providerLabel).join(" + "),
    month,
    tokens: total.format(summary.tokens.total),
    apiValue: value,
    partial,
    streak: person.streakDays,
    activeDays: summary.activeDays,
    dailyAverage: compact(summary.tokens.total / summary.daysInPeriod),
    highlights,
    chart,
    mix: modelMix(models),
  };
}

export type ShareStats = NonNullable<ReturnType<typeof shareStats>>;

export function tokenPercent(share: number) {
  if (share < 0.001) return "<0.1%";
  if (share > 0.999 && share < 1) return ">99.9%";
  return `${(share * 100).toFixed(1)}%`;
}

export const cardNames = { totals: "Totals", activity: "Activity", models: "Models" } as const;
export type Card = keyof typeof cardNames;
export const cards = Object.keys(cardNames) as Card[];

export function shareDescription(stats: ShareStats, card: Card | "all") {
  const { name, period, filter, tokens, apiValue, streak, activeDays, chart, mix, highlights } = stats;
  const models = mix.rows.map((m) => `${m.name} ${tokenPercent(m.share)}`);
  const descriptions = {
    totals: [
      `${tokens} tokens · ${apiValue} API equivalent${stats.partial ? " (priced models only)" : ""}`,
      highlights.map((h) => `${h.value} ${h.label.toLowerCase()}`).join(" · "),
    ].join("\n"),
    activity: [
      `${streak}-day current streak · ${activeDays} active ${activeDays === 1 ? "day" : "days"}`,
      `Daily tokens · ${stats.dailyAverage} on average · Peak of ${compact(chart.peak)} on ${dayLabel(chart.peakDay, false)}`,
    ].join("\n"),
    models: models.length ? `Token share by model · ${models.join(", ")}` : "No model breakdown available",
  };
  const header = [name, period, filter].filter(Boolean).join(" · ");
  return [header, ...(card === "all" ? Object.values(descriptions) : [descriptions[card]])].join("\n");
}
