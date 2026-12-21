// Quota holders and dated account-equivalent allocations.
//
// Upstream subscriptions are pooled through CLIProxyAPI, so holders (e.g. Memo,
// TaalimUP, Speed Transfer, Wizuit) own fungible account-equivalent seats per
// provider rather than individual email credentials. One holder may be marked
// as the remainder holder (`is_remainder = true`) to automatically absorb any
// unallocated pool supply.

import type {
  HolderChangeEvent,
  HolderMonthlyBilling,
  HolderMonthlyBillingEntry,
  HolderOverview,
  HolderPoolBalance,
  HolderProviderAllocation,
  HolderProviderBilling,
  HolderSeatSegment,
  HolderSummary,
} from "../shared/api.ts";
import { parseIsoDate, todayInTz } from "./dates.ts";
import { type Db, num } from "./db.ts";
import { slugify } from "./format.ts";
import { UsageError } from "./keys.ts";
import { periodAt } from "./subscription-periods.ts";
import { type AccountSummary, canonicalPlan, defaultPlanMonthlyCost, listSubscriptions } from "./subscriptions.ts";

export { parseIsoDate, todayInTz } from "./dates.ts";

const PROVIDER_ORDER = ["claude", "codex", "antigravity"];
const PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const EPSILON = 1e-9;

/** Top-tier plan per provider used as the 1.0 account-equivalent unit. */
const TOP_TIER_PLAN: Record<string, string> = {
  claude: "max20",
  codex: "pro",
  antigravity: "ultra",
};

/** Relative account-equivalent units per plan (matches src/server/pools.ts). */
const PLAN_EQUIVALENT_UNITS: Record<string, Record<string, number>> = {
  claude: { pro: 0.1, max5: 0.5, max20: 1.0, max: 1.0, free: 0 },
  codex: { plus: 0.1, team: 0.15, prolite: 0.5, pro: 1.0, promax: 2.5, free: 0 },
  antigravity: { pro: 0.1, ultra: 1.0, free: 0 },
};

export interface HolderRow {
  id: string;
  name: string;
  isRemainder: boolean;
  note: string | null;
  createdAt: string;
}

export interface AllocationRow {
  holderId: string;
  provider: string;
  /** ISO date ("YYYY-MM-DD"). */
  effectiveFrom: string;
  seats: number;
  note: string | null;
}

interface HolderAdvance {
  holderId: string;
  provider: string;
  monthStart: string;
  amountUsd: number;
}

export interface ProviderSupply {
  provider: string;
  activeAccounts: number;
  cancellingAccounts: number;
  activeSeats: number;
  continuingSeats: number;
  activeMonthlyCostUsd: number;
  continuingMonthlyCostUsd: number;
  unitMonthlyCostUsd: number;
}

export interface HolderMonthRow {
  holderId: string;
  holderName: string;
  isRemainder: boolean;
  provider: string;
  avgSeats: number;
  endSeats: number;
  proratedMonthlyCostUsd: number;
  endMonthlyCostUsd: number;
}

export interface HolderMonthSummary {
  month: string;
  days: number;
  remainderHolderName: string | null;
  pools: HolderPoolBalance[];
  rows: HolderMonthRow[];
  changes: HolderChangeEvent[];
}

const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;
const round2 = (v: number): number => Math.round(v * 100) / 100;

function compareProviders(a: string, b: string): number {
  const ia = PROVIDER_ORDER.indexOf(a);
  const ib = PROVIDER_ORDER.indexOf(b);
  if (ia !== -1 || ib !== -1) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
  return a.localeCompare(b);
}

