// The Codex meter includes clients the proxy never sees. Learn the cost of a
// quota point from prior turns on this account and plan. Keep estimates apart
// from list pricing, the account meter and the existing fallback allocator.
import type { AttrEvent, AttrResult, TierSegment } from "./subscriptions.ts";

const LOOKBACK_MS = 14 * 86_400_000;
const MAX_SAMPLES = 100;
const MIN_SAMPLES = 12;
const BLOCK_POINTS = 5;
// Integer headers can move just before or just after a busy turn. Require
// a material shortfall even after netting at least five adjacent points.
const MIN_GAP_SHARE = 0.06;

interface Sample {
  at: number;
  model: string;
  base: number;
  fast: number;
}

export interface CodexHistory {
  plan: string;
  samples: Sample[];
}

export interface CodexPeriod {
  startMs: number;
  endMs: number;
  status: "modeled" | "idle" | "fallback" | "pending";
  points: number;
  gap: number;
  costUsd: number;
  apiUsd: number;
  applied: boolean;
}

export interface CodexAccount {
  plan: string;
  segments: readonly TierSegment[];
  applyFromMs: number | null;
  periods: CodexPeriod[];
}

function median(values: number[]): number {
  values.sort((a, b) => a - b);
  return (values[Math.floor((values.length - 1) / 2)]! + values[Math.floor(values.length / 2)]!) / 2;
}

interface Rates {
  base?: number;
  fast?: number;
}

// For a one-point interval, base USD + premium * Fast USD = USD per
// point. Theil–Sen uses the median pairwise slope so a few intervals with
// outside traffic cannot pull the rate up like a ratio of totals would.
function fit(samples: Sample[]): Rates {
  if (samples.length < MIN_SAMPLES) return {};
  const slopes: number[] = [];
  for (let i = 0; i < samples.length; i++) {
    const a = samples[i]!;
    for (let j = 0; j < i; j++) {
      const b = samples[j]!;
      // Nearly identical speed mixes cannot identify a Fast premium.
      if (Math.abs(a.fast / (a.base + a.fast) - b.fast / (b.base + b.fast)) < 0.15) continue;
      if (a.fast !== b.fast) slopes.push((b.base - a.base) / (a.fast - b.fast));
    }
  }
  if (slopes.length >= samples.length * 2) {
    const premium = median(slopes);
    const values = samples.map((s) => s.base + premium * s.fast);
    const price = median(values);
    if (premium >= 1 && premium <= 6 && stable(values, price)) {
      return { base: 1 / price, fast: premium / price };
    }
  }
  // One speed alone can calibrate itself, never the other speed.
  const rates: Rates = {};
  for (const key of ["base", "fast"] as const) {
    const values = samples.filter((s) => s[key] > 0 && s.base * s.fast === 0).map((s) => s[key]);
    if (values.length < MIN_SAMPLES) continue;
    const price = median(values);
    if (stable(values, price)) rates[key] = 1 / price;
  }
  return rates;
}

function stable(values: number[], price: number): boolean {
  return price > 0 && Number.isFinite(price) && median(values.map((v) => Math.abs(v / price - 1))) <= 0.08;
}

interface Tick {
  period: CodexPeriod;
  events: readonly AttrEvent[];
  weights: number[];
  pricePerWeek: number;
  predicted: number;
  sample: Sample | null;
}

function shortfall({ period, predicted }: Tick) {
  return predicted < period.points * (1 - MIN_GAP_SHARE) ? period.points - predicted : 0;
}

/** One instance per account pass. Only completed blocks can enter a checkpoint. */
export class CodexAttribution {
  private samples: Sample[];
  private plan: string;
  private start: number | null;
  private block: Tick[] = [];
  private rates = new Map<string, Rates>();

  constructor(
    private readonly account: CodexAccount,
    private readonly results: Map<string, AttrResult>,
    private readonly price: (tsMs: number) => number | null,
    start: number | null,
    history?: CodexHistory,
  ) {
    this.start = start;
    this.plan = history?.plan ?? "";
    this.samples = history?.samples.slice() ?? [];
  }

  checkpoint(): CodexHistory | null {
    return this.block.length ? null : { plan: this.plan, samples: this.samples.slice() };
  }

  reset(at: number) {
    this.closeBlock();
    this.start = at;
  }

  private planAt(at: number): string {
    const { segments, plan } = this.account;
    const index = segments.findIndex((s) => s.endMs !== null && at < s.endMs);
    return index < 0 ? plan : segments[index]!.plan;
  }

