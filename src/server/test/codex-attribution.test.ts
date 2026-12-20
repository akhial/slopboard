import { expect, test } from "bun:test";
import { buildBoard } from "../board.ts";
import type { Db } from "../db.ts";
import { hashApiKey, insertEvents, normalizeRecord } from "../ingest.ts";
import { buildPersonDetail } from "../person.ts";
import { buildSubscriptionPlans } from "../subscription-plan.ts";
import {
  attributeAccountEventsWithState,
  billingCycleFor,
  recomputeSubscriptionCosts,
  SubscriptionSyncEngine,
  type AttrEvent,
  type AttributionCheckpoint,
  type QuotaPoint,
} from "../subscriptions.ts";
import { usageRecord } from "../synthetic.ts";
import { assertBoard, assertPersonDetail } from "./contract.ts";
import { createTestDb, SETUP_TIMEOUT } from "./pg.ts";

const minute = 60_000;
const day = 1440 * minute;
const t = Math.floor(Date.now() / day) * day - day + 10 * 60 * minute;
const reset = t + 7 * day;
const point = (at: number, pct: number): QuotaPoint => ({ tsMs: at, usedPct: pct, resetAtMs: reset, plan: "pro" });

function event(n: number, base: number, fast = false): AttrEvent {
  return {
    eventId: `${n}-${fast ? "fast" : "base"}`,
    tsMs: t + n * minute + (fast ? 1 : 0),
    model: "example",
    baseApiUsd: base,
    apiCostUsd: base,
    totalTokens: base * 1000,
    forwardedSpeed: fast ? "fast" : "auto",
    failed: false,
    quotaUsedPct: n + 1,
    quotaResetAtMs: reset,
  };
}

// One point costs $100 of Auto or $50 of Fast. Neither price is known to the estimator.
function pair(n: number, base: number, fast: number) {
  return [{ ...event(n, base), quotaUsedPct: n }, event(n, fast, true)];
}

const training = Array.from({ length: 12 }, (_, i) => (i % 2 ? pair(i + 1, 20, 40) : pair(i + 1, 80, 10))).flat();
const burst = Array.from({ length: 5 }, (_, i) => pair(i + 13, 40, 20)).flat();

function run(events: AttrEvent[], samples = [point(t, 1)], initial?: AttributionCheckpoint | null, plan = "pro") {
  const gaps = new Map<number, number>();
  const result = attributeAccountEventsWithState(events, samples, {
    weights: { baselineRate: 0, tokenBaselineRate: 0, multipliers: new Map() },
    costPerWeekAt: () => 100,
    codex: { plan, segments: [], gaps },
    initial,
    nowMs: t + 30 * day,
  });
  const cost = Array.from(result.results.values()).reduce((sum, r) => sum + (r.subCostUsd ?? 0), 0);
  return { ...result, gaps, cost };
}

test("the calibrated split excludes unexplained quota and conserves every meter point", () => {
  const result = run([...training, ...burst]);
  expect(result.cost).toBeCloseTo(16, 10);
  expect(result.gaps.size).toBe(5);
  for (const gap of result.gaps.values()) expect(gap).toBeCloseTo(0.2);
  expect(result.results.get("13-fast")?.subCostUsd).toBeCloseTo(0.4);
  expect(result.results.get("13-base")?.subCostUsd).toBeCloseTo(0.4);
  expect(result.cost + [...result.gaps.values()].reduce((sum, gap) => sum + gap, 0)).toBeCloseTo(17, 10);
});

test("the forwarded speed determines quota shares even when list prices include a different premium", () => {
  const balanced = Array.from({ length: 5 }, (_, i) => pair(i + 13, 50, 25)).flat();
  const result = run([
    ...training,
    ...balanced.map((e) => (e.forwardedSpeed === "fast" ? { ...e, apiCostUsd: 125 } : e)),
  ]);
  expect(result.cost).toBeCloseTo(17);
  expect(result.gaps.size).toBe(0);
  expect(result.results.get("13-base")?.quotaWeeks).toBeCloseTo(0.005, 10);
  expect(result.results.get("13-fast")?.quotaWeeks).toBeCloseTo(0.005, 10);
});