function toIsoDate(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

/** Validates a provider slug (e.g. "claude", "codex", "antigravity"). */
export function normalizeProvider(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (!PROVIDER_RE.test(clean)) throw new UsageError(`invalid provider "${raw}"`);
  return clean;
}

/** Account-equivalent weight for one upstream subscription (1.0 = standard $200-tier seat for that provider). */
export function accountEquivalentUnits(provider: string, plan: string | null, monthlyCostUsd: number | null): number {
  const p = provider.trim().toLowerCase();
  const pl = canonicalPlan(p, plan);
  const map = PLAN_EQUIVALENT_UNITS[p];
  if (map && pl && map[pl] !== undefined) return map[pl]!;
  if (monthlyCostUsd !== null && monthlyCostUsd <= 0) return 0;
  if (monthlyCostUsd !== null && monthlyCostUsd > 0) {
    const unitCost = defaultUnitMonthlyCost(p);
    if (unitCost > 0) return round4(monthlyCostUsd / unitCost);
  }
  return 1.0;
}

/** Default monthly USD per 1.0 top-tier account-equivalent for a provider. */
export function defaultUnitMonthlyCost(provider: string): number {
  const p = provider.trim().toLowerCase();
  const topPlan = TOP_TIER_PLAN[p];
  return defaultPlanMonthlyCost(p, topPlan) ?? 200;
}

/** Aggregates live upstream subscription supply per provider at `nowMs`. */
export function summarizePoolSupply(
  subs: readonly AccountSummary[],
  nowMs: number,
  opts?: { tierAtMs?: number },
): Map<string, ProviderSupply> {
  const tierAtMs = opts?.tierAtMs ?? nowMs;
  const byProvider = new Map<
    string,
    {
      activeAccounts: number;
      cancellingAccounts: number;
      activeSeats: number;
      continuingSeats: number;
      activeMonthlyCostUsd: number;
      continuingMonthlyCostUsd: number;
    }
  >();

  for (const s of subs) {
    const provider = s.provider.trim().toLowerCase();
    const past = periodAt(s.periods, nowMs);
    if (past === null) continue;
    const start = s.startsOn ? Date.parse(s.startsOn) : s.tierHistory?.[0]?.startMs;
    if (!past && start != null && tierAtMs < start) continue;
    const endsMs = past?.endMs ?? (s.endsAt !== null ? Date.parse(s.endsAt) : null);
    if (endsMs !== null && nowMs >= endsMs) continue;
    // The same tier can span a lapse and restart. Only the first observed
    // tier can extend back to a paid start that predates quota polling.
    const tier = s.tierHistory?.find(
      (t, index) => (index === 0 || t.startMs <= tierAtMs) && (t.endMs === null || tierAtMs < t.endMs),
    );
    // The archived final rate takes precedence over later plan changes.
    const rate = past && (!tier?.endMs || tier.endMs >= past.endMs) ? past : (tier ?? s);
    const { plan, monthlyCostUsd } = rate;
    const cost = monthlyCostUsd ?? 0;
    if (cost <= 0) continue;
    const units = accountEquivalentUnits(provider, plan, monthlyCostUsd);
    if (units <= 0) continue;

    let entry = byProvider.get(provider);
    if (!entry) {
      entry = {
        activeAccounts: 0,
        cancellingAccounts: 0,
        activeSeats: 0,
        continuingSeats: 0,
        activeMonthlyCostUsd: 0,
        continuingMonthlyCostUsd: 0,
      };
      byProvider.set(provider, entry);
    }
    entry.activeAccounts += 1;
    entry.activeSeats += units;
    entry.activeMonthlyCostUsd += cost;
    if (endsMs === null) {
      entry.continuingSeats += units;
      entry.continuingMonthlyCostUsd += cost;
    } else {
      entry.cancellingAccounts += 1;
    }
  }

  const out = new Map<string, ProviderSupply>();
  for (const [provider, e] of byProvider) {
    const activeSeats = round4(e.activeSeats);
    const continuingSeats = round4(e.continuingSeats);
    const unitMonthlyCostUsd =
      activeSeats > 0 ? round2(e.activeMonthlyCostUsd / activeSeats) : defaultUnitMonthlyCost(provider);
    out.set(provider, {
      provider,
      activeAccounts: e.activeAccounts,
      cancellingAccounts: e.cancellingAccounts,
      activeSeats,
      continuingSeats,
      activeMonthlyCostUsd: round2(e.activeMonthlyCostUsd),
      continuingMonthlyCostUsd: round2(e.continuingMonthlyCostUsd),
      unitMonthlyCostUsd,
    });
  }
  return out;
}

/** Resolves each `(holderId, provider)` explicit allocation effective on `asOf` ("YYYY-MM-DD"). */
export function resolveExplicitAllocationsAsOf(
  allocations: readonly AllocationRow[],
  asOf: string,
): Map<string, { seats: number; effectiveFrom: string }> {
  const best = new Map<string, { seats: number; effectiveFrom: string }>();
  for (const a of allocations) {
    if (a.effectiveFrom > asOf) continue;
    const key = `${a.holderId}\0${a.provider}`;
    const prev = best.get(key);
    if (!prev || a.effectiveFrom >= prev.effectiveFrom) {
      best.set(key, { seats: a.seats, effectiveFrom: a.effectiveFrom });
    }
  }
  return best;
}

/** Builds chronological change events (oldest -> newest computed, returned newest first). */
export function buildChangeEvents(
  holders: readonly HolderRow[],
  allocations: readonly AllocationRow[],
  opts: { providersFilter?: readonly string[] | null; holderId?: string | null; limit?: number } = {},
): HolderChangeEvent[] {
  const nameOf = new Map(holders.map((h) => [h.id, h.name]));
  const filterSet = opts.providersFilter ? new Set(opts.providersFilter.map((p) => p.toLowerCase())) : null;
  const sorted = [...allocations]
    .filter((a) => (!filterSet || filterSet.has(a.provider)) && (!opts.holderId || a.holderId === opts.holderId))
    .sort(
      (a, b) =>
        a.effectiveFrom.localeCompare(b.effectiveFrom) ||
        a.provider.localeCompare(b.provider) ||
        a.holderId.localeCompare(b.holderId),
    );

  const lastSeats = new Map<string, number>();
  const events: HolderChangeEvent[] = [];
  for (const a of sorted) {
    const key = `${a.holderId}\0${a.provider}`;
    const prev = lastSeats.get(key) ?? 0;
    lastSeats.set(key, a.seats);
    events.push({
      date: a.effectiveFrom,
      provider: a.provider,
      holderId: a.holderId,
      holderName: nameOf.get(a.holderId) ?? a.holderId,
      previousSeats: round4(prev),
      seats: round4(a.seats),
      note: a.note,
    });
  }
  events.reverse();
  return opts.limit !== undefined ? events.slice(0, opts.limit) : events;
}

const OVER_ALLOCATION_LOOKBACK_DAYS = 62;

/** Walks backward from `asOf` to find the earliest contiguous date where `provider` was over-allocated. */
function findOverAllocatedSince(input: {
  provider: string;
  asOf: string;
  holders: readonly HolderRow[];
  allocations: readonly AllocationRow[];
  supplyByProvider: ReadonlyMap<string, ProviderSupply>;
  supplyForDay?: (dayStr: string, dayMs: number) => ReadonlyMap<string, ProviderSupply>;
}): string {
  const { provider, asOf, holders, allocations, supplyByProvider, supplyForDay } = input;
  const fixedHolderIds = holders.filter((h) => !h.isRemainder).map((h) => h.id);
  const baseMs = Date.parse(`${asOf}T00:00:00Z`);
  let since = asOf;

  for (let offset = 1; offset <= OVER_ALLOCATION_LOOKBACK_DAYS; offset++) {
    const dayMs = baseMs - offset * 86_400_000;
    const dayStr = new Date(dayMs).toISOString().slice(0, 10);
    const daySupply = supplyForDay ? supplyForDay(dayStr, dayMs) : supplyByProvider;
    const activeSeats = daySupply.get(provider)?.activeSeats ?? 0;
    const explicit = resolveExplicitAllocationsAsOf(allocations, dayStr);
    let allocated = 0;
    for (const id of fixedHolderIds) {
      allocated += explicit.get(`${id}\0${provider}`)?.seats ?? 0;
    }
    if (round4(allocated) > round4(activeSeats) + EPSILON) {
      since = dayStr;
    } else {
      break;
    }
  }
  return since;
}

/** Pure computation of the full `HolderOverview` snapshot for `asOf`. */
export function computeHolderOverview(input: {
  holders: readonly HolderRow[];
  allocations: readonly AllocationRow[];
  supplyByProvider: ReadonlyMap<string, ProviderSupply>;
  supplyForDay?: (dayStr: string, dayMs: number) => ReadonlyMap<string, ProviderSupply>;
  asOf: string;
  providersFilter?: readonly string[] | null;
  recentLimit?: number;
  skipOverAllocatedSince?: boolean;
}): HolderOverview {
  const { holders, allocations, supplyByProvider, asOf } = input;
  const filterSet = input.providersFilter ? new Set(input.providersFilter.map((p) => p.toLowerCase())) : null;
  const remainderHolder = holders.find((h) => h.isRemainder) ?? null;

  const explicitAsOf = resolveExplicitAllocationsAsOf(allocations, asOf);

  const providerSet = new Set<string>();
  for (const p of supplyByProvider.keys()) {
    if (!filterSet || filterSet.has(p)) providerSet.add(p);
  }
  for (const a of allocations) {
    if (a.effectiveFrom <= asOf && (!filterSet || filterSet.has(a.provider))) {
      providerSet.add(a.provider);
    }
  }
  const providers = [...providerSet].sort(compareProviders);

  const pools: HolderPoolBalance[] = [];
  const holderProviders = new Map<string, HolderProviderAllocation[]>();
  for (const h of holders) holderProviders.set(h.id, []);

  let totalMonthlyCostUsd = 0;

  for (const provider of providers) {
    const supply = supplyByProvider.get(provider);
    const activeSeats = supply?.activeSeats ?? 0;
    const continuingSeats = supply?.continuingSeats ?? 0;
    const unitMonthlyCostUsd = supply?.unitMonthlyCostUsd ?? defaultUnitMonthlyCost(provider);
    const activeMonthlyCostUsd = supply?.activeMonthlyCostUsd ?? 0;

    let allocatedSeats = 0;
    for (const h of holders) {
      if (h.isRemainder) continue;
      const entry = explicitAsOf.get(`${h.id}\0${provider}`);
      const seats = entry ? round4(entry.seats) : 0;
      if (seats <= EPSILON) continue;
      allocatedSeats += seats;
      holderProviders.get(h.id)!.push({
        provider,
        seats,
        monthlyCostUsd: round2(seats * unitMonthlyCostUsd),
        poolShare: activeSeats > 0 ? round4(seats / activeSeats) : null,
        isRemainder: false,
        effectiveFrom: entry!.effectiveFrom,
      });
    }

    allocatedSeats = round4(allocatedSeats);
    const remainderSeats = round4(Math.max(0, activeSeats - allocatedSeats));
    const overAllocatedSeats = round4(Math.max(0, allocatedSeats - activeSeats));
    const overAllocatedSince =
      overAllocatedSeats > EPSILON && !input.skipOverAllocatedSince
        ? findOverAllocatedSince({
            provider,
            asOf,
            holders,
            allocations,
            supplyByProvider,
            supplyForDay: input.supplyForDay,
          })
        : null;
    const continuingDeficitSeats = round4(Math.max(0, allocatedSeats - continuingSeats));

    if (remainderHolder && remainderSeats > EPSILON) {
      holderProviders.get(remainderHolder.id)!.push({
        provider,
        seats: remainderSeats,
        monthlyCostUsd: round2(remainderSeats * unitMonthlyCostUsd),
        poolShare: activeSeats > 0 ? round4(remainderSeats / activeSeats) : null,
        isRemainder: true,
        effectiveFrom: null,
      });
    }

    if (activeSeats > 0 || allocatedSeats > 0) {
      totalMonthlyCostUsd += activeMonthlyCostUsd;
      pools.push({
        provider,
        activeSeats,
        continuingSeats,
        allocatedSeats,
        remainderSeats,
        overAllocatedSeats,
        overAllocatedSince,
        continuingDeficitSeats,
        unitMonthlyCostUsd,
        activeMonthlyCostUsd,
      });
    }
  }

  let allocatedMonthlyCostUsd = 0;
  const holderSummaries: HolderSummary[] = holders
    .map((h) => {
      const provs = (holderProviders.get(h.id) ?? []).sort((a, b) => compareProviders(a.provider, b.provider));
      const monthlyCostUsd = round2(provs.reduce((s, p) => s + p.monthlyCostUsd, 0));
      const totalSeats = round4(provs.reduce((s, p) => s + p.seats, 0));
      allocatedMonthlyCostUsd += monthlyCostUsd;
      return {
        id: h.id,
        name: h.name,
        isRemainder: h.isRemainder,
        note: h.note,
        monthlyCostUsd,
        totalSeats,
        providers: provs,
      };
    })
    .sort(
      (a, b) =>
        b.monthlyCostUsd - a.monthlyCostUsd ||
        Number(a.isRemainder) - Number(b.isRemainder) ||
        a.name.localeCompare(b.name),
    );

  const recentChanges = buildChangeEvents(holders, allocations, {
    providersFilter: input.providersFilter,
    limit: input.recentLimit ?? 20,
  }).filter((ev) => ev.date <= asOf);

  return {
    asOf,
    remainderHolderName: remainderHolder?.name ?? null,
    totalMonthlyCostUsd: round2(totalMonthlyCostUsd),
    allocatedMonthlyCostUsd: round2(allocatedMonthlyCostUsd),
    pools,
    holders: holderSummaries,
    recentChanges,
  };
}

function monthRange(month: string): {
  year: number;
  monthNum: number;
  days: number;
  monthStart: string;
  monthEnd: string;
} {
  const m = MONTH_RE.exec(month.trim());
  if (!m) throw new UsageError(`month must be YYYY-MM, got "${month}"`);
  const year = Number(m[1]);
  const monthNum = Number(m[2]);
  const days = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    year,
    monthNum,
    days,
    monthStart: `${year}-${pad(monthNum)}-01`,
    monthEnd: `${year}-${pad(monthNum)}-${pad(days)}`,
  };
}