  observe(at: number, points: number, events: readonly AttrEvent[], first: boolean) {
    const start = this.start ?? at;
    this.start = at;
    const plan = this.planAt(at);
    if (this.plan !== plan) {
      this.closeBlock();
      this.samples = [];
      this.rates.clear();
      this.plan = plan;
    }
    const price = this.price(at);
    if (price === null || price <= 0) {
      this.closeBlock();
      return;
    }
    const period: CodexPeriod = {
      startMs: start,
      endMs: at,
      status: "fallback",
      points,
      gap: 0,
      costUsd: (points * price) / 100,
      apiUsd: 0,
      applied: false,
    };
    this.account.periods.push(period);
    if (events.length === 0) {
      this.closeBlock();
      period.status = "idle";
      period.gap = points;
      return;
    }
    const previous = this.block.at(-1);
    if (previous && previous.pricePerWeek !== price) this.closeBlock();
    // Initial readings may represent partial points. Do not calibrate from
    // them, changes of tier or a batch spanning two billing rates.
    if (first || !plan || this.planAt(start) !== plan || this.price(events[0]!.tsMs) !== price || start >= at) {
      this.closeBlock();
      return;
    }

    if (this.samples[0] && this.samples[0].at < at - LOOKBACK_MS) {
      this.samples = this.samples.filter((s) => s.at >= at - LOOKBACK_MS);
      this.rates.clear();
    }
    let sample: Sample | null = null;
    let mixed = false;
    let predicted = 0;
    let apiUsd = 0;
    const weights: number[] = [];
    for (const ev of events) {
      if (ev.failed && ev.totalTokens === 0) {
        weights.push(0);
        continue;
      }
      const usd = ev.baseApiUsd;
      const speed = ev.forwardedSpeed;
      if (
        ev.failed ||
        !usd ||
        usd <= 0 ||
        !ev.apiCostUsd ||
        (speed !== "fast" && speed !== "standard" && speed !== "auto")
      ) {
        this.closeBlock();
        return;
      }
      apiUsd += ev.apiCostUsd;
      const key = speed === "fast" ? "fast" : "base";
      sample ??= { at, model: ev.model, base: 0, fast: 0 };
      if (sample.model !== ev.model) mixed = true;
      sample[key] += usd;
      let rates = this.rates.get(ev.model);
      if (!rates) {
        rates = fit(this.samples.filter((s) => s.model === ev.model));
        this.rates.set(ev.model, rates);
      }
      const rate = rates[key];
      const weight = rate === undefined ? Number.NaN : rate * usd;
      weights.push(weight);
      predicted += weight;
    }

    if (mixed || points !== 1) sample = null;
    if (!(predicted > 0) || !Number.isFinite(predicted)) {
      this.closeBlock();
      if (sample) this.learn(sample);
      return;
    }

    period.status = "pending";
    period.apiUsd = apiUsd;
    this.block.push({ period, events, weights, pricePerWeek: price, predicted, sample });
    const observed = this.block.reduce((n, t) => n + t.period.points, 0);
    if (observed < BLOCK_POINTS) return;
    // Don't split a run of shortfalls just because it started near the end
    // of the block. Give it up to five points, or stop when it recovers.
    let trailing = 0;
    for (let i = this.block.length - 1; i >= 0 && shortfall(this.block[i]!); i--) {
      trailing += this.block[i]!.period.points;
    }
    if (!trailing || trailing >= BLOCK_POINTS) this.closeBlock();
  }

  private learn(sample: Sample) {
    this.samples.push(sample);
    if (this.samples.length > MAX_SAMPLES) this.samples.shift();
    this.rates.clear();
  }

  // Net positive and negative errors across the block before reserving any
  // quota. Spread a confirmed gap only over ticks that actually fell short.
  private closeBlock() {
    if (!this.block.length) return;
    const observed = this.block.reduce((sum, t) => sum + t.period.points, 0);
    // A reset, price change or unsupported tick can cut the block short.
    // A single rounding error in that tail isn't enough to change spend.
    if (observed < BLOCK_POINTS) {
      for (const { period } of this.block) period.status = "fallback";
      this.block = [];
      return;
    }
    const predicted = this.block.reduce((sum, t) => sum + t.predicted, 0);
    // Small positive residuals shouldn't extend an incident to neighboring
    // healthy intervals. Keep only material shortfalls as possible sources.
    const shortfalls = this.block.map(shortfall);
    const possible = shortfalls.reduce((sum, n) => sum + n, 0);
    const delta = observed - predicted;
    const gap = delta > observed * MIN_GAP_SHARE ? Math.min(delta, possible) : 0;
    for (const [
      index,
      { period, pricePerWeek, predicted: estimate, events, weights, sample },
    ] of this.block.entries()) {
      period.status = "modeled";
      if (gap > 0) period.gap = shortfalls[index]! * (gap / possible);
      if (sample && period.gap === 0) this.learn(sample);
      // Apply only after estimating the entire block. A dated cutover
      // changes which events are charged, never the comparison itself.
      const from = this.account.applyFromMs;
      if (from === null || period.startMs < from || events[0]!.tsMs < from) continue;
      period.applied = true;
      const proxy = (period.points - period.gap) / 100;
      for (let i = 0; i < events.length; i++) {
        const ev = events[i]!;
        const quotaWeeks = proxy * (weights[i]! / estimate);
        this.results.set(ev.eventId, { quotaWeeks, subCostUsd: quotaWeeks * pricePerWeek });
      }
    }
    this.block = [];
  }
}