test("adjacent over- and under-estimates cancel before any gap is recorded", () => {
  const samples = Array.from({ length: 12 }, (_, i) => event(i + 1, 100));
  const r = run([...samples, ...[73, 127, 95, 105, 99].map((v, i) => event(i + 13, v))]);
  expect(r.cost).toBeCloseTo(17);
  expect(r.gaps.size).toBe(0);
  expect(r.checkpoint?.codex?.samples).toHaveLength(17);
});

test("a burst across a block boundary stays together, and a shorter interrupted run keeps its original price", () => {
  const prior = Array.from({ length: 12 }, (_, i) => event(i + 1, 100));
  const traffic = [100, 100, 80, 80, 80, 80, 80].map((v, i) => event(i + 13, v));
  const other = { ...event(20, 100), model: "unseen" };
  const complete = run([...prior, ...traffic, other]);
  expect(complete.gaps.size).toBe(5);
  expect(complete.cost).toBeCloseTo(19);
  const interrupted = run([...prior, ...traffic.slice(0, 4), { ...event(17, 50), model: "unseen" }]);
  expect(interrupted.gaps.size).toBe(0);
  expect(interrupted.cost).toBeCloseTo(17);
});

test("unstable history and zero-token failures alone cannot establish a gap", () => {
  const noisy = Array.from({ length: 12 }, (_, i) => event(i + 1, i % 2 ? 180 : 20));
  const steady = Array.from({ length: 5 }, (_, i) => event(i + 13, 75));
  expect(run([...noisy, ...steady]).cost).toBeCloseTo(17);
  const failed = run([...training, { ...event(13, 0), failed: true }]);
  expect(failed.gaps.size).toBe(0);
  expect(failed.cost).toBeCloseTo(13);
});

test("open blocks retain their old cost and replay from the previous safe checkpoint", () => {
  const partial = run([...training, ...burst.slice(0, 8)]);
  expect(partial.cost).toBeCloseTo(16);
  expect(partial.gaps.size).toBe(0);
  expect(partial.results.get("13-base")?.subCostUsd).toBeCloseTo(2 / 3);
  expect(partial.checkpoint?.boundaryTsMs).toBe(training.at(-1)!.tsMs);
  const settled = run(burst, [], partial.checkpoint);
  expect(settled.cost).toBeCloseTo(4);
  expect(settled.gaps).toEqual(run([...training, ...burst]).gaps);
  // The settled burst must not feed back into future calibration.
  expect(settled.checkpoint?.codex?.samples).toHaveLength(12);
});

test("a new model, uncertain tier, unpriced turn, tier change or stale history keeps the measured cost", () => {
  const trained = run(training).checkpoint!;
  for (const override of [
    { model: "new" },
    { forwardedSpeed: "unknown" },
    { forwardedSpeed: "ultrafast" },
    { apiCostUsd: null },
  ]) {
    const r = run(
      burst.map((e) => ({ ...e, ...override })),
      [],
      trained,
    );
    expect(r.cost).toBeCloseTo(5);
    expect(r.gaps.size).toBe(0);
  }
  expect(run(burst, [], trained, "promax").cost).toBeCloseTo(5);
  expect(
    run(
      burst.map((e) => ({ ...e, tsMs: e.tsMs + 15 * day })),
      [],
      trained,
    ).cost,
  ).toBeCloseTo(5);
});

test("poll-only increases are recorded once, the initial level and reset drop are never charged", () => {
  const r = run([], [point(t, 40), point(t + minute, 45), point(t + 2 * minute, 0), point(t + 3 * minute, 2)]);
  expect(r.cost).toBe(0);
  expect([...r.gaps]).toEqual([
    [t + minute, 5],
    [t + 3 * minute, 2],
  ]);
  expect(run([], [point(t + 3 * minute, 2)], r.checkpoint).gaps.size).toBe(0);
});