/** Pure day-by-day prorated billing summary with per-provider seat segments for a calendar month ("YYYY-MM"). */
export function computeHolderMonthlyBilling(input: {
  holders: readonly HolderRow[];
  allocations: readonly AllocationRow[];
  recordedAdvances?: readonly HolderAdvance[];
  supplyByProvider?: ReadonlyMap<string, ProviderSupply>;
  supplyForDay?: (dayStr: string, dayMs: number) => ReadonlyMap<string, ProviderSupply>;
  month: string;
  providersFilter?: readonly string[] | null;
}): HolderMonthlyBilling {
  const { year, monthNum, days, monthStart } = monthRange(input.month);
  const pad = (n: number) => String(n).padStart(2, "0");
  const nextInvoiceMs = Date.UTC(year, monthNum, 1);
  const nextInvoiceDate = toIsoDate(new Date(nextInvoiceMs));
  const fallbackSupply = input.supplyByProvider ?? new Map<string, ProviderSupply>();

  const seatSum = new Map<string, number>();
  const costDaySum = new Map<string, number>();
  const startSeatsMap = new Map<string, number>();
  const startCostMap = new Map<string, number>();
  const endSeatsMap = new Map<string, number>();
  const endCostMap = new Map<string, number>();
  const segmentsMap = new Map<string, HolderSeatSegment[]>();
  const providersSeen = new Set<string>();
  const overAllocatedDates: string[] = [];

  const snapshot = (dayStr: string, dayMs: number) =>
    computeHolderOverview({
      holders: input.holders,
      allocations: input.allocations,
      supplyByProvider: input.supplyForDay?.(dayStr, dayMs) ?? fallbackSupply,
      asOf: dayStr,
      providersFilter: input.providersFilter,
      recentLimit: 0,
      skipOverAllocatedSince: true,
    });

  // The advance must match the next month's opening balance. Keep this
  // snapshot out of the current month's seat-days, warnings and end rates.
  const advances = new Map<string, number>();
  for (const h of snapshot(nextInvoiceDate, nextInvoiceMs).holders) {
    for (const p of h.providers) {
      providersSeen.add(p.provider);
      advances.set(`${h.id}\0${p.provider}`, p.monthlyCostUsd);
    }
  }

  for (let d = 1; d <= days; d++) {
    const dayStr = `${year}-${pad(monthNum)}-${pad(d)}`;
    const snap = snapshot(dayStr, Date.UTC(year, monthNum - 1, d));
    if (snap.pools.some((p) => p.overAllocatedSeats > EPSILON)) {
      overAllocatedDates.push(dayStr);
    }
    for (const pool of snap.pools) providersSeen.add(pool.provider);

    for (const h of snap.holders) {
      for (const p of h.providers) {
        if (p.seats <= EPSILON) continue;
        providersSeen.add(p.provider);
        const key = `${h.id}\0${p.provider}`;
        seatSum.set(key, (seatSum.get(key) ?? 0) + p.seats);
        costDaySum.set(key, (costDaySum.get(key) ?? 0) + p.monthlyCostUsd);
        if (d === 1) {
          startSeatsMap.set(key, p.seats);
          startCostMap.set(key, p.monthlyCostUsd);
        }
        if (d === days) {
          endSeatsMap.set(key, p.seats);
          endCostMap.set(key, p.monthlyCostUsd);
        }
        let segs = segmentsMap.get(key);
        if (!segs) segmentsMap.set(key, (segs = []));
        const last = segs[segs.length - 1];
        const prevDayStr = d > 1 ? `${year}-${pad(monthNum)}-${pad(d - 1)}` : "";
        if (last && last.endDate === prevDayStr && Math.abs(last.seats - p.seats) <= EPSILON) {
          last.endDate = dayStr;
          last.days += 1;
        } else {
          segs.push({ startDate: dayStr, endDate: dayStr, days: 1, seats: p.seats });
        }
      }
    }
  }

  // A late first-day correction must settle against what actually went out.
  // Use the same recorded advance on both sides of the month boundary, even for $0.
  const recorded = new Set<string>();
  for (const a of input.recordedAdvances ?? []) {
    if (a.monthStart !== monthStart && a.monthStart !== nextInvoiceDate) continue;
    if (input.providersFilter && !input.providersFilter.some((p) => p.toLowerCase() === a.provider)) continue;
    providersSeen.add(a.provider);
    const key = `${a.holderId}\0${a.provider}`;
    if (a.monthStart === monthStart) {
      startCostMap.set(key, a.amountUsd);
      recorded.add(key);
    } else {
      advances.set(key, a.amountUsd);
    }
  }
  const providers = [...providersSeen].sort(compareProviders);
  let totalProratedCostUsd = 0;
  let totalNextInvoiceUsd = 0;
  const holderEntries: HolderMonthlyBillingEntry[] = [];

  for (const h of input.holders) {
    const providerEntries: HolderProviderBilling[] = [];
    for (const provider of providers) {
      const key = `${h.id}\0${provider}`;
      const startSeats = round4(startSeatsMap.get(key) ?? 0);
      const avgSeats = round4((seatSum.get(key) ?? 0) / days);
      const endSeats = round4(endSeatsMap.get(key) ?? 0);
      const nextAdvanceUsd = advances.get(key) ?? 0;
      if (!seatSum.has(key) && !nextAdvanceUsd && !recorded.has(key)) continue;
      const startCostUsd = round2(startCostMap.get(key) ?? 0);
      const proratedCostUsd = round2((costDaySum.get(key) ?? 0) / days);
      const endCostUsd = round2(endCostMap.get(key) ?? 0);
      const adjustmentUsd = round2(proratedCostUsd - startCostUsd);
      const nextInvoiceUsd = round2(nextAdvanceUsd + adjustmentUsd);
      providerEntries.push({
        provider,
        startSeats,
        advanceRecorded: recorded.has(key),
        avgSeats,
        endSeats,
        startCostUsd,
        proratedCostUsd,
        endCostUsd,
        nextAdvanceUsd,
        adjustmentUsd,
        nextInvoiceUsd,
        segments: segmentsMap.get(key) ?? [],
      });
    }
    const avgTotalSeats = round4(providerEntries.reduce((sum, p) => sum + p.avgSeats, 0));
    const startCostUsd = round2(providerEntries.reduce((sum, p) => sum + p.startCostUsd, 0));
    const proratedCostUsd = round2(providerEntries.reduce((sum, p) => sum + p.proratedCostUsd, 0));
    const endCostUsd = round2(providerEntries.reduce((sum, p) => sum + p.endCostUsd, 0));
    if (providerEntries.length === 0) continue;
    const nextAdvanceUsd = round2(providerEntries.reduce((sum, p) => sum + p.nextAdvanceUsd, 0));
    const adjustmentUsd = round2(proratedCostUsd - startCostUsd);
    const nextInvoiceUsd = round2(nextAdvanceUsd + adjustmentUsd);
    totalProratedCostUsd += proratedCostUsd;
    totalNextInvoiceUsd += nextInvoiceUsd;
    holderEntries.push({
      holderId: h.id,
      holderName: h.name,
      isRemainder: h.isRemainder,
      avgTotalSeats,
      startCostUsd,
      proratedCostUsd,
      endCostUsd,
      nextAdvanceUsd,
      adjustmentUsd,
      nextInvoiceUsd,
      providers: providerEntries,
    });
  }

  holderEntries.sort(
    (a, b) =>
      b.nextInvoiceUsd - a.nextInvoiceUsd ||
      b.proratedCostUsd - a.proratedCostUsd ||
      Number(a.isRemainder) - Number(b.isRemainder) ||
      a.holderName.localeCompare(b.holderName),
  );

  return {
    month: input.month.trim(),
    nextInvoiceDate,
    days,
    overAllocatedDays: overAllocatedDates.length,
    overAllocatedDates,
    totalProratedCostUsd: round2(totalProratedCostUsd),
    totalNextInvoiceUsd: round2(totalNextInvoiceUsd),
    holders: holderEntries,
  };
}

