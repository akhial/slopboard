import type { ActiveUsageMultiplier } from "../shared/api.ts";
import type { Db } from "./db.ts";

export interface UsageMultiplierWindow {
  id: number;
  provider: string;
  multiplier: number;
  startsAtMs: number;
  endsAtMs: number | null;
  note: string | null;
}

function toMs(v: unknown): number {
  if (v instanceof Date) return v.getTime();
  if (typeof v === "number") return v;
  return Date.parse(String(v));
}

function toMsOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const ms = toMs(v);
  return Number.isFinite(ms) ? ms : null;
}

/** Loads all configured provider usage-multiplier windows, newest start first per provider. */
export async function loadUsageMultipliers(sql: Db): Promise<UsageMultiplierWindow[]> {
  const rows = await sql<Record<string, unknown>[]>`
    select id, provider, multiplier::float8 as multiplier, starts_at, ends_at, note
    from usage_multipliers
    order by provider asc, starts_at desc, id desc`;
  return rows.map((r) => ({
    id: Number(r.id),
    provider: String(r.provider).trim().toLowerCase(),
    multiplier: Number(r.multiplier),
    startsAtMs: toMs(r.starts_at),
    endsAtMs: toMsOrNull(r.ends_at),
    note: r.note === null || r.note === undefined ? null : String(r.note),
  }));
}

function findWindow(
  windows: readonly UsageMultiplierWindow[],
  provider: string,
  tsMs: number,
): UsageMultiplierWindow | null {
  const norm = provider.trim().toLowerCase();
  let best: UsageMultiplierWindow | null = null;
  for (const w of windows) {
    if (w.provider !== norm) continue;
    if (tsMs < w.startsAtMs) continue;
    if (w.endsAtMs !== null && tsMs >= w.endsAtMs) continue;
    if (!best || w.startsAtMs > best.startsAtMs || (w.startsAtMs === best.startsAtMs && w.id > best.id)) {
      best = w;
    }
  }
  return best;
}

/**
 * Returns the effective usage multiplier for `provider` at `tsMs`, matching the
 * SQL helper `usage_multiplier_at(provider, ts)` (highest `starts_at`, then `id`).
 */
export function usageMultiplierAt(windows: readonly UsageMultiplierWindow[], provider: string, tsMs: number): number {
  const w = findWindow(windows, provider, tsMs);
  return w && Number.isFinite(w.multiplier) && w.multiplier > 0 ? w.multiplier : 1;
}

/** Pre-filters windows for a single provider for fast lookups inside attribution loops. */
export function usageMultiplierFnFor(
  windows: readonly UsageMultiplierWindow[],
  provider: string,
): (tsMs: number) => number {
  const norm = provider.trim().toLowerCase();
  const filtered = windows
    .filter((w) => w.provider === norm && Number.isFinite(w.multiplier) && w.multiplier > 0)
    .sort((a, b) => b.startsAtMs - a.startsAtMs || b.id - a.id);
  if (filtered.length === 0) return () => 1;
  return (tsMs: number) => {
    for (const w of filtered) {
      if (tsMs >= w.startsAtMs && (w.endsAtMs === null || tsMs < w.endsAtMs)) {
        return w.multiplier;
      }
    }
    return 1;
  };
}

/** Returns the active non-1x promotion for `provider` at `nowMs`, or `null` when running at 1x. */
export function activeUsageMultiplierAt(
  windows: readonly UsageMultiplierWindow[],
  provider: string,
  nowMs: number,
): ActiveUsageMultiplier | null {
  const w = findWindow(windows, provider, nowMs);
  if (!w || !Number.isFinite(w.multiplier) || w.multiplier <= 0 || w.multiplier === 1) return null;
  return {
    multiplier: w.multiplier,
    startsAt: new Date(w.startsAtMs).toISOString(),
    endsAt: w.endsAtMs !== null ? new Date(w.endsAtMs).toISOString() : null,
    note: w.note,
  };
}

/** An upcoming limited-time boosted promotion cutoff where the usage multiplier drops. */
export interface EndingUsagePromo {
  multiplier: number;
  afterMultiplier: number;
  startsAtMs: number;
  endsAtMs: number;
  note: string | null;
}

/**
 * Returns upcoming limited-time boosted promotion cutoffs (`multiplier > afterMultiplier`)
 * for `provider` whose `endsAtMs` falls in `(nowMs, horizonEndMs]`, ordered soonest first.
 * Ignores windows seamlessly extended at the same or higher multiplier at `endsAtMs`.
 */
export function endingUsagePromosFor(
  windows: readonly UsageMultiplierWindow[],
  provider: string,
  nowMs: number,
  horizonEndMs: number,
): EndingUsagePromo[] {
  if (!(horizonEndMs > nowMs) || windows.length === 0) return [];
  const norm = provider.trim().toLowerCase();
  const out: EndingUsagePromo[] = [];
  const seenEnds = new Set<number>();

  for (const w of windows) {
    if (w.provider !== norm) continue;
    if (w.endsAtMs === null || w.endsAtMs <= nowMs || w.endsAtMs > horizonEndMs) continue;
    if (!(w.endsAtMs > w.startsAtMs) || !Number.isFinite(w.multiplier) || w.multiplier <= 1) continue;
    // Ensure this window is actually the active winner right before it ends,
    // and that the multiplier strictly drops at `endsAtMs`.
    const winner = findWindow(windows, norm, w.endsAtMs - 1);
    if (!winner || winner.id !== w.id) continue;
    const afterMultiplier = usageMultiplierAt(windows, norm, w.endsAtMs);
    if (!(w.multiplier > afterMultiplier)) continue;
    if (seenEnds.has(w.endsAtMs)) continue;
    seenEnds.add(w.endsAtMs);
    out.push({
      multiplier: w.multiplier,
      afterMultiplier,
      startsAtMs: w.startsAtMs,
      endsAtMs: w.endsAtMs,
      note: w.note,
    });
  }

  out.sort((a, b) => a.endsAtMs - b.endsAtMs);
  return out;
}

/**
 * Exact time-weighted average usage multiplier for `provider` over `[startMs, endMs)`.
 * Used by burn-sprint capacity estimates so sprints straddling a promo boundary
 * accurately reflect expected tokens per quota week.
 */
export function averageUsageMultiplierOver(
  windows: readonly UsageMultiplierWindow[],
  provider: string,
  startMs: number,
  endMs: number,
): number {
  if (!(endMs > startMs)) return usageMultiplierAt(windows, provider, startMs);
  const norm = provider.trim().toLowerCase();
  const relevant = windows.filter((w) => w.provider === norm);
  if (relevant.length === 0) return 1;

  const points = new Set<number>([startMs, endMs]);
  for (const w of relevant) {
    if (w.startsAtMs > startMs && w.startsAtMs < endMs) points.add(w.startsAtMs);
    if (w.endsAtMs !== null && w.endsAtMs > startMs && w.endsAtMs < endMs) points.add(w.endsAtMs);
  }
  const sorted = [...points].sort((a, b) => a - b);
  let weighted = 0;
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    weighted += usageMultiplierAt(relevant, norm, a) * (b - a);
  }
  return weighted / (endMs - startMs);
}