test("a turn and poll at the same time retain both the correction and the idle increase", () => {
  const end = burst.at(-1)!.tsMs;
  const events = [...training, ...burst];
  const samples = [point(t, 1), point(end, 20)];
  const full = run(events, samples);
  expect(full.cost).toBeCloseTo(16);
  expect(full.gaps.size).toBe(5);
  expect(full.gaps.get(end)).toBeCloseTo(2.2);
  expect(run(events, samples, full.checkpoint).gaps.size).toBe(0);
});

test("a scheduled reset preserves the same unassigned burn in full and incremental sync", () => {
  const next = (n: number, pct: number) => ({ ...point(reset + n * minute, pct), resetAtMs: reset + 7 * day });
  const samples = [point(t, 60), next(2, 0)];
  const checkpoint = run([], samples).checkpoint;
  expect(checkpoint?.boundaryTsMs).toBe(reset + 2 * minute);
  const updated = [...samples, next(5, 3)];
  const replay = run([], updated, checkpoint);
  expect(replay.gaps).toEqual(run([], updated).gaps);
  expect([...replay.gaps]).toEqual([[reset + 5 * minute, 3]]);
});

async function unassignedPoints(sql: Db) {
  const [row] = await sql<{ points: number }[]>`select coalesce(sum(points), 0) as points from codex_quota_gaps`;
  return row!.points;
}

test(
  "ordinary sync and recompute correct developer spend while the planner counts every point",
  async () => {
    const db = await createTestDb("codex_meter");
    const sql = db.sql;
    try {
      const account = { provider: "codex", source: "private@example.org" };
      await sql`insert into model_prices (id, provider, mode, input_cost_per_token, output_cost_per_token, raw)
              values ('example','openai','chat',0.001,0.001,'{}')`;
      await sql`insert into people(id,name) values ('ada','Ada'),('bob','Bob')`;
      await sql`insert into api_keys(key_hash,person_id) values (${hashApiKey("ada")},'ada'),(${hashApiKey("bob")},'bob')`;
      await sql`insert into quota_samples(provider,source,window_id,ts,used_pct,reset_at,plan)
             values ('codex',${account.source},'seven_day',${new Date(t)},1,${new Date(reset)},'pro')`;
      const insert = (evs: AttrEvent[]) =>
        insertEvents(
          sql,
          evs.map(
            (ev) =>
              normalizeRecord(
                usageRecord({
                  kind: "codex",
                  source: account.source,
                  at: new Date(ev.tsMs),
                  model: ev.model,
                  executionId: ev.eventId,
                  apiKey: ev.forwardedSpeed === "fast" ? "bob" : "ada",
                  serviceTier: ev.forwardedSpeed === "fast" ? "priority" : "auto",
                  effectiveServiceTier: ev.forwardedSpeed === "fast" ? "priority" : undefined,
                  responseServiceTier: "default",
                  usage: { input: ev.totalTokens, cacheRead: 0, cacheWrite: 0, answer: 0, reasoning: 0 },
                  responseHeaders: {
                    "X-Codex-Primary-Window-Minutes": ["10080"],
                    "X-Codex-Primary-Used-Percent": [String(ev.quotaUsedPct)],
                    "X-Codex-Primary-Reset-At": [String(reset / 1000)],
                  },
                }),
              )!,
          ),
        );
      await insert([...training, ...burst.slice(0, 6)]);
      const engine = new SubscriptionSyncEngine(sql);
      await engine.syncFull();
      const before = await buildBoard(sql, "UTC", "all", 0);
      const rate = 200 / billingCycleFor(t, null).scheduledWeeks / 100;
      expect(before.totals.costUsd).toBeCloseTo(15 * rate);
      expect(await unassignedPoints(sql)).toBe(0);
      await insert(burst.slice(6));
      const inc = await engine.syncDirtyAccounts([account]);
      expect(inc.eventsChecked).toBeLessThan(15);
      const board = await buildBoard(sql, "UTC", "all", 0);
      assertBoard(board);
      expect(await unassignedPoints(sql)).toBeCloseTo(1);
      expect(board.totals.listCostUsd).toBeCloseTo(1200);
      expect(board.totals.costUsd).toBeCloseTo(16 * rate);
      expect(board.providerEconomics[0]!.subsidyMultiplier).toBeCloseTo(board.totals.listCostUsd! / (16 * rate));
      const person = await buildPersonDetail(sql, "UTC", "bob", "all", 0);
      assertPersonDetail(person);
      expect(person.summary.costUsd).toBeCloseTo(board.people.find((p) => p.id === "bob")!.costUsd!);
      expect(person.summary.subsidyMultiplier).toBeCloseTo(person.summary.listCostUsd! / person.summary.costUsd!);
      const planner = async () => (await buildSubscriptionPlans(sql, { provider: "codex" }))[0]!.drainCurve;
      const liveCurve = await planner();
      expect(liveCurve.tokensPerQuotaWeek).toBeCloseTo(board.totals.tokens.total / 0.17);
      expect((await recomputeSubscriptionCosts(sql)).eventsUpdated).toBe(0);

      // A late turn landed inside a previously settled gap. Replay that account.
      const late = { ...event(13, 20), eventId: "late", tsMs: t + 13 * minute - 1, quotaUsedPct: 13 };
      await insert([late]);
      await engine.syncDirtyAccounts([{ ...account, earliestMs: late.tsMs }]);
      // The burst is now only four points long. Wait for the next reading
      // before deciding whether the previously excluded amount still stands.
      const reopened = await buildBoard(sql, "UTC", "all", 0);
      expect(reopened.totals.costUsd).toBeCloseTo(17 * rate);
      expect(await unassignedPoints(sql)).toBe(0);
      await insert([event(18, 100)]);
      await engine.syncDirtyAccounts([account]);
      const corrected = await buildBoard(sql, "UTC", "all", 0);
      expect(corrected.totals.costUsd).toBeCloseTo(17.2 * rate);
      expect(await unassignedPoints(sql)).toBeCloseTo(0.8);
      expect((await recomputeSubscriptionCosts(sql)).eventsUpdated).toBe(0);
      expect(await unassignedPoints(sql)).toBeCloseTo(0.8);
      expect((await planner()).tokensPerQuotaWeek).toBeCloseTo(corrected.totals.tokens.total / 0.18);
    } finally {
      await db.close();
    }
  },
  SETUP_TIMEOUT,
);