/** Returns recent calendar months (newest first, up to `limit`) starting at `asOf`'s month. */
function recentBillingMonths(asOf: string, effectiveDates: readonly string[], limit = 6): string[] {
  const year = Number(asOf.slice(0, 4));
  const month = Number(asOf.slice(5, 7));
  const earliest = effectiveDates.reduce<string | null>((min, date) => (min === null || date < min ? date : min), null);
  // A holder starting on the first appears on the preceding month's invoice.
  const earliestMonth = earliest
    ? toIsoDate(new Date(Date.parse(earliest) - 86_400_000)).slice(0, 7)
    : asOf.slice(0, 7);
  const out: string[] = [];
  for (let i = 0; i < limit; i++) {
    const dt = new Date(Date.UTC(year, month - 1 - i, 1));
    const ym = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
    if (i > 0 && ym < earliestMonth) break;
    out.push(ym);
  }
  return out;
}

/** Pure day-by-day prorated summary for a calendar month ("YYYY-MM"). */
export function computeHolderMonthSummary(input: {
  holders: readonly HolderRow[];
  allocations: readonly AllocationRow[];
  supplyByProvider: ReadonlyMap<string, ProviderSupply>;
  supplyForDay?: (dayStr: string, dayMs: number) => ReadonlyMap<string, ProviderSupply>;
  month: string;
  providersFilter?: readonly string[] | null;
}): HolderMonthSummary {
  const { year, monthNum, days, monthStart, monthEnd } = monthRange(input.month);
  const endDayMs = Date.UTC(year, monthNum - 1, days, 0, 0, 0);
  const endSupply = input.supplyForDay ? input.supplyForDay(monthEnd, endDayMs) : input.supplyByProvider;

  const endOverview = computeHolderOverview({
    holders: input.holders,
    allocations: input.allocations,
    supplyByProvider: endSupply,
    supplyForDay: input.supplyForDay,
    asOf: monthEnd,
    providersFilter: input.providersFilter,
    recentLimit: 200,
  });

  const billing = computeHolderMonthlyBilling({
    holders: input.holders,
    allocations: input.allocations,
    supplyByProvider: input.supplyByProvider,
    supplyForDay: input.supplyForDay,
    month: input.month,
    providersFilter: input.providersFilter,
  });

  const rows: HolderMonthRow[] = [];
  for (const h of billing.holders) {
    for (const p of h.providers) {
      if (!p.segments.length) continue; // Advance only, no seats in this reporting month.
      rows.push({
        holderId: h.holderId,
        holderName: h.holderName,
        isRemainder: h.isRemainder,
        provider: p.provider,
        avgSeats: p.avgSeats,
        endSeats: p.endSeats,
        proratedMonthlyCostUsd: p.proratedCostUsd,
        endMonthlyCostUsd: p.endCostUsd,
      });
    }
  }
  rows.sort(
    (a, b) =>
      compareProviders(a.provider, b.provider) ||
      b.proratedMonthlyCostUsd - a.proratedMonthlyCostUsd ||
      a.holderName.localeCompare(b.holderName),
  );

  const changes = buildChangeEvents(input.holders, input.allocations, {
    providersFilter: input.providersFilter,
  }).filter((c) => c.date >= monthStart && c.date <= monthEnd);

  return {
    month: input.month.trim(),
    days,
    remainderHolderName: endOverview.remainderHolderName,
    pools: endOverview.pools,
    rows,
    changes,
  };
}

