// Demo data. Used by the page when opened with ?mock=1 and by src/web/dev-server.ts.
//
// Rather than inventing totals, this simulates the request log the real server stores (people
// opening threads, threads spawning subagents, context growing and hitting the prompt cache) and
// then aggregates it the way the contract in src/shared/api.ts describes. Every number on the
// page therefore agrees with every other number, and the log is deterministic: the same moment
// in time always produces the same board, and as the clock moves new requests "arrive".

import type {
  Award,
  Board,
  HeatCell,
  LiveEvent,
  ModelRow,
  MonthlyPersonSpend,
  MonthlySpendMonth,
  PersonDayPoint,
  PersonDetail,
  PersonModelRow,
  PersonMonthSummary,
  PersonProviderRow,
  PersonRef,
  PersonRow,
  PoolPoint,
  PoolStatus,
  ProviderEconomics,
  RangeKey,
  RecordCard,
  SpeedUsage,
  TokenCounts,
} from "../shared/api.ts";
import { codexSpeed } from "../shared/codex.ts";
import { clockFor, compact, duration, full, pct, usd } from "./format.ts";

export type Scenario = "normal" | "quiet" | "empty" | "never" | "sharedonly" | "lagging" | "stale" | "error" | "flaky";

export const SCENARIOS: readonly { key: Scenario; label: string; hint: string }[] = [
  { key: "normal", label: "Busy week", hint: "Normal chaos, plus one holdout who never touched their key" },
  { key: "quiet", label: "Quiet today", hint: "History on file, zero activity today (open the Today range)" },
  { key: "empty", label: "Day one", hint: "Keys handed out, nobody has blinked yet" },
  { key: "never", label: "No sync", hint: "Empty store and a collector that has never phoned home" },
  { key: "sharedonly", label: "Shared key only", hint: "Traffic exists, all on the mystery shared key" },
  { key: "lagging", label: "Lagging", hint: "Collector running two minutes behind" },
  { key: "stale", label: "Stale", hint: "Collector 47 minutes behind" },
  { key: "flaky", label: "Flaky server", hint: "Loads once, then drops every refresh" },
  { key: "error", label: "Server down", hint: "Dead on arrival" },
];

export function parseScenario(value: string | null | undefined): Scenario {
  return SCENARIOS.find((s) => s.key === value)?.key ?? "normal";
}

const TZ = "Europe/Paris";
const HOUR = 3_600_000;
const DAY = 86_400_000;
const HISTORY_DAYS = 64;
const STALE_LAG_SECONDS = 47 * 60 + 12;
const LAGGING_SECONDS = 2 * 60 + 20;

// ---------------------------------------------------------------------------------------------
// Models. Prices are USD per million tokens: [input, cache read, cache write, output].
// The Claude rows follow the public price list (cache write taken as 1.25x input); the Codex row
// is a placeholder and Sol is deliberately unpriced.

interface ModelDef {
  id: string;
  name: string;
  provider: string;
  price: readonly [number, number, number, number] | null;
  /** Providers without explicit cache writes report uncached input instead. */
  writesCache: boolean;
  reasoning: number;
}

const MODELS: readonly ModelDef[] = [
  {
    id: "claude-fable-5-2",
    name: "Claude Fable 5.2",
    provider: "anthropic",
    price: [8, 0.2, 10, 40],
    writesCache: true,
    reasoning: 0.45,
  },
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    provider: "anthropic",
    price: [4, 0.2, 5, 20],
    writesCache: true,
    reasoning: 0.35,
  },
  {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    provider: "anthropic",
    price: [2, 0.1, 2.5, 10],
    writesCache: true,
    reasoning: 0.25,
  },
  {
    id: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    provider: "anthropic",
    price: [0.1, 0.01, 0.125, 0.5],
    writesCache: true,
    reasoning: 0.1,
  },
  {
    id: "gpt-6.2-astra",
    name: "GPT-6.2 Astra",
    provider: "codex",
    price: [1.5, 0.15, 0, 12],
    writesCache: false,
    reasoning: 0.6,
  },
  {
    id: "gpt-6.2-sol",
    name: "GPT-6.2 Sol",
    provider: "codex",
    price: null,
    writesCache: false,
    reasoning: 0.5,
  },
];
const M = { fable: 0, opus: 1, sonnet: 2, haiku: 3, codex: 4, preview: 5 } as const;

// ---------------------------------------------------------------------------------------------
// People.

interface Profile {
  id: string;
  name: string;
  unassigned: boolean;
  /** Mean threads on a normal working day. */
  threads: number;
  /** Relative chance of starting a thread in each hour of the day. */
  hours: readonly number[];
  weekend: number;
  /** [model index, weight] */
  models: readonly (readonly [number, number])[];
  subModels: readonly (readonly [number, number])[];
  /** Chance that any one request spawns a subagent. */
  subRate: number;
  /** Median requests per thread. */
  length: number;
  failRate: number;
  cacheSkill: number;
  /** First day with traffic, in days before today. */
  joined: number;
  /** Forced active for this many days up to today and off for the two days before. -1: leave it to chance. */
  streak: number;
  /** Multiplier on thread count by days-ago, for rank changes between windows. */
  trend: (daysAgo: number) => number;
}

function hours(spec: Record<string, number>, base = 0): number[] {
  const out = new Array<number>(24).fill(base);
  for (const [span, weight] of Object.entries(spec)) {
    const [a, b] = span.split("-").map(Number);
    const from = a ?? 0;
    const to = b ?? from;
    for (let h = from; h <= to; h++) out[h] = weight;
  }
  return out;
}

const PEOPLE: readonly Profile[] = [
  {
    id: "mira",
    name: "Mira",
    unassigned: false,
    threads: 5.2,
    hours: hours({ "0-2": 7, "3-3": 3, "10-12": 1, "13-18": 2, "19-20": 4, "21-23": 9 }, 0.05),
    weekend: 0.45,
    models: [
      [M.fable, 8],
      [M.opus, 2],
      [M.codex, 3],
    ],
    subModels: [
      [M.haiku, 5],
      [M.sonnet, 4],
      [M.fable, 1],
    ],
    subRate: 0.034,
    length: 46,
    failRate: 0.012,
    cacheSkill: 0.985,
    joined: HISTORY_DAYS,
    streak: 23,
    trend: () => 1,
  },
  {
    id: "tobias",
    name: "Tobias",
    unassigned: false,
    threads: 5.6,
    hours: hours({ "8-8": 3, "9-12": 9, "13-13": 3, "14-17": 8, "18-18": 2 }, 0.02),
    weekend: 0.3,
    models: [
      [M.opus, 6],
      [M.sonnet, 3],
      [M.fable, 1],
    ],
    subModels: [
      [M.haiku, 7],
      [M.sonnet, 3],
    ],
    subRate: 0.02,
    length: 40,
    failRate: 0.006,
    cacheSkill: 0.997,
    joined: HISTORY_DAYS,
    streak: 31,
    trend: () => 1,
  },
  {
    id: "yuki",
    name: "Yuki",
    unassigned: false,
    threads: 4.6,
    hours: hours({ "6-6": 4, "7-11": 9, "12-14": 4, "15-16": 1 }, 0.03),
    weekend: 1.5,
    models: [
      [M.codex, 7],
      [M.preview, 2],
      [M.sonnet, 1],
    ],
    subModels: [[M.codex, 1]],
    subRate: 0.008,
    length: 36,
    failRate: 0.018,
    cacheSkill: 0.8,
    joined: HISTORY_DAYS,
    streak: 9,
    trend: () => 1,
  },
  {
    id: "rafa",
    name: "Rafa",
    unassigned: false,
    threads: 2.6,
    hours: hours({ "11-13": 3, "14-19": 8, "20-22": 5 }, 0.05),
    weekend: 0.6,
    models: [
      [M.sonnet, 5],
      [M.fable, 3],
      [M.haiku, 2],
      [M.codex, 3],
    ],
    subModels: [
      [M.haiku, 8],
      [M.sonnet, 2],
    ],
    subRate: 0.075,
    length: 30,
    failRate: 0.04,
    cacheSkill: 0.95,
    joined: 51,
    streak: 12,
    // Discovered subagents last week and has not been the same since.
    trend: (d) => (d < 7 ? 2.4 : 1),
  },
  {
    id: "nadia",
    name: "Nadia",
    unassigned: false,
    threads: 4.2,
    hours: hours({ "9-11": 6, "12-13": 2, "14-18": 7, "19-21": 2 }, 0.04),
    weekend: 0.25,
    models: [
      [M.fable, 5],
      [M.opus, 4],
      [M.sonnet, 1],
    ],
    subModels: [
      [M.sonnet, 6],
      [M.haiku, 4],
    ],
    subRate: 0.04,
    length: 52,
    failRate: 0.01,
    cacheSkill: 0.975,
    joined: 19,
    streak: 2,
    // A monster week right after joining, then a holiday.
    trend: (d) => (d < 7 ? 0.42 : d < 14 ? 2.1 : 1),
  },
  {
    // Was given a key on day one and has not sent a single request with it.
    id: "bram",
    name: "Bram",
    unassigned: false,
    threads: 0,
    hours: hours({}, 1),
    weekend: 0,
    models: [[M.sonnet, 1]],
    subModels: [[M.haiku, 1]],
    subRate: 0,
    length: 1,
    failRate: 0,
    cacheSkill: 0.9,
    joined: 0,
    streak: -1,
    trend: () => 1,
  },
  {
    id: "shared",
    name: "Shared key",
    unassigned: true,
    threads: 1.3,
    // A forgotten cron job in the small hours, plus the odd lunchtime mystery.
    hours: hours({ "3-3": 8, "12-12": 2 }, 0.1),
    weekend: 1,
    // Whatever the CI job was pointed at last. Nobody has priced it.
    models: [[M.preview, 1]],
    subModels: [[M.preview, 1]],
    subRate: 0.01,
    length: 12,
    failRate: 0.03,
    cacheSkill: 0.7,
    joined: HISTORY_DAYS,
    streak: -1,
    trend: () => 1,
  },
];