test(
  "poll-only accounts and corrected history reconcile without creating proxy spend",
  async () => {
    const db = await createTestDb("codex_idle");
    const sql = db.sql;
    try {
      const targets = [{ provider: "codex", source: "idle" }];
      const writePoll = (at: number, pct: number) =>
        sql`insert into quota_samples(provider,source,window_id,ts,used_pct,reset_at,plan)
           values ('codex','idle','seven_day',${new Date(at)},${pct},${new Date(reset)},'pro')
           on conflict(provider,source,window_id,ts) do update set used_pct = excluded.used_pct`;
      await writePoll(t, 5);
      await writePoll(t + minute, 25);
      const engine = new SubscriptionSyncEngine(sql);
      const first = await engine.syncFull();
      expect(first.eventsChecked).toBe(0);
      expect(await unassignedPoints(sql)).toBe(20);
      await writePoll(t + minute, 19);
      await writePoll(t + 2 * minute, 20);
      await engine.refreshAccountSamples(targets);
      await engine.syncDirtyAccounts(targets);
      expect(await unassignedPoints(sql)).toBe(15);
      await recomputeSubscriptionCosts(sql);
      expect(await unassignedPoints(sql)).toBe(15);
      expect(await sql`select 1 from events`).toHaveLength(0);
      await sql`truncate events`;
      expect(await unassignedPoints(sql)).toBe(0);
    } finally {
      await db.close();
    }
  },
  SETUP_TIMEOUT,
);