// ------------------------------------------------------------ DB operations

function parseHolderRow(r: Record<string, unknown>): HolderRow {
  return {
    id: String(r.id),
    name: String(r.name),
    isRemainder: Boolean(r.is_remainder),
    note: r.note !== null && r.note !== undefined ? String(r.note) : null,
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
  };
}

function parseAllocationRow(r: Record<string, unknown>): AllocationRow {
  return {
    holderId: String(r.holder_id),
    provider: String(r.provider).toLowerCase(),
    effectiveFrom: toIsoDate(r.effective_from),
    seats: num(r.seats),
    note: r.note !== null && r.note !== undefined ? String(r.note) : null,
  };
}

export async function findHolder(sql: Db, nameOrId: string): Promise<HolderRow | null> {
  const wanted = nameOrId.trim();
  const slug = slugify(wanted);
  const rows = await sql<Record<string, unknown>[]>`
    select id, name, is_remainder, note, created_at
    from holders
    where id = ${slug} or lower(name) = lower(${wanted})
    order by (id = ${slug}) desc
    limit 1`;
  return rows[0] ? parseHolderRow(rows[0]) : null;
}

async function requireHolder(sql: Db, nameOrId: string): Promise<HolderRow> {
  const holder = await findHolder(sql, nameOrId);
  if (!holder) throw new UsageError(`no such holder: "${nameOrId}" (create it first with: holders add "${nameOrId}")`);
  return holder;
}