// ---------------------------------------------------------------------------------------------
// Timezone arithmetic for the mock's board timezone.

const partsFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  hourCycle: "h23",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
});
const offsetCache = new Map<number, number>();

/** Milliseconds to add to a UTC instant to get board wall-clock time. */
function offsetAt(ms: number): number {
  const slot = Math.floor(ms / HOUR);
  const hit = offsetCache.get(slot);
  if (hit !== undefined) return hit;
  const at = slot * HOUR;
  const p: Record<string, number> = {};
  for (const part of partsFmt.formatToParts(new Date(at))) p[part.type] = Number(part.value);
  const wall = Date.UTC(p.year ?? 1970, (p.month ?? 1) - 1, p.day ?? 1, p.hour ?? 0, p.minute ?? 0, p.second ?? 0);
  const off = wall - at;
  offsetCache.set(slot, off);
  return off;
}
const localDay = (ms: number) => Math.floor((ms + offsetAt(ms)) / DAY);
const localHour = (ms: number) => Math.floor((ms + offsetAt(ms)) / HOUR) % 24;
/** 0 = Monday. The epoch began on a Thursday. */
const weekdayOf = (day: number) => (((day + 3) % 7) + 7) % 7;
function dayStart(day: number): number {
  const guess = day * DAY - offsetAt(day * DAY);
  return day * DAY - offsetAt(guess);
}
function localDateString(day: number): string {
  return new Date(day * DAY).toISOString().slice(0, 10);
}
function localMonthString(day: number): string {
  return localDateString(day).slice(0, 7);
}
function daysInCalendarMonth(ym: string): number {
  const [yStr, mStr] = ym.split("-");
  return new Date(Date.UTC(Number(yStr), Number(mStr), 0)).getUTCDate();
}

// ---------------------------------------------------------------------------------------------
// Deterministic randomness.

function hashSeed(...parts: (string | number)[]): number {
  let h = 2166136261;
  for (const ch of parts.join("|")) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed || 1;
  }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) | 0;
    let t = Math.imul(this.s ^ (this.s >>> 15), 1 | this.s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  between(a: number, b: number): number {
    return a + (b - a) * this.next();
  }
  int(a: number, b: number): number {
    return Math.floor(this.between(a, b + 1));
  }
  normal(): number {
    return Math.sqrt(-2 * Math.log(1 - this.next())) * Math.cos(2 * Math.PI * this.next());
  }
  logNormal(median: number, sigma: number): number {
    return median * Math.exp(sigma * this.normal());
  }
  exp(mean: number): number {
    return -mean * Math.log(1 - this.next());
  }
  poisson(mean: number): number {
    const limit = Math.exp(-mean);
    let k = 0;
    let p = 1;
    do {
      k++;
      p *= this.next();
    } while (p > limit && k < 60);
    return k - 1;
  }
  weighted<T>(options: readonly (readonly [T, number])[], fallback: T): T {
    let sum = 0;
    for (const [, w] of options) sum += w;
    let roll = this.next() * sum;
    for (const [value, w] of options) {
      roll -= w;
      if (roll <= 0) return value;
    }
    return fallback;
  }
  index(weights: readonly number[]): number {
    let sum = 0;
    for (const w of weights) sum += w;
    let roll = this.next() * sum;
    for (let i = 0; i < weights.length; i++) {
      roll -= weights[i] ?? 0;
      if (roll <= 0) return i;
    }
    return weights.length - 1;
  }
}

// ---------------------------------------------------------------------------------------------
// The simulated request log.

interface Ev {
  t: number;
  /** Index into PEOPLE. */
  p: number;
  /** Index into MODELS. */
  m: number;
  inp: number;
  cr: number;
  cw: number;
  out: number;
  rs: number;
  total: number;
  cost: number | null;
  thread: number;
  /** 0 for the root session, otherwise a subagent session id. */
  sub: number;
  failed: boolean;
}

// Derive the tier from the same turn in the feed, the team report and the profile.
function mockCodex(e: Ev): LiveEvent["codex"] {
  if (MODELS[e.m]?.provider !== "codex") return null;
  const roll = Math.floor(e.t) % 100;
  const forwarded = roll < (e.m === M.codex ? 16 : 8) ? "ultrafast" : roll < 49 ? "priority" : "default";
  return { speed: codexSpeed(forwarded) };
}

function addSpeed(rows: SpeedUsage[], e: Ev) {
  const codex = mockCodex(e);
  if (!codex || e.failed) return;
  const { speed } = codex;
  let row = rows.find((r) => r.speed === speed);
  if (!row) {
    row = { speed, requests: 0, tokens: 0, firstTokenMs: 0, timedRequests: 0 };
    rows.push(row);
  }
  row.requests++;
  row.tokens += e.total;
  row.firstTokenMs += (speed === "ultrafast" ? 175 : speed === "fast" ? 410 : 980) + (Math.floor(e.t) % 350);
  row.timedRequests++;
}

let nextSession = 1;

function session(
  rng: Rng,
  out: Ev[],
  pi: number,
  who: Profile,
  start: number,
  mi: number,
  requests: number,
  thread: number,
  sub: number,
): void {
  const model = MODELS[mi];
  if (!model) return;
  const root = sub === 0;
  let t = start;
  let context = root ? rng.between(16_000, 44_000) : rng.between(7_000, 24_000);
  let cached = 0;
  const compactAt = root ? rng.between(320_000, 880_000) : rng.between(90_000, 180_000);
  for (let i = 0; i < requests; i++) {
    let gap = 5_000 + rng.exp(root ? 34_000 : 14_000);
    if (root && rng.next() < 0.03) gap += rng.between(6, 28) * 60_000; // went for coffee
    t += gap;
    if (rng.next() < who.failRate) {
      out.push({
        t,
        p: pi,
        m: mi,
        inp: 0,
        cr: 0,
        cw: 0,
        out: 0,
        rs: 0,
        total: 0,
        cost: model.price ? 0 : null,
        thread,
        sub,
        failed: true,
      });
      continue;
    }
    if (i > 0) context += rng.next() < 0.06 ? rng.between(18_000, 70_000) : rng.between(300, 6_500);
    if (context > compactAt) {
      context = rng.between(38_000, 90_000);
      cached = 0;
    }
    const expired = gap > 5 * 60_000;
    const cr = expired ? 0 : Math.round(Math.min(cached, context) * who.cacheSkill * rng.between(0.97, 1));
    const fresh = Math.max(0, context - cr);
    const tail = Math.min(fresh, Math.round(rng.between(20, 2_400)));
    const cw = model.writesCache ? Math.round(fresh - tail) : 0;
    const inp = Math.round(model.writesCache ? tail : fresh);
    const output = Math.round(Math.min(24_000, rng.logNormal(root ? 620 : 380, 1.05)) + 40);
    const rs = Math.round(Math.min(output * 0.92, output * model.reasoning * rng.between(0.4, 1.5)));
    const total = inp + cr + cw + output;
    const price = model.price;
    const cost = price ? (inp * price[0] + cr * price[1] + cw * price[2] + output * price[3]) / 1e6 : null;
    out.push({ t, p: pi, m: mi, inp, cr, cw, out: output, rs, total, cost, thread, sub, failed: false });
    cached = context;
    context += output;
    if (root && i < requests - 1 && rng.next() < who.subRate) {
      // Rafa-style fan-out: sometimes one request launches a whole swarm.
      const swarm = rng.next() < who.subRate * 1.6 ? rng.int(3, 9) : 1;
      for (let k = 0; k < swarm; k++) {
        const subModel = rng.weighted(who.subModels, mi);
        const length = Math.max(3, Math.min(60, Math.round(rng.logNormal(11, 0.7))));
        session(rng, out, pi, who, t + rng.between(500, 4_000), subModel, length, thread, nextSession++);
      }
    }
  }
}

function simulateDay(out: Ev[], pi: number, who: Profile, day: number, daysAgo: number): void {
  if (daysAgo >= who.joined) return;
  const rng = new Rng(hashSeed("day", who.id, day));
  const wd = weekdayOf(day);
  const weekend = wd >= 5 ? who.weekend : 1;
  const forcedOn = daysAgo < who.streak;
  // Two days off, because a night owl's thread happily runs past midnight into the next day.
  if (who.streak >= 0 && (daysAgo === who.streak || daysAgo === who.streak + 1)) return;
  if (!forcedOn && rng.next() < 0.07) return;
  let count = rng.poisson(who.threads * weekend * who.trend(daysAgo));
  if (forcedOn && count === 0) count = 1;
  const start = dayStart(day);
  for (let i = 0; i < count; i++) {
    const hour = rng.index(who.hours);
    const at = start + hour * HOUR + rng.between(0, HOUR);
    const length = Math.max(2, Math.min(420, Math.round(rng.logNormal(who.length, 0.95))));
    session(rng, out, pi, who, at, rng.weighted(who.models, 0), length, nextSession++, 0);
  }
  // Demo mode never sleeps: for the two most recent days somebody is always poking at something,
  // so the live feed and the tokens-per-minute gauge move whenever the page is opened.
  if (daysAgo <= 1 && !who.unassigned) {
    for (let slot = 0; slot < 288; slot++) {
      const drip = new Rng(hashSeed("drip", day, slot));
      const pick = drip.int(0, PEOPLE.length - 2);
      if (pick !== pi || drip.next() > 0.85) continue;
      const at = start + slot * 5 * 60_000 + drip.between(0, 2 * 60_000);
      // All of one person's pokes within two hours belong to the same thread.
      const thread = 1e9 + pi * 1e6 + (day % 1000) * 100 + Math.floor(slot / 24);
      session(drip, out, pi, who, at, drip.weighted(who.models, 0), drip.int(4, 11), thread, 0);
    }
  }
}

interface World {
  today: number;
  events: Ev[];
  /** The same log with only the unassigned traffic, for the "shared key only" scenario. */
  sharedOnly?: Ev[];
}
let world: World | null = null;