/** Set an actual advance for a single line, or restore the first-day estimate. */
export async function setHolderAdvance(
  sql: Db,
  holderName: string,
  providerName: string,
  month: string,
  amount: string,
): Promise<void> {
  const { id } = await requireHolder(sql, holderName);
  const provider = normalizeProvider(providerName);
  const { monthStart } = monthRange(month);
  if (amount === "auto") {
    await sql`delete from holder_advances where holder_id = ${id} and provider = ${provider} and month_start = ${monthStart}::date`;
    return;
  }
  if (!/^\d{1,12}(?:\.\d{1,2})?$/.test(amount))
    throw new UsageError("advance must be a non-negative USD amount or auto");
  await sql`
    insert into holder_advances (holder_id, provider, month_start, amount_usd)
    values (${id}, ${provider}, ${monthStart}::date, ${amount}::numeric)
    on conflict (month_start, holder_id, provider) do update set amount_usd = excluded.amount_usd`;
}

export async function listHoldersRaw(sql: Db): Promise<HolderRow[]> {
  const rows = await sql<Record<string, unknown>[]>`
    select id, name, is_remainder, note, created_at
    from holders
    order by is_remainder asc, name asc`;
  return rows.map(parseHolderRow);
}

export async function listAllocationsRaw(sql: Db): Promise<AllocationRow[]> {
  const rows = await sql<Record<string, unknown>[]>`
    select holder_id, provider, effective_from, seats::float8 as seats, note
    from holder_allocations
    order by effective_from asc, provider asc, holder_id asc`;
  return rows.map(parseAllocationRow);
}

export async function addHolder(
  sql: Db,
  opts: { name: string; isRemainder?: boolean; note?: string | null },
): Promise<HolderRow> {
  const display = opts.name.trim();
  const id = slugify(display);
  if (!id) throw new UsageError(`"${opts.name}" has no letters or digits to build an id from`);
  const existing = await findHolder(sql, display);
  if (existing) throw new UsageError(`holder "${existing.name}" (${existing.id}) already exists`);

  return await sql.begin(async (tx) => {
    if (opts.isRemainder) {
      await tx`update holders set is_remainder = false where is_remainder = true`;
    }
    const [row] = await tx<Record<string, unknown>[]>`
      insert into holders (id, name, is_remainder, note)
      values (${id}, ${display}, ${Boolean(opts.isRemainder)}, ${opts.note ?? null})
      returning id, name, is_remainder, note, created_at`;
    return parseHolderRow(row!);
  });
}

export async function renameHolder(sql: Db, nameOrId: string, newName: string): Promise<HolderRow> {
  const holder = await requireHolder(sql, nameOrId);
  const display = newName.trim();
  if (!display) throw new UsageError("new name must not be empty");
  const conflict = await sql<Record<string, unknown>[]>`
    select id, name from holders where lower(name) = lower(${display}) and id <> ${holder.id} limit 1`;
  if (conflict.length > 0) throw new UsageError(`holder "${conflict[0]!.name}" already exists`);
  const [row] = await sql<Record<string, unknown>[]>`
    update holders set name = ${display} where id = ${holder.id}
    returning id, name, is_remainder, note, created_at`;
  return parseHolderRow(row!);
}

export async function setRemainderHolder(sql: Db, nameOrId: string | null): Promise<HolderRow | null> {
  return await sql.begin(async (tx) => {
    if (nameOrId === null) {
      await tx`update holders set is_remainder = false where is_remainder = true`;
      return null;
    }
    const wanted = nameOrId.trim();
    const slug = slugify(wanted);
    const found = await tx<Record<string, unknown>[]>`
      select id, name, is_remainder, note, created_at
      from holders
      where id = ${slug} or lower(name) = lower(${wanted})
      order by (id = ${slug}) desc
      limit 1`;
    if (!found[0]) throw new UsageError(`no such holder: "${nameOrId}"`);
    const targetId = String(found[0].id);
    await tx`update holders set is_remainder = false where is_remainder = true and id <> ${targetId}`;
    const [row] = await tx<Record<string, unknown>[]>`
      update holders set is_remainder = true where id = ${targetId}
      returning id, name, is_remainder, note, created_at`;
    return parseHolderRow(row!);
  });
}

export async function deleteHolder(sql: Db, nameOrId: string): Promise<HolderRow> {
  const holder = await requireHolder(sql, nameOrId);
  await sql`delete from holders where id = ${holder.id}`;
  return holder;
}

export async function setHolderAllocation(
  sql: Db,
  opts: {
    holder: string;
    provider: string;
    seats: number;
    effectiveFrom: string;
    note?: string | null;
  },
): Promise<{ holder: HolderRow; provider: string; effectiveFrom: string; previousSeats: number; seats: number }> {
  const holder = await requireHolder(sql, opts.holder);
  if (holder.isRemainder) {
    throw new UsageError(
      `"${holder.name}" is the remainder holder and automatically absorbs unallocated pool seats. Adjust the other holders or transfer seats to/from "${holder.name}" instead.`,
    );
  }
  const provider = normalizeProvider(opts.provider);
  const effectiveFrom = parseIsoDate(opts.effectiveFrom);
  if (!Number.isFinite(opts.seats) || opts.seats < 0) {
    throw new UsageError(`seats must be a non-negative number, got "${opts.seats}"`);
  }
  const seats = round4(opts.seats);

  return await sql.begin(async (tx) => {
    const prevRows = await tx<Record<string, unknown>[]>`
      select seats::float8 as seats
      from holder_allocations
      where holder_id = ${holder.id} and provider = ${provider} and effective_from <= ${effectiveFrom}::date
      order by effective_from desc
      limit 1`;
    const previousSeats = prevRows[0] ? round4(num(prevRows[0].seats)) : 0;

    await tx`
      insert into holder_allocations (holder_id, provider, effective_from, seats, note, updated_at)
      values (${holder.id}, ${provider}, ${effectiveFrom}::date, ${seats}, ${opts.note ?? null}, now())
      on conflict (holder_id, provider, effective_from) do update set
        seats = excluded.seats,
        note = coalesce(excluded.note, holder_allocations.note),
        updated_at = now()`;

    return { holder, provider, effectiveFrom, previousSeats, seats };
  });
}

export async function transferHolderAllocation(
  sql: Db,
  opts: {
    from: string;
    to: string;
    provider: string;
    seats: number;
    effectiveFrom: string;
    note?: string | null;
  },
): Promise<{
  from: HolderRow;
  to: HolderRow;
  provider: string;
  effectiveFrom: string;
  seats: number;
  fromAfter: number | null;
  toAfter: number | null;
}> {
  const from = await requireHolder(sql, opts.from);
  const to = await requireHolder(sql, opts.to);
  if (from.id === to.id) throw new UsageError("source and destination holders must be different");
  const provider = normalizeProvider(opts.provider);
  const effectiveFrom = parseIsoDate(opts.effectiveFrom);
  if (!Number.isFinite(opts.seats) || opts.seats <= 0) {
    throw new UsageError(`transfer seats must be a positive number, got "${opts.seats}"`);
  }
  const delta = round4(opts.seats);
  const defaultNote = opts.note ?? `Transferred ${delta} seat(s): ${from.name} -> ${to.name}`;

  return await sql.begin(async (tx) => {
    const seatsAt = async (holderId: string): Promise<number> => {
      const rows = await tx<Record<string, unknown>[]>`
        select seats::float8 as seats
        from holder_allocations
        where holder_id = ${holderId} and provider = ${provider} and effective_from <= ${effectiveFrom}::date
        order by effective_from desc
        limit 1`;
      return rows[0] ? round4(num(rows[0].seats)) : 0;
    };

    const upsert = async (holderId: string, nextSeats: number): Promise<void> => {
      await tx`
        insert into holder_allocations (holder_id, provider, effective_from, seats, note, updated_at)
        values (${holderId}, ${provider}, ${effectiveFrom}::date, ${nextSeats}, ${defaultNote}, now())
        on conflict (holder_id, provider, effective_from) do update set
          seats = excluded.seats,
          note = excluded.note,
          updated_at = now()`;
    };

    let fromAfter: number | null = null;
    let toAfter: number | null = null;

    if (!from.isRemainder) {
      const curFrom = await seatsAt(from.id);
      if (curFrom + EPSILON < delta) {
        throw new UsageError(
          `${from.name} only holds ${curFrom} ${provider} seat(s) on ${effectiveFrom}; cannot transfer ${delta}`,
        );
      }
      fromAfter = round4(Math.max(0, curFrom - delta));
      await upsert(from.id, fromAfter);
    }

    if (!to.isRemainder) {
      const curTo = await seatsAt(to.id);
      toAfter = round4(curTo + delta);
      await upsert(to.id, toAfter);
    }

    return { from, to, provider, effectiveFrom, seats: delta, fromAfter, toAfter };
  });
}