function getWorld(now: number): World {
  const today = localDay(now);
  if (world && world.today === today) return world;
  const events: Ev[] = [];
  nextSession = 1;
  // The whole of today is simulated up front; boards only ever look at requests up to "now".
  for (let daysAgo = HISTORY_DAYS - 1; daysAgo >= 0; daysAgo--) {
    PEOPLE.forEach((who, pi) => {
      simulateDay(events, pi, who, today - daysAgo, daysAgo);
    });
  }
  events.sort((a, b) => a.t - b.t);
  world = { today, events };
  return world;
}

/** First index with t >= ms. */
function lowerBound(events: readonly Ev[], ms: number): number {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((events[mid]?.t ?? Infinity) < ms) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// ---------------------------------------------------------------------------------------------
// Aggregation, mirroring what the server computes.

interface Agg {
  requests: number;
  failed: number;
  inp: number;
  cr: number;
  cw: number;
  out: number;
  rs: number;
  total: number;
  cost: number;
  priced: boolean;
  threads: Set<number>;
  subs: Set<number>;
  subTokens: number;
  byModel: number[];
  days: Set<number>;
  byHour: number[];
  night: number;
  weekend: number;
  last: number;
  spark: number[];
  costSpark: number[];
}

function newAgg(buckets: number): Agg {
  return {
    requests: 0,
    failed: 0,
    inp: 0,
    cr: 0,
    cw: 0,
    out: 0,
    rs: 0,
    total: 0,
    cost: 0,
    priced: false,
    threads: new Set(),
    subs: new Set(),
    subTokens: 0,
    byModel: new Array<number>(MODELS.length).fill(0),
    days: new Set(),
    byHour: new Array<number>(24).fill(0),
    night: 0,
    weekend: 0,
    last: 0,
    spark: new Array<number>(buckets).fill(0),
    costSpark: new Array<number>(buckets).fill(0),
  };
}

function tokensOf(a: { inp: number; cr: number; cw: number; out: number; rs: number; total: number }): TokenCounts {
  return { input: a.inp, cacheRead: a.cr, cacheWrite: a.cw, output: a.out, reasoning: a.rs, total: a.total };
}

function argMax(values: readonly number[]): number | null {
  let best = -1;
  let bestValue = 0;
  values.forEach((v, i) => {
    if (v > bestValue) {
      bestValue = v;
      best = i;
    }
  });
  return best < 0 ? null : best;
}

interface ThreadAgg {
  tokens: number;
  requests: number;
  first: number;
  last: number;
  p: number;
  byModel: number[];
  subs: Set<number>;
}

const ZERO: TokenCounts = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, total: 0 };

interface Window {
  start: number | null;
  startDay: number;
  unit: "hour" | "day";
  buckets: string[];
  previous: [number, number] | null;
}

function windowFor(range: RangeKey, w: World, cut: number): Window {
  const today = w.today;
  if (range === "today") {
    const start = dayStart(today);
    const count = Math.max(1, Math.min(25, Math.floor((cut - start) / HOUR) + 1));
    const buckets = Array.from({ length: count }, (_, i) => new Date(start + i * HOUR).toISOString());
    return { start, startDay: today, unit: "hour", buckets, previous: [dayStart(today - 1), start] };
  }
  let startDay: number;
  let previous: [number, number] | null = null;
  if (range === "all") {
    const first = w.events[0];
    startDay = first ? localDay(first.t) : today;
  } else {
    const days = range === "7d" ? 7 : 30;
    startDay = today - days + 1;
    previous = [dayStart(startDay - days), dayStart(startDay)];
  }
  const buckets: string[] = [];
  for (let d = startDay; d <= today; d++) buckets.push(new Date(dayStart(d)).toISOString());
  return { start: range === "all" ? null : dayStart(startDay), startDay, unit: "day", buckets, previous };
}

function emptyAwards(): Award[] {
  return AWARDS.map((a) => ({
    id: a.id,
    title: a.title,
    emoji: a.emoji,
    blurb: a.blurb,
    winnerId: null,
    value: null,
    runnerUpId: null,
  }));
}

interface AwardDef {
  id: string;
  title: string;
  emoji: string;
  blurb: string;
  /** Score for one person, or null when they do not qualify. */
  score: (a: Agg, streak: number) => number | null;
  format: (score: number) => string;
}

const AWARDS: readonly AwardDef[] = [
  {
    id: "furnace",
    title: "The Incinerator",
    emoji: "🔥",
    blurb: "Burned more tokens than anyone else. The proxy fan has a personal vendetta.",
    score: (a) => a.total || null,
    format: (v) => `${compact(v)} tokens`,
  },
  {
    id: "middle-manager",
    title: "Swivel-Chair CTO",
    emoji: "📋",
    blurb: "Spawned the most subagents and supervised them from a safe emotional distance.",
    score: (a) => a.subs.size || null,
    format: (v) => `${full(v)} ${v === 1 ? "subagent" : "subagents"}`,
  },
  {
    id: "night-owl",
    title: "Circadian Felony",
    emoji: "🦇",
    blurb: "Largest share of tokens between midnight and 5am, when normal people sleep.",
    score: (a) => (a.total > 1e6 && a.night / a.total > 0.05 ? a.night / a.total : null),
    format: (v) => `${pct(v)} past midnight`,
  },
  {
    id: "cache-goblin",
    title: "Broken Record",
    emoji: "📼",
    blurb: "Highest share of prompt tokens served straight from cache. Refuses to change the subject.",
    score: (a) => (a.requests >= 20 && a.inp + a.cr + a.cw > 0 ? a.cr / (a.inp + a.cr + a.cw) : null),
    format: (v) => `${(v * 100).toFixed(1)}% from cache`,
  },
  {
    id: "big-spender",
    title: "Why Plans Have Caps",
    emoji: "🧾",
    blurb:
      "Burned the biggest share of the team's subscription budget. Single-handedly justifying the next tier upgrade.",
    score: (a) => (a.priced && a.cost > 0 ? a.cost / 50 : null),
    format: (v) => `${usd(v)} real spend`,
  },
  {
    id: "yapper",
    title: "The Paper Mill",
    emoji: "🖨️",
    blurb: "Most output tokens per request. Good luck reviewing that PR.",
    score: (a) => (a.requests - a.failed >= 20 ? a.out / (a.requests - a.failed) : null),
    format: (v) => `${compact(v)} out / req`,
  },
  {
    id: "error-magnet",
    title: "Walking Outage",
    emoji: "🧯",
    blurb: "Ended the most requests in a flat-out error. Whatever they're asking, the API is scared.",
    score: (a) => (a.failed >= 3 ? a.failed : null),
    format: (v) => `${full(v)} failed requests`,
  },
  {
    id: "marathon",
    title: "Daily Dependency",
    emoji: "🔗",
    blurb: "Longest unbroken streak of days sending prompts. Medically concerning.",
    score: (_a, streak) => (streak >= 3 ? streak : null),
    format: (v) => `${v} days straight`,
  },
  {
    id: "weekend-warrior",
    title: "No Weekend Plans",
    emoji: "☀️",
    blurb: "Burned the most tokens on Saturday and Sunday. The outdoors remains theoretical.",
    score: (a) => (a.weekend > 1e6 ? a.weekend : null),
    format: (v) => `${compact(v)} weekend tokens`,
  },
  {
    id: "clean-sheet",
    title: "Teacher's Pet",
    emoji: "🧼",
    blurb: "500 requests or more without a single error. Suspiciously polite prompts.",
    score: (a) => (a.requests >= 500 && a.failed === 0 ? a.requests : null),
    format: (v) => `${full(v)} clean requests`,
  },
];

/** A row for someone with no activity in the range. */
function idleRow(who: Profile, rank: number, buckets: number): PersonRow {
  return {
    id: who.id,
    name: who.name,
    unassigned: who.unassigned,
    rank,
    previousRank: null,
    requests: 0,
    failedRequests: 0,
    tokens: { ...ZERO },
    costUsd: 0,
    listCostUsd: 0,
    threads: 0,
    subagents: 0,
    subagentTokenShare: 0,
    cacheHitRate: 0,
    topModel: null,
    activeDays: 0,
    streakDays: 0,
    peakHour: null,
    lastSeenAt: null,
    spark: new Array<number>(buckets).fill(0),
    costSpark: new Array<number>(buckets).fill(0),
  };
}

/** Nothing stored yet. With `registered`, keys have been handed out; without, nobody exists. */
function emptyBoard(range: RangeKey, now: number, registered: boolean, providers: string[] | null = null): Board {
  const w = getWorld(now);
  const win = windowFor(range, { today: w.today, events: [] }, now);
  const people = registered
    ? PEOPLE.filter((who) => !who.unassigned)
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((who, i) => idleRow(who, i + 1, win.buckets.length))
    : [];
  const series: Record<string, number[]> = {};
  for (const row of people) series[row.id] = row.spark;
  return {
    generatedAt: new Date(now).toISOString(),
    range,
    rangeStart: win.start === null ? null : new Date(win.start).toISOString(),
    timezone: TZ,
    costMode: "subscription",
    availableProviders: [],
    providers,
    pools: [],
    burnSprints: [],
    reminders: [],
    holders: null,
    lastEventAt: null,
    collectorLagSeconds: registered ? 4 : null,
    totals: {
      requests: 0,
      failedRequests: 0,
      tokens: { ...ZERO },
      costUsd: 0,
      listCostUsd: 0,
      threads: 0,
      subagents: 0,
      people: 0,
      tokensPerMinuteNow: 0,
    },
    people,
    models: [],
    providerEconomics: [],
    codexAttribution: null,
    monthlySpend: [],
    timeline: { unit: win.unit, buckets: win.buckets, series },
    heatmap: [],
    awards: emptyAwards(),
    records: [],
    recent: [],
  };
}