export async function listHolderHistory(
  sql: Db,
  opts: {
    provider?: string | null;
    holder?: string | null;
    limit?: number;
    holders?: readonly HolderRow[];
    allocations?: readonly AllocationRow[];
  } = {},
): Promise<HolderChangeEvent[]> {
  const [holders, allocations] = await Promise.all([
    opts.holders ? Promise.resolve(opts.holders) : listHoldersRaw(sql),
    opts.allocations ? Promise.resolve(opts.allocations) : listAllocationsRaw(sql),
  ]);
  let holderId: string | null = null;
  if (opts.holder) {
    const h = await findHolder(sql, opts.holder);
    if (!h) throw new UsageError(`no such holder: "${opts.holder}"`);
    holderId = h.id;
  }
  const providersFilter = opts.provider ? [normalizeProvider(opts.provider)] : null;
  return buildChangeEvents(holders, allocations, {
    providersFilter,
    holderId,
    limit: opts.limit,
  });
}

export async function buildHolderOverview(
  sql: Db,
  opts: {
    nowMs?: number;
    tz?: string;
    asOf?: string | null;
    providers?: readonly string[] | null;
    holders?: readonly HolderRow[];
    allocations?: readonly AllocationRow[];
    subscriptions?: readonly AccountSummary[];
  } = {},
): Promise<HolderOverview | null> {
  const holders = opts.holders ?? (await listHoldersRaw(sql));
  if (holders.length === 0) return null;
  const nowMs = opts.nowMs ?? Date.now();
  const asOf = opts.asOf ? parseIsoDate(opts.asOf) : todayInTz(nowMs, opts.tz ?? "UTC");
  const [allocations, subs] = await Promise.all([
    opts.allocations ? Promise.resolve(opts.allocations) : listAllocationsRaw(sql),
    opts.subscriptions
      ? Promise.resolve(opts.subscriptions)
      : listSubscriptions(sql, nowMs, { includeEventStats: false, includeHistoryOnly: true }),
  ]);
  const supplyForDay = (_dayStr: string, dayMs: number) =>
    summarizePoolSupply(subs, dayMs, { tierAtMs: dayMs + 86_400_000 - 1 });
  const supplyByProvider =
    asOf === todayInTz(nowMs, opts.tz ?? "UTC")
      ? summarizePoolSupply(subs, nowMs)
      : supplyForDay(asOf, Date.parse(asOf));
  return computeHolderOverview({
    holders,
    allocations,
    supplyByProvider,
    supplyForDay,
    asOf,
    providersFilter: opts.providers ?? null,
  });
}

export async function buildHolderMonthlyBilling(
  sql: Db,
  opts: {
    nowMs?: number;
    tz?: string;
    asOf?: string | null;
    providers?: readonly string[] | null;
    holders?: readonly HolderRow[];
    allocations?: readonly AllocationRow[];
    subscriptions?: readonly AccountSummary[];
  } = {},
): Promise<HolderMonthlyBilling[]> {
  const holders = opts.holders ?? (await listHoldersRaw(sql));
  if (holders.length === 0) return [];
  const nowMs = opts.nowMs ?? Date.now();
  const asOf = opts.asOf ? parseIsoDate(opts.asOf) : todayInTz(nowMs, opts.tz ?? "UTC");
  const [allocations, subs, recordedAdvances] = await Promise.all([
    opts.allocations ? Promise.resolve(opts.allocations) : listAllocationsRaw(sql),
    opts.subscriptions
      ? Promise.resolve(opts.subscriptions)
      : listSubscriptions(sql, nowMs, { includeEventStats: false, includeHistoryOnly: true }),
    sql<HolderAdvance[]>`
      select holder_id as "holderId", provider, month_start::text as "monthStart", amount_usd::float8 as "amountUsd"
      from holder_advances`,
  ]);
  const supplyByProvider = summarizePoolSupply(subs, nowMs);
  const supplyForDay = (_dayStr: string, dayMs: number) =>
    summarizePoolSupply(subs, dayMs, { tierAtMs: dayMs + 86_400_000 - 1 });
  const effectiveDates = [...allocations.map((a) => a.effectiveFrom), ...recordedAdvances.map((a) => a.monthStart)];
  if (holders.some((h) => h.isRemainder)) {
    for (const sub of subs) {
      const firstPeriod = sub.periods?.[0];
      if (firstPeriod) effectiveDates.push(toIsoDate(new Date(firstPeriod.startMs)));
      else if (sub.startsOn && sub.monthlyCostUsd) effectiveDates.push(sub.startsOn);
    }
  }
  return recentBillingMonths(asOf, effectiveDates).map((month) =>
    computeHolderMonthlyBilling({
      holders,
      allocations,
      recordedAdvances,
      supplyByProvider,
      supplyForDay,
      month,
      providersFilter: opts.providers ?? null,
    }),
  );
}

export async function buildHolderMonthReport(
  sql: Db,
  opts: { month: string; nowMs?: number; providers?: readonly string[] | null },
): Promise<HolderMonthSummary | null> {
  const holders = await listHoldersRaw(sql);
  if (holders.length === 0) return null;
  const nowMs = opts.nowMs ?? Date.now();
  const [allocations, subs] = await Promise.all([
    listAllocationsRaw(sql),
    listSubscriptions(sql, nowMs, { includeEventStats: false, includeHistoryOnly: true }),
  ]);
  const supplyByProvider = summarizePoolSupply(subs, nowMs);
  const supplyForDay = (_dayStr: string, dayMs: number) =>
    summarizePoolSupply(subs, dayMs, { tierAtMs: dayMs + 86_400_000 - 1 });
  return computeHolderMonthSummary({
    holders,
    allocations,
    supplyByProvider,
    supplyForDay,
    month: opts.month,
    providersFilter: opts.providers ?? null,
  });
}