/** The board as the server would compute it at `now`. */
export function mockBoard(
  range: RangeKey,
  scenario: Scenario = "normal",
  providers: readonly string[] | null = null,
  now: number = Date.now(),
): Board {
  const activeProviders =
    providers && providers.length > 0
      ? [...new Set(providers.map((p) => p.trim().toLowerCase()).filter(Boolean))].sort()
      : null;
  if (scenario === "empty" || scenario === "never")
    return emptyBoard(range, now, scenario === "empty", activeProviders);
  const w = getWorld(now);
  const clock = clockFor(TZ);
  const lag = scenario === "stale" ? STALE_LAG_SECONDS : scenario === "lagging" ? LAGGING_SECONDS : 0;
  // "quiet" pretends the latest request was yesterday evening, so a today window is empty.
  const cut = lag ? now - lag * 1000 : scenario === "quiet" ? dayStart(w.today) - 5 * HOUR : now;
  if (scenario === "sharedonly") w.sharedOnly ??= w.events.filter((e) => PEOPLE[e.p]?.unassigned);
  const baseEvents = scenario === "sharedonly" ? (w.sharedOnly ?? []) : w.events;
  const availableProviders = [...new Set(MODELS.map((m) => m.provider.toLowerCase()))].sort();
  const events = activeProviders
    ? baseEvents.filter((e) => {
        const prov = MODELS[e.m]?.provider.toLowerCase();
        return prov !== undefined && activeProviders.includes(prov);
      })
    : baseEvents;
  const end = lowerBound(events, cut + 1);
  const win = windowFor(range, { today: w.today, events }, scenario === "quiet" ? now : cut);
  const begin = win.start === null ? 0 : lowerBound(events, win.start);
  const bucketCount = win.buckets.length;

  const aggs = PEOPLE.map(() => newAgg(bucketCount));
  const team = newAgg(0);
  const modelAggs = MODELS.map(() => ({
    requests: 0,
    inp: 0,
    cr: 0,
    cw: 0,
    out: 0,
    rs: 0,
    total: 0,
    cost: 0,
    byPerson: new Array<number>(PEOPLE.length).fill(0),
    speeds: [] as SpeedUsage[],
  }));
  const threads = new Map<number, ThreadAgg>();
  const hourSlots = new Map<number, { tokens: number; requests: number; people: Set<number> }>();
  let fattest: Ev | null = null;
  let priciest: Ev | null = null;

  for (let i = begin; i < end; i++) {
    const e = events[i];
    if (!e) continue;
    const a = aggs[e.p];
    const ma = modelAggs[e.m];
    if (!a || !ma) continue;
    const day = localDay(e.t);
    const hour = localHour(e.t);
    const bucket = win.unit === "hour" ? Math.floor((e.t - (win.start ?? 0)) / HOUR) : day - win.startDay;
    for (const target of [a, team]) {
      target.requests++;
      if (e.failed) target.failed++;
      target.inp += e.inp;
      target.cr += e.cr;
      target.cw += e.cw;
      target.out += e.out;
      target.rs += e.rs;
      target.total += e.total;
      if (e.cost !== null) {
        target.cost += e.cost;
        target.priced = true;
      }
      target.threads.add(e.thread);
      if (e.sub) {
        target.subs.add(e.sub);
        target.subTokens += e.total;
      }
    }
    a.byModel[e.m] = (a.byModel[e.m] ?? 0) + e.total;
    a.days.add(day);
    a.byHour[hour] = (a.byHour[hour] ?? 0) + e.total;
    if (hour < 5) a.night += e.total;
    if (weekdayOf(day) >= 5) a.weekend += e.total;
    a.last = e.t;
    if (bucket >= 0 && bucket < bucketCount) {
      a.spark[bucket] = (a.spark[bucket] ?? 0) + e.total;
      if (e.cost !== null) a.costSpark[bucket] = (a.costSpark[bucket] ?? 0) + e.cost / 50;
    }

    ma.requests++;
    addSpeed(ma.speeds, e);
    ma.inp += e.inp;
    ma.cr += e.cr;
    ma.cw += e.cw;
    ma.out += e.out;
    ma.rs += e.rs;
    ma.total += e.total;
    if (e.cost !== null) ma.cost += e.cost;
    ma.byPerson[e.p] = (ma.byPerson[e.p] ?? 0) + e.total;

    let th = threads.get(e.thread);
    if (!th) {
      th = {
        tokens: 0,
        requests: 0,
        first: e.t,
        last: e.t,
        p: e.p,
        byModel: new Array<number>(MODELS.length).fill(0),
        subs: new Set(),
      };
      threads.set(e.thread, th);
    }
    th.tokens += e.total;
    th.requests++;
    th.last = e.t;
    th.byModel[e.m] = (th.byModel[e.m] ?? 0) + e.total;
    if (e.sub) th.subs.add(e.sub);

    const slot = Math.floor(e.t / HOUR);
    let hs = hourSlots.get(slot);
    if (!hs) {
      hs = { tokens: 0, requests: 0, people: new Set() };
      hourSlots.set(slot, hs);
    }
    hs.tokens += e.total;
    hs.requests++;
    hs.people.add(e.p);

    if (!fattest || e.total > fattest.total) fattest = e;
    if (e.cost !== null && (!priciest || e.cost > (priciest.cost ?? 0))) priciest = e;
  }

  // Rank in the preceding window of the same length: assigned people who had tokens then.
  const previousRank = new Map<number, number>();
  if (win.previous) {
    const totals = new Array<number>(PEOPLE.length).fill(0);
    const hi = Math.min(end, lowerBound(events, win.previous[1]));
    for (let i = lowerBound(events, win.previous[0]); i < hi; i++) {
      const e = events[i];
      if (e) totals[e.p] = (totals[e.p] ?? 0) + e.total;
    }
    totals
      .map((total, p) => ({ total, p }))
      .filter((x) => x.total > 0 && !PEOPLE[x.p]?.unassigned)
      .sort((x, y) => y.total - x.total)
      .forEach((x, i) => {
        previousRank.set(x.p, i + 1);
      });
  }

  // Streaks, heatmap, and monthly spend look across all time (or last 28d for heatmap), whatever the range.
  const activeDays = PEOPLE.map(() => new Set<number>());
  const lastSeen = new Array<number>(PEOPLE.length).fill(0);
  const heatFrom = dayStart(w.today - 27);
  const heat = new Map<number, HeatCell>();
  const monthlyMap = new Map<
    string,
    Map<number, { requests: number; tokens: number; listCost: number; priced: boolean }>
  >();
  for (let i = 0; i < end; i++) {
    const e = events[i];
    if (!e) continue;
    const day = localDay(e.t);
    activeDays[e.p]?.add(day);
    lastSeen[e.p] = e.t;
    const ym = localMonthString(day);
    let perPerson = monthlyMap.get(ym);
    if (!perPerson) monthlyMap.set(ym, (perPerson = new Map()));
    let mp = perPerson.get(e.p);
    if (!mp) perPerson.set(e.p, (mp = { requests: 0, tokens: 0, listCost: 0, priced: false }));
    mp.requests++;
    mp.tokens += e.total;
    if (e.cost !== null) {
      mp.listCost += e.cost;
      mp.priced = true;
    }
    if (e.t >= heatFrom) {
      const weekday = weekdayOf(day);
      const hour = localHour(e.t);
      const key = weekday * 24 + hour;
      const cell = heat.get(key) ?? { weekday, hour, tokens: 0, requests: 0 };
      cell.tokens += e.total;
      cell.requests++;
      heat.set(key, cell);
    }
  }
  const monthlySpend: MonthlySpendMonth[] = [...monthlyMap.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([month, perPerson]) => {
      let tokens = 0;
      let requests = 0;
      let costSum = 0;
      let hasCost = false;
      const monthPeople: MonthlyPersonSpend[] = [...perPerson.entries()]
        .map(([pIdx, v]) => {
          const id = PEOPLE[pIdx]?.id ?? "shared";
          const costUsd = v.priced ? v.listCost / 50 : v.requests === 0 ? 0 : null;
          const listCostUsd = v.priced ? v.listCost : v.requests === 0 ? 0 : null;
          tokens += v.tokens;
          requests += v.requests;
          if (v.priced) {
            costSum += v.listCost;
            hasCost = true;
          }
          return { personId: id, costUsd, listCostUsd, tokens: v.tokens, requests: v.requests };
        })
        .sort(
          (a, b) =>
            (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.tokens - a.tokens || a.personId.localeCompare(b.personId),
        );
      return {
        month,
        costUsd: hasCost ? costSum / 50 : requests === 0 ? 0 : null,
        listCostUsd: hasCost ? costSum : requests === 0 ? 0 : null,
        tokens,
        requests,
        people: monthPeople,
      };
    });
  const streaks = PEOPLE.map((_, p) => {
    let n = 0;
    while (activeDays[p]?.has(w.today - n)) n++;
    return n;
  });

  // Every registered person gets a row, active or not: assigned people in rank order, then the
  // shared key if it has ever had traffic. Only assigned people are ranked.
  const byTokens = (x: number, y: number) =>
    (aggs[y]?.total ?? 0) - (aggs[x]?.total ?? 0) ||
    (aggs[y]?.requests ?? 0) - (aggs[x]?.requests ?? 0) ||
    (PEOPLE[x]?.id ?? "").localeCompare(PEOPLE[y]?.id ?? "");
  const assigned = PEOPLE.map((_, p) => p)
    .filter((p) => !PEOPLE[p]?.unassigned)
    .sort(byTokens);
  const unassigned = PEOPLE.map((_, p) => p).filter((p) => PEOPLE[p]?.unassigned && (lastSeen[p] ?? 0) > 0);

  const row = (p: number, rank: number): PersonRow => {
    const who = PEOPLE[p];
    const a = aggs[p] ?? newAgg(bucketCount);
    const top = argMax(a.byModel);
    const denominator = a.inp + a.cr + a.cw;
    const seen = lastSeen[p] ?? 0;
    return {
      id: who?.id ?? "unknown",
      name: who?.name ?? "Unknown",
      unassigned: who?.unassigned ?? true,
      rank,
      previousRank: rank === 0 || range === "all" ? null : (previousRank.get(p) ?? null),
      requests: a.requests,
      failedRequests: a.failed,
      tokens: tokensOf(a),
      // 0 when there was nothing to price; null only for tokens nobody has a price for.
      costUsd: a.total === 0 ? 0 : a.priced ? a.cost / 50 : null,
      listCostUsd: a.total === 0 ? 0 : a.priced ? a.cost : null,
      threads: a.threads.size,
      subagents: a.subs.size,
      subagentTokenShare: a.total ? a.subTokens / a.total : 0,
      cacheHitRate: denominator ? a.cr / denominator : 0,
      topModel: top === null ? null : (MODELS[top]?.name ?? null),
      activeDays: a.days.size,
      streakDays: streaks[p] ?? 0,
      peakHour: argMax(a.byHour),
      // Over all time, so somebody idle in this range still has a "last seen".
      lastSeenAt: seen ? new Date(seen).toISOString() : null,
      spark: a.spark,
      costSpark: a.total === 0 ? new Array<number>(bucketCount).fill(0) : a.costSpark,
    };
  };
  const people: PersonRow[] = [...assigned.map((p, i) => row(p, i + 1)), ...unassigned.map((p) => row(p, 0))];

  const models: ModelRow[] = modelAggs
    .map((ma, m) => ({ ma, m }))
    .filter((x) => x.ma.requests > 0)
    .sort((x, y) => y.ma.total - x.ma.total)
    .map(({ ma, m }) => {
      const def = MODELS[m];
      const top = argMax(ma.byPerson);
      const eff = ma.inp + 0.1 * ma.cr + 1.25 * ma.cw + 5 * ma.out;
      return {
        model: def?.id ?? "unknown",
        displayName: def?.name ?? "Unknown",
        provider: def?.provider ?? "unknown",
        requests: ma.requests,
        codexSpeeds: ma.speeds,
        tokens: tokensOf(ma),
        effectiveTokens: eff,
        costUsd: def?.price ? ma.cost / 50 : null,
        listCostUsd: def?.price ? ma.cost : null,
        subsidyMultiplier: def?.price && ma.cost > 0 ? 50 : null,
        priced: Boolean(def?.price),
        topPersonId: top === null ? null : (PEOPLE[top]?.id ?? null),
      };
    });

  const provMap = new Map<
    string,
    {
      requests: number;
      threads: Set<number>;
      inp: number;
      cr: number;
      cw: number;
      out: number;
      rs: number;
      total: number;
      eff: number;
      sub: number;
      list: number;
      hasSub: boolean;
      hasList: boolean;
    }
  >();
  for (let i = begin; i < end; i++) {
    const e = events[i];
    if (!e) continue;
    const prov = (MODELS[e.m]?.provider ?? "unknown").toLowerCase();
    let agg = provMap.get(prov);
    if (!agg) {
      agg = {
        requests: 0,
        threads: new Set(),
        inp: 0,
        cr: 0,
        cw: 0,
        out: 0,
        rs: 0,
        total: 0,
        eff: 0,
        sub: 0,
        list: 0,
        hasSub: false,
        hasList: false,
      };
      provMap.set(prov, agg);
    }
    agg.requests++;
    agg.threads.add(e.thread);
    agg.inp += e.inp;
    agg.cr += e.cr;
    agg.cw += e.cw;
    agg.out += e.out;
    agg.rs += e.rs;
    agg.total += e.total;
    agg.eff += e.inp + 0.1 * e.cr + 1.25 * e.cw + 5 * e.out;
    if (e.cost !== null) {
      agg.list += e.cost;
      agg.sub += e.cost / 50;
      agg.hasSub = true;
      agg.hasList = true;
    }
  }
  const providerEconomics: ProviderEconomics[] = [...provMap.entries()]
    .map(([provider, a]) => {
      const inputSide = a.inp + a.cr + a.cw;
      const subCostUsd = a.hasSub ? a.sub : null;
      const listCostUsd = a.hasList ? a.list : null;
      const quotaWeeks = subCostUsd !== null ? subCostUsd / 45 : 0;
      return {
        provider,
        requests: a.requests,
        threads: a.threads.size,
        substantialThreads: a.threads.size,
        tokens: tokensOf(a),
        effectiveTokens: a.eff,
        subCostUsd,
        listCostUsd,
        quotaWeeks,
        subsidyMultiplier:
          subCostUsd !== null && subCostUsd > 0 && listCostUsd !== null && listCostUsd > 0
            ? listCostUsd / subCostUsd
            : null,
        apiUsdPerQuotaWeek: quotaWeeks > 0 && listCostUsd !== null ? listCostUsd / quotaWeeks : null,
        subUsdPerMillionEffTokens:
          subCostUsd !== null && subCostUsd > 0 && a.eff > 0 ? (subCostUsd / a.eff) * 1e6 : null,
        outputTokensPerSubDollar: subCostUsd !== null && subCostUsd > 0 && a.out > 0 ? a.out / subCostUsd : null,
        medianThreadSubCostUsd: subCostUsd !== null && a.threads.size > 0 ? subCostUsd / a.threads.size : null,
        avgThreadSubCostUsd: subCostUsd !== null && a.threads.size > 0 ? subCostUsd / a.threads.size : null,
        cacheHitRate: inputSide > 0 ? a.cr / inputSide : 0,
      };
    })
    .sort((a, b) => (b.subsidyMultiplier ?? -1) - (a.subsidyMultiplier ?? -1) || b.tokens.total - a.tokens.total);

  const codexSpend = providerEconomics.find((p) => p.provider === "codex")?.subCostUsd;
  const series: Record<string, number[]> = {};
  for (const person of people) series[person.id] = person.spark;

  // Awards go to real people who did something in the range.
  const contenders = assigned.map((p) => ({ p, a: aggs[p] ?? newAgg(0) })).filter((x) => x.a.requests > 0);
  const awards: Award[] = AWARDS.map((def) => {
    const scored = contenders
      .map((x) => ({ id: PEOPLE[x.p]?.id ?? null, score: def.score(x.a, streaks[x.p] ?? 0) }))
      .filter((x): x is { id: string; score: number } => x.id !== null && x.score !== null && x.score > 0)
      .sort((x, y) => y.score - x.score);
    const winner = scored[0];
    return {
      id: def.id,
      title: def.title,
      emoji: def.emoji,
      blurb: def.blurb,
      winnerId: winner?.id ?? null,
      value: winner ? def.format(winner.score) : null,
      runnerUpId: scored[1]?.id ?? null,
    };
  });

  const records: RecordCard[] = [];
  const modelOfThread = (th: { byModel: number[] }) => MODELS[argMax(th.byModel) ?? 0]?.name ?? "unknown model";
  let biggest: ThreadAgg | null = null;
  let longest: ThreadAgg | null = null;
  let swarm: ThreadAgg | null = null;
  for (const th of threads.values()) {
    if (!biggest || th.tokens > biggest.tokens) biggest = th;
    // A thread left open over lunch is not a marathon: only count threads that kept going.
    if (th.requests >= 20 && (!longest || th.last - th.first > longest.last - longest.first)) longest = th;
    if (th.subs.size > 0 && (!swarm || th.subs.size > swarm.subs.size)) swarm = th;
  }
  if (biggest && biggest.tokens > 0) {
    records.push({
      id: "biggest-thread",
      title: "One Thread Too Far",
      emoji: "🧵",
      value: `${compact(biggest.tokens)} tokens`,
      detail: `${modelOfThread(biggest)} · ${full(biggest.requests)} requests · ${clock.dayTime(biggest.first)}`,
      personId: PEOPLE[biggest.p]?.id ?? null,
      at: new Date(biggest.first).toISOString(),
    });
  }
  if (fattest && fattest.total > 0) {
    records.push({
      id: "fattest-request",
      title: "Single-Prompt Felony",
      emoji: "🏋️",
      value: `${compact(fattest.total)} tokens`,
      detail: `${MODELS[fattest.m]?.name ?? "unknown model"} · ${pct(fattest.cr / fattest.total)} from cache · ${clock.dayTime(fattest.t)}`,
      personId: PEOPLE[fattest.p]?.id ?? null,
      at: new Date(fattest.t).toISOString(),
    });
  }
  let busiest: { slot: number; tokens: number; requests: number; people: Set<number> } | null = null;
  for (const [slot, hs] of hourSlots) {
    if (!busiest || hs.tokens > busiest.tokens) busiest = { slot, ...hs };
  }
  if (busiest && busiest.tokens > 0) {
    const at = busiest.slot * HOUR;
    records.push({
      id: "busiest-hour",
      title: "Most Unhinged Hour",
      emoji: "⚡",
      value: `${compact(busiest.tokens)} tokens`,
      detail: `${busiest.people.size} ${busiest.people.size === 1 ? "suspect" : "suspects"} · ${full(busiest.requests)} requests · ${clock.dayTime(at)}`,
      personId: null,
      at: new Date(at).toISOString(),
    });
  }
  if (swarm) {
    records.push({
      id: "biggest-swarm",
      title: "Pyramid Scheme",
      emoji: "🐝",
      value: `${swarm.subs.size} ${swarm.subs.size === 1 ? "subagent" : "subagents"}`,
      detail: `one thread · ${compact(swarm.tokens)} tokens · ${clock.dayTime(swarm.first)}`,
      personId: PEOPLE[swarm.p]?.id ?? null,
      at: new Date(swarm.first).toISOString(),
    });
  }
  if (longest) {
    records.push({
      id: "longest-thread",
      title: "Hostage Situation",
      emoji: "⏳",
      value: duration((longest.last - longest.first) / 1000),
      detail: `${modelOfThread(longest)} · ${full(longest.requests)} requests · started ${clock.dayTime(longest.first)}`,
      personId: PEOPLE[longest.p]?.id ?? null,
      at: new Date(longest.first).toISOString(),
    });
  }
  if (priciest && priciest.cost) {
    records.push({
      id: "priciest-request",
      title: "Priciest Enter Key",
      emoji: "💸",
      value: usd(priciest.cost / 50),
      detail: `${MODELS[priciest.m]?.name ?? "unknown model"} · ${compact(priciest.total)} tokens · ${clock.dayTime(priciest.t)}`,
      personId: PEOPLE[priciest.p]?.id ?? null,
      at: new Date(priciest.t).toISOString(),
    });
  }

  const recent: LiveEvent[] = [];
  for (let i = end - 1; i >= 0 && recent.length < 30; i--) {
    const e = events[i];
    if (!e) continue;
    recent.push({
      at: new Date(e.t).toISOString(),
      personId: PEOPLE[e.p]?.id ?? "unknown",
      model: MODELS[e.m]?.id ?? "unknown",
      modelName: MODELS[e.m]?.name ?? "Unknown",
      codex: mockCodex(e),
      totalTokens: e.total,
      costUsd: e.cost === null ? null : e.cost / 50,
      subagent: e.sub !== 0,
      failed: e.failed,
    });
  }

  let lastTen = 0;
  for (let i = lowerBound(events, now - 10 * 60_000); i < end; i++) lastTen += events[i]?.total ?? 0;
  const lastEvent = baseEvents[lowerBound(baseEvents, cut + 1) - 1];

  const makeMockPool = (
    provider: string,
    accountRemainingPct: number[],
    burnPerHour: number,
    resetHoursAhead: number,
    resetAmount: number,
  ): PoolStatus => {
    const capacity = accountRemainingPct.length * 100;
    const remaining = accountRemainingPct.reduce((total, value) => total + value, 0);
    const recorded: PoolPoint[] = [];
    for (let h = 144; h >= 0; h -= 12) {
      const t = now - h * HOUR;
      const saw = h > 72 ? 0.55 : h > 24 ? 0.85 : 0.25;
      const v = h === 0 ? remaining : Math.min(capacity, Math.max(0, remaining + (h / 144) * (capacity * 0.35 * saw)));
      recorded.push({ at: new Date(t).toISOString(), remaining: Math.round(v * 100) / 100 });
    }
    const resetT = now + resetHoursAhead * HOUR;
    const beforeReset = Math.max(0, remaining - burnPerHour * resetHoursAhead);
    const afterReset = Math.min(capacity, beforeReset + resetAmount);
    const endT = now + 192 * HOUR;
    const afterEnd = Math.max(0, afterReset - burnPerHour * Math.max(0, 192 - resetHoursAhead));
    const projected: PoolPoint[] = [
      { at: new Date(now).toISOString(), remaining },
      { at: new Date(resetT).toISOString(), remaining: Math.round(beforeReset * 100) / 100 },
      { at: new Date(resetT).toISOString(), remaining: Math.round(afterReset * 100) / 100 },
      { at: new Date(endT).toISOString(), remaining: Math.round(afterEnd * 100) / 100 },
    ];
    const emptyHours = burnPerHour > 0 && remaining / burnPerHour < resetHoursAhead ? remaining / burnPerHour : null;
    return {
      provider,
      accounts: accountRemainingPct.length,
      accountRemainingPct,
      accountFiveHour: [],
      accountResetAt: accountRemainingPct.map((_, i) => new Date(resetT + i * 18.25 * HOUR).toISOString()),
      remaining,
      capacity,
      burnPerHour,
      nextResetAt: new Date(resetT).toISOString(),
      nextResetAmount: resetAmount,
      emptyAt: emptyHours !== null ? new Date(now + emptyHours * HOUR).toISOString() : null,
      recorded,
      projected,
    };
  };

  const allMockPools: PoolStatus[] = [
    makeMockPool("anthropic", [0, 12, 0, 65, 0, 31, 0, 47], 2.9, 20, 100),
    makeMockPool("codex", [58], 0.8, 45.5, 100),
    {
      ...makeMockPool("antigravity", [43, 82], 1.2, 32, 100),
      accountFiveHour: [
        { remainingPct: 63, resetAt: new Date(now + 2.25 * HOUR).toISOString() },
        { remainingPct: 12, resetAt: new Date(now + 0.75 * HOUR).toISOString() },
      ],
    },
  ];
  const pools = activeProviders ? allMockPools.filter((p) => activeProviders.includes(p.provider)) : allMockPools;
  const isoDay = (offsetDays: number) => new Date(now + offsetDays * DAY).toISOString().slice(0, 10);
  const allMockBurnSprints = [
    {
      provider: "anthropic",
      account: "team-slot-1@example.com",
      kind: "expiry-cliff" as const,
      severity: "high" as const,
      startAt: new Date(now + 2 * DAY).toISOString(),
      endAt: new Date(now + 2 * DAY + 12 * HOUR).toISOString(),
      activeNow: false,
      quotaPct: 100,
      runwayHours: 12,
      requiredPctPerHour: 8.3,
      normalPctPerHour: 5.6,
      paceMultiplier: 1.5,
      backlogPct: 39,
      requiredTokens: 5_500_000_000,
      requiredTokensPerHour: 458_000_000,
      backlogTokens: 2_145_000_000,
      atRiskUsd: 17.71,
      sessionCapPctPerHour: null,
      maxBurnablePct: null,
      lostPct: 0,
      lostTokens: null,
      lostUsd: 0,
      cutoffHint: null,
    },
    {
      provider: "anthropic",
      account: "team-slot-2@example.com",
      kind: "expiry-cliff" as const,
      severity: "medium" as const,
      startAt: new Date(now + 4 * DAY).toISOString(),
      endAt: new Date(now + 4 * DAY + 17 * HOUR).toISOString(),
      activeNow: false,
      quotaPct: 100,
      runwayHours: 17,
      requiredPctPerHour: 5.9,
      normalPctPerHour: 5.6,
      paceMultiplier: 1.1,
      backlogPct: 24,
      requiredTokens: 5_500_000_000,
      requiredTokensPerHour: 324_000_000,
      backlogTokens: 1_320_000_000,
      atRiskUsd: 10.95,
      sessionCapPctPerHour: null,
      maxBurnablePct: null,
      lostPct: 0,
      lostTokens: null,
      lostUsd: 0,
      cutoffHint: null,
    },
  ];
  const allMockReminders = [
    {
      id: `anthropic:cancel:team-slot-3@example.com:${isoDay(0)}`,
      provider: "anthropic",
      account: "team-slot-3@example.com",
      action: "cancel" as const,
      urgency: "now" as const,
      dueDate: isoDay(0),
      title: "Cancel team-slot-3@example.com",
      detail: `Ends ${isoDay(31)} · 5 resets ($40.03/reset)`,
      endsDate: isoDay(31),
      resetCount: 5,
      costPerReset: 40.03,
      timingHint: null,
    },
    {
      id: `anthropic:resubscribe:team-slot-1@example.com:${isoDay(6)}`,
      provider: "anthropic",
      account: "team-slot-1@example.com",
      action: "resubscribe" as const,
      urgency: "soon" as const,
      dueDate: isoDay(6),
      title: "Resubscribe team-slot-1@example.com",
      detail: `Resubscribe & cancel for ${isoDay(37)} · 5 resets ($40.14/reset)`,
      endsDate: isoDay(37),
      resetCount: 5,
      costPerReset: 40.14,
      timingHint: null,
    },
  ];
  const burnSprints = activeProviders
    ? allMockBurnSprints.filter((b) => activeProviders.includes(b.provider))
    : allMockBurnSprints;
  const reminders = activeProviders
    ? allMockReminders.filter((r) => activeProviders.includes(r.provider))
    : allMockReminders;

  const mockHolderPools = [
    {
      provider: "claude",
      activeSeats: 6,
      continuingSeats: 5,
      allocatedSeats: 5,
      remainderSeats: 1,
      overAllocatedSeats: 0,
      overAllocatedSince: null,
      continuingDeficitSeats: 0,
      unitMonthlyCostUsd: 200,
      activeMonthlyCostUsd: 1200,
    },
    {
      provider: "codex",
      activeSeats: 1,
      continuingSeats: 1,
      allocatedSeats: 0.75,
      remainderSeats: 0.25,
      overAllocatedSeats: 0,
      overAllocatedSince: null,
      continuingDeficitSeats: 0,
      unitMonthlyCostUsd: 200,
      activeMonthlyCostUsd: 200,
    },
  ].filter((p) => !activeProviders || activeProviders.includes(p.provider));
  const mockHoldersList = [
    {
      id: "memo",
      name: "Memo",
      isRemainder: false,
      note: null,
      providers: [
        {
          provider: "claude",
          seats: 2.5,
          monthlyCostUsd: 500,
          poolShare: 2.5 / 6,
          isRemainder: false,
          effectiveFrom: isoDay(-14),
        },
        {
          provider: "codex",
          seats: 0.25,
          monthlyCostUsd: 50,
          poolShare: 0.25,
          isRemainder: false,
          effectiveFrom: isoDay(-11),
        },
      ],
    },
    {
      id: "speed-transfer",
      name: "Speed Transfer",
      isRemainder: false,
      note: null,
      providers: [
        {
          provider: "claude",
          seats: 1.5,
          monthlyCostUsd: 300,
          poolShare: 1.5 / 6,
          isRemainder: false,
          effectiveFrom: isoDay(-10),
        },
        {
          provider: "codex",
          seats: 0.25,
          monthlyCostUsd: 50,
          poolShare: 0.25,
          isRemainder: false,
          effectiveFrom: isoDay(-11),
        },
      ],
    },
    {
      id: "taalimup",
      name: "TaalimUP",
      isRemainder: false,
      note: null,
      providers: [
        {
          provider: "claude",
          seats: 1,
          monthlyCostUsd: 200,
          poolShare: 1 / 6,
          isRemainder: false,
          effectiveFrom: isoDay(-30),
        },
        {
          provider: "codex",
          seats: 0.25,
          monthlyCostUsd: 50,
          poolShare: 0.25,
          isRemainder: false,
          effectiveFrom: isoDay(-11),
        },
      ],
    },
    {
      id: "wizuit",
      name: "Wizuit",
      isRemainder: true,
      note: "Company remainder",
      providers: [
        { provider: "claude", seats: 1, monthlyCostUsd: 200, poolShare: 1 / 6, isRemainder: true, effectiveFrom: null },
        { provider: "codex", seats: 0.25, monthlyCostUsd: 50, poolShare: 0.25, isRemainder: true, effectiveFrom: null },
      ],
    },
  ].map((h) => {
    const provs = h.providers.filter((p) => !activeProviders || activeProviders.includes(p.provider));
    return {
      ...h,
      monthlyCostUsd: provs.reduce((s, p) => s + p.monthlyCostUsd, 0),
      totalSeats: provs.reduce((s, p) => s + p.seats, 0),
      providers: provs,
    };
  });
  const mockChanges = [
    {
      date: isoDay(-10),
      provider: "claude",
      holderId: "speed-transfer",
      holderName: "Speed Transfer",
      previousSeats: 1,
      seats: 1.5,
      note: "Added 0.5 seat",
    },
    {
      date: isoDay(-11),
      provider: "codex",
      holderId: "memo",
      holderName: "Memo",
      previousSeats: 0.5,
      seats: 0.25,
      note: "Split 4 ways",
    },
  ].filter((c) => !activeProviders || activeProviders.includes(c.provider));
  const holders =
    mockHolderPools.length > 0
      ? {
          asOf: isoDay(0),
          remainderHolderName: "Wizuit",
          totalMonthlyCostUsd: mockHolderPools.reduce((s, p) => s + p.activeMonthlyCostUsd, 0),
          allocatedMonthlyCostUsd: mockHoldersList.reduce((s, h) => s + h.monthlyCostUsd, 0),
          pools: mockHolderPools,
          holders: mockHoldersList,
          recentChanges: mockChanges,
        }
      : null;

  return {
    generatedAt: new Date(now).toISOString(),
    range,
    rangeStart: win.start === null ? null : new Date(win.start).toISOString(),
    timezone: TZ,
    costMode: "subscription",
    availableProviders,
    providers: activeProviders,
    pools,
    burnSprints,
    reminders,
    holders,
    lastEventAt: lastEvent ? new Date(lastEvent.t).toISOString() : null,
    collectorLagSeconds: lag || 2 + (Math.floor(now / 1000) % 5),
    totals: {
      requests: team.requests,
      failedRequests: team.failed,
      tokens: tokensOf(team),
      costUsd: team.total === 0 ? 0 : team.priced ? team.cost / 50 : null,
      listCostUsd: team.total === 0 ? 0 : team.priced ? team.cost : null,
      threads: team.threads.size,
      subagents: team.subs.size,
      people: assigned.filter((p) => (aggs[p]?.requests ?? 0) > 0).length,
      tokensPerMinuteNow: Math.round(lastTen / 10),
    },
    people,
    models,
    providerEconomics,
    codexAttribution: codexSpend
      ? {
          observedUsd: codexSpend * 1.02,
          modeledUsd: codexSpend * 0.8,
          apiUsd: codexSpend * 0.8 * 50,
          unexplainedUsd: codexSpend * 0.05,
          idleUsd: codexSpend * 0.02,
          pendingUsd: codexSpend * 0.04,
          appliedUsd: 0,
          checkedPoints: ((codexSpend * 0.8) / 45) * 100,
          appliedPoints: 0,
          periods: [
            {
              start: new Date(cut - 2 * HOUR).toISOString(),
              end: new Date(cut - 1.5 * HOUR).toISOString(),
              points: ((codexSpend * 0.2) / 45) * 100,
              gapPoints: ((codexSpend * 0.05) / 45) * 100,
              gapUsd: codexSpend * 0.05,
              idle: false,
              applied: false,
            },
            {
              start: new Date(cut - HOUR).toISOString(),
              end: new Date(cut - 0.75 * HOUR).toISOString(),
              points: ((codexSpend * 0.02) / 45) * 100,
              gapPoints: ((codexSpend * 0.02) / 45) * 100,
              gapUsd: codexSpend * 0.02,
              idle: true,
              applied: false,
            },
          ],
        }
      : null,
    monthlySpend,
    timeline: { unit: win.unit, buckets: win.buckets, series },
    heatmap: [...heat.values()],
    awards,
    records,
    recent,
  };
}

/** Per-user detail view generated from the same deterministic simulated log. */
export function mockPersonDetail(
  personId: string,
  requestedMonth: string | null = null,
  scenario: Scenario = "normal",
  providers: readonly string[] | null = null,
  now: number = Date.now(),
): PersonDetail | null {
  const activeProviders =
    providers && providers.length > 0
      ? [...new Set(providers.map((p) => p.trim().toLowerCase()).filter(Boolean))].sort()
      : null;
  const w = getWorld(now);
  const todayStr = localDateString(w.today);
  const currentMonth = todayStr.slice(0, 7);
  const lag = scenario === "stale" ? STALE_LAG_SECONDS : scenario === "lagging" ? LAGGING_SECONDS : 0;
  const cut = lag ? now - lag * 1000 : scenario === "quiet" ? dayStart(w.today) - 5 * HOUR : now;

  const isEmpty = scenario === "empty" || scenario === "never";
  if (scenario === "sharedonly") w.sharedOnly ??= w.events.filter((e) => PEOPLE[e.p]?.unassigned);
  const baseEvents = isEmpty ? [] : scenario === "sharedonly" ? (w.sharedOnly ?? []) : w.events;
  const availableProviders = isEmpty ? [] : [...new Set(MODELS.map((m) => m.provider.toLowerCase()))].sort();

  const endAll = lowerBound(baseEvents, cut + 1);
  const sharedExists = !isEmpty && baseEvents.slice(0, endAll).some((e) => PEOPLE[e.p]?.unassigned);

  const registeredPeople =
    scenario === "never"
      ? []
      : PEOPLE.filter((p) => !p.unassigned)
          .slice()
          .sort((a, b) => a.name.localeCompare(b.name));
  const people: PersonRef[] = registeredPeople.map((p) => ({ id: p.id, name: p.name, unassigned: false }));
  if (sharedExists) people.push({ id: "shared", name: "Shared key", unassigned: true });

  const targetRef = people.find((p) => p.id === personId);
  if (!targetRef) return null;
  const targetIdx = PEOPLE.findIndex((p) => p.id === personId);

  const events = activeProviders
    ? baseEvents.filter((e) => {
        const prov = MODELS[e.m]?.provider.toLowerCase();
        return prov !== undefined && activeProviders.includes(prov);
      })
    : baseEvents;
  const end = lowerBound(events, cut + 1);

  const monthSet = new Set<string>();
  for (let i = 0; i < endAll; i++) {
    const e = baseEvents[i];
    if (e) monthSet.add(localMonthString(localDay(e.t)));
  }
  const availableMonths = [...monthSet].sort((a, b) => b.localeCompare(a));
  const selectedMonth = requestedMonth ?? availableMonths[0] ?? currentMonth;

  const activeDaySet = new Set<number>();
  let firstSeenMs = 0;
  let lastSeenMs = 0;

  interface MonthBucket {
    requests: number;
    failed: number;
    inp: number;
    cr: number;
    cw: number;
    out: number;
    rs: number;
    total: number;
    cost: number;
    priced: boolean;
    threads: Set<number>;
    subs: Set<number>;
    days: Set<number>;
  }
  const newBucket = (): MonthBucket => ({
    requests: 0,
    failed: 0,
    inp: 0,
    cr: 0,
    cw: 0,
    out: 0,
    rs: 0,
    total: 0,
    cost: 0,
    priced: false,
    threads: new Set(),
    subs: new Set(),
    days: new Set(),
  });
  const byMonth = new Map<string, MonthBucket>();
  const byDay = new Map<string, MonthBucket>();
  const byModel = new Map<number, MonthBucket & { eff: number; speeds: SpeedUsage[] }>();
  const byProv = new Map<string, MonthBucket>();
  const byHour = new Array<number>(24).fill(0);
  const heat = new Map<number, HeatCell>();
  const periodSummary = newBucket();
  let subTokens = 0;
  let teamTokens = 0;
  let teamListCost = 0;
  let teamPriced = false;
  const recent: LiveEvent[] = [];

  const inSelected = (ym: string) => selectedMonth === "all" || ym === selectedMonth;

  for (let i = 0; i < end; i++) {
    const e = events[i];
    if (!e) continue;
    const day = localDay(e.t);
    const dayStr = localDateString(day);
    const ym = dayStr.slice(0, 7);

    if (inSelected(ym)) {
      teamTokens += e.total;
      if (e.cost !== null) {
        teamListCost += e.cost;
        teamPriced = true;
      }
    }

    if (e.p !== targetIdx) continue;
    activeDaySet.add(day);
    if (!firstSeenMs || e.t < firstSeenMs) firstSeenMs = e.t;
    if (e.t > lastSeenMs) lastSeenMs = e.t;

    const add = (b: MonthBucket) => {
      b.requests++;
      if (e.failed) b.failed++;
      b.inp += e.inp;
      b.cr += e.cr;
      b.cw += e.cw;
      b.out += e.out;
      b.rs += e.rs;
      b.total += e.total;
      if (e.cost !== null) {
        b.cost += e.cost;
        b.priced = true;
      }
      b.threads.add(e.thread);
      if (e.sub) b.subs.add(e.sub);
      b.days.add(day);
    };

    let mb = byMonth.get(ym);
    if (!mb) byMonth.set(ym, (mb = newBucket()));
    add(mb);

    if (!inSelected(ym)) continue;
    add(periodSummary);
    if (e.sub) subTokens += e.total;

    let db = byDay.get(dayStr);
    if (!db) byDay.set(dayStr, (db = newBucket()));
    add(db);

    let mod = byModel.get(e.m);
    if (!mod) byModel.set(e.m, (mod = { ...newBucket(), eff: 0, speeds: [] }));
    add(mod);
    addSpeed(mod.speeds, e);
    mod.eff += e.inp + 0.1 * e.cr + 1.25 * e.cw + 5 * e.out;

    const prov = (MODELS[e.m]?.provider ?? "unknown").toLowerCase();
    let pb = byProv.get(prov);
    if (!pb) byProv.set(prov, (pb = newBucket()));
    add(pb);

    const hour = localHour(e.t);
    byHour[hour] = (byHour[hour] ?? 0) + e.total;
    const wd = weekdayOf(day);
    const hk = wd * 24 + hour;
    const hc = heat.get(hk) ?? { weekday: wd, hour, tokens: 0, requests: 0 };
    hc.tokens += e.total;
    hc.requests++;
    heat.set(hk, hc);
  }

  for (let i = end - 1; i >= 0 && recent.length < 30; i--) {
    const e = events[i];
    if (!e || e.p !== targetIdx) continue;
    const ym = localMonthString(localDay(e.t));
    if (!inSelected(ym)) continue;
    recent.push({
      at: new Date(e.t).toISOString(),
      personId,
      model: MODELS[e.m]?.id ?? "unknown",
      modelName: MODELS[e.m]?.name ?? "Unknown",
      codex: mockCodex(e),
      totalTokens: e.total,
      costUsd: e.cost === null ? null : e.cost / 50,
      subagent: e.sub !== 0,
      failed: e.failed,
    });
  }

  let streak = 0;
  let dCheck = activeDaySet.has(w.today) ? w.today : w.today - 1;
  while (activeDaySet.has(dCheck)) {
    streak++;
    dCheck--;
  }

  const daysInPeriodFor = (ym: string): number => {
    if (ym > currentMonth) return 0;
    if (ym === currentMonth) return Number(todayStr.slice(8, 10));
    return daysInCalendarMonth(ym);
  };

  const months: PersonMonthSummary[] = [...byMonth.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([month, b]) => {
      const costUsd = b.priced ? b.cost / 50 : b.requests === 0 ? 0 : null;
      const listCostUsd = b.priced ? b.cost : b.requests === 0 ? 0 : null;
      const active = b.days.size;
      const dip = Math.max(active, daysInPeriodFor(month));
      return {
        month,
        requests: b.requests,
        failedRequests: b.failed,
        tokens: tokensOf(b),
        costUsd,
        listCostUsd,
        quotaWeeks: costUsd !== null ? costUsd / 45 : 0,
        threads: b.threads.size,
        subagents: b.subs.size,
        activeDays: active,
        daysInPeriod: dip,
        avgDailyCostUsd: costUsd !== null && active > 0 ? costUsd / active : null,
        avgDailyTokens: active > 0 ? b.total / active : 0,
      };
    });

  const daily: PersonDayPoint[] = [];
  if (selectedMonth === "all") {
    const firstDayNum = activeDaySet.size > 0 ? Math.min(...activeDaySet) : null;
    if (firstDayNum !== null) {
      for (let d = firstDayNum; d <= w.today; d++) {
        const ds = localDateString(d);
        const b = byDay.get(ds);
        daily.push({
          day: ds,
          at: new Date(dayStart(d)).toISOString(),
          requests: b?.requests ?? 0,
          failedRequests: b?.failed ?? 0,
          tokens: b ? tokensOf(b) : { ...ZERO },
          costUsd: !b || b.requests === 0 ? 0 : b.priced ? b.cost / 50 : null,
          listCostUsd: !b || b.requests === 0 ? 0 : b.priced ? b.cost : null,
          threads: b?.threads.size ?? 0,
          subagents: b?.subs.size ?? 0,
        });
      }
    }
  } else {
    const count = daysInPeriodFor(selectedMonth);
    const [yStr, mStr] = selectedMonth.split("-");
    const firstDayNum = Math.floor(Date.UTC(Number(yStr), Number(mStr) - 1, 1) / DAY);
    for (let i = 0; i < count; i++) {
      const d = firstDayNum + i;
      const ds = localDateString(d);
      const b = byDay.get(ds);
      daily.push({
        day: ds,
        at: new Date(dayStart(d)).toISOString(),
        requests: b?.requests ?? 0,
        failedRequests: b?.failed ?? 0,
        tokens: b ? tokensOf(b) : { ...ZERO },
        costUsd: !b || b.requests === 0 ? 0 : b.priced ? b.cost / 50 : null,
        listCostUsd: !b || b.requests === 0 ? 0 : b.priced ? b.cost : null,
        threads: b?.threads.size ?? 0,
        subagents: b?.subs.size ?? 0,
      });
    }
  }

  const sCost = periodSummary.priced ? periodSummary.cost / 50 : periodSummary.requests === 0 ? 0 : null;
  const sList = periodSummary.priced ? periodSummary.cost : periodSummary.requests === 0 ? 0 : null;
  const inputSide = periodSummary.inp + periodSummary.cr + periodSummary.cw;
  const sActive = periodSummary.days.size;

  const models: PersonModelRow[] = [...byModel.entries()]
    .map(([mi, b]) => {
      const def = MODELS[mi];
      const priced = Boolean(def?.price);
      const costUsd = priced ? (b.total === 0 ? 0 : b.cost / 50) : null;
      const listCostUsd = priced ? (b.total === 0 ? 0 : b.cost) : null;
      return {
        model: def?.id ?? "unknown",
        displayName: def?.name ?? "Unknown",
        provider: def?.provider ?? "unknown",
        requests: b.requests,
        failedRequests: b.failed,
        tokens: tokensOf(b),
        effectiveTokens: b.eff,
        codexSpeeds: b.speeds,
        costUsd,
        listCostUsd,
        quotaWeeks: costUsd !== null ? costUsd / 45 : 0,
        subsidyMultiplier: priced && b.cost > 0 ? 50 : null,
        priced,
        tokenShare: periodSummary.total > 0 ? b.total / periodSummary.total : 0,
        costShare: sCost !== null && sCost > 0 && costUsd !== null ? Math.min(1, Math.max(0, costUsd / sCost)) : null,
      };
    })
    .sort(
      (a, b) =>
        (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.tokens.total - a.tokens.total || a.model.localeCompare(b.model),
    );

  const byProvider: PersonProviderRow[] = [...byProv.entries()]
    .map(([provider, b]) => {
      const costUsd = b.priced ? b.cost / 50 : b.requests === 0 ? 0 : null;
      const listCostUsd = b.priced ? b.cost : b.requests === 0 ? 0 : null;
      return {
        provider,
        requests: b.requests,
        tokens: tokensOf(b),
        costUsd,
        listCostUsd,
        quotaWeeks: costUsd !== null ? costUsd / 45 : 0,
        subsidyMultiplier: costUsd !== null && costUsd > 0 && listCostUsd !== null ? listCostUsd / costUsd : null,
      };
    })
    .sort(
      (a, b) =>
        (b.costUsd ?? -1) - (a.costUsd ?? -1) ||
        b.tokens.total - a.tokens.total ||
        a.provider.localeCompare(b.provider),
    );

  return {
    generatedAt: new Date(now).toISOString(),
    timezone: TZ,
    costMode: "subscription",
    providers: activeProviders,
    availableProviders,
    month: selectedMonth,
    availableMonths,
    collectorLagSeconds: scenario === "never" ? null : lag || 2 + (Math.floor(now / 1000) % 5),
    person: {
      ...targetRef,
      firstSeenAt: firstSeenMs ? new Date(firstSeenMs).toISOString() : null,
      lastSeenAt: lastSeenMs ? new Date(lastSeenMs).toISOString() : null,
      streakDays: streak,
    },
    people,
    summary: {
      requests: periodSummary.requests,
      failedRequests: periodSummary.failed,
      tokens: tokensOf(periodSummary),
      costUsd: sCost,
      listCostUsd: sList,
      quotaWeeks: sCost !== null ? sCost / 45 : 0,
      subsidyMultiplier: sCost !== null && sCost > 0 && sList !== null ? sList / sCost : null,
      threads: periodSummary.threads.size,
      subagents: periodSummary.subs.size,
      subagentTokenShare: periodSummary.total > 0 ? subTokens / periodSummary.total : 0,
      cacheHitRate: inputSide > 0 ? periodSummary.cr / inputSide : 0,
      activeDays: sActive,
      daysInPeriod: daily.length > 0 ? daily.length : sActive,
      avgDailyCostUsd: sCost !== null && sActive > 0 ? sCost / sActive : null,
      avgDailyTokens: sActive > 0 ? periodSummary.total / sActive : 0,
      peakHour: argMax(byHour),
      teamCostUsd: teamTokens === 0 ? 0 : teamPriced ? teamListCost / 50 : null,
      teamTokens,
    },
    months,
    daily,
    models,
    byProvider,
    heatmap: [...heat.values()],
    recent,
  };
}

let flakyLoads = 0;

/** What the page calls in demo mode instead of fetch: latency and failures included. */
export function loadMockBoard(
  range: RangeKey,
  scenario: Scenario,
  providers: readonly string[] | null = null,
  signal?: AbortSignal,
): Promise<Board> {
  return new Promise((resolve, reject) => {
    if (scenario !== "flaky") flakyLoads = 0;
    const timer = setTimeout(() => {
      if (scenario === "error" || (scenario === "flaky" && flakyLoads++ > 0)) {
        reject(new Error(MOCK_ERROR));
        return;
      }
      try {
        resolve(mockBoard(range, scenario, providers));
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    }, 180);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    });
  });
}

export function loadMockPersonDetail(
  personId: string,
  month: string | null,
  scenario: Scenario,
  providers: readonly string[] | null = null,
  signal?: AbortSignal,
): Promise<PersonDetail> {
  return new Promise((resolve, reject) => {
    if (scenario !== "flaky") flakyLoads = 0;
    const timer = setTimeout(() => {
      if (scenario === "error" || (scenario === "flaky" && flakyLoads++ > 0)) {
        reject(new Error(MOCK_ERROR));
        return;
      }
      try {
        const detail = mockPersonDetail(personId, month, scenario, providers);
        if (!detail) reject(new Error(`404: person "${personId}" not found`));
        else resolve(detail);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    }, 180);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    });
  });
}

/** The message the mock uses for failed requests, shaped like the server's `{ error }` body. */
export const MOCK_ERROR = "database is not reachable: connect ECONNREFUSED 10.0.0.12:5432";
