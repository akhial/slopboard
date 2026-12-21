import { afterAll, beforeAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { buildAdminState } from "../admin.ts";
import { buildBoard, resetBoardCaches } from "../board.ts";
import { hashApiKey, insertEvents, normalizeRecord, type EventRow } from "../ingest.ts";
import { listKeys, revocableKeys } from "../keys.ts";
import { buildPersonDetail } from "../person.ts";
import { refreshPrices } from "../prices.ts";
import { ensureRollupsFresh, mergeBucketRanges, ROLLUP_BUCKET_MS } from "../rollups.ts";
import { listSubscriptions } from "../subscriptions.ts";
import { usageRecord, type SyntheticRecord } from "../synthetic.ts";
import { assertBoard, assertPersonDetail } from "./contract.ts";
import { createTestDb, SETUP_TIMEOUT, type TestDb } from "./pg.ts";

setDefaultTimeout(30_000);

// Half-hour offset timezone (+05:30) to prove 15-minute UTC rollups align with non-whole-hour zones.
const TZ_HALF_HOUR = "Asia/Kolkata";
const KEY_ALICE = "sk-rollup-alice";
const KEY_BOB = "sk-rollup-bob";

let db: TestDb;
let prices: ReturnType<typeof Bun.serve>;

function ev(o: Partial<SyntheticRecord> & Pick<SyntheticRecord, "apiKey" | "at">): EventRow {
  return normalizeRecord(usageRecord({ kind: "claude", model: "priced-model", ...o }))!;
}

beforeAll(async () => {
  db = await createTestDb("rollups");
  prices = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(Bun.file(`${import.meta.dir}/fixtures/prices.json`)),
  });
  await refreshPrices(db.sql, prices.url.href);
  await db.sql`insert into people (id, name) values ('alice', 'Alice'), ('bob', 'Bob')`;
  await db.sql`
    insert into api_keys (key_hash, person_id)
    values (${hashApiKey(KEY_ALICE)}, 'alice'), (${hashApiKey(KEY_BOB)}, 'bob')
  `;
}, SETUP_TIMEOUT);

afterAll(async () => {
  await prices.stop(true);
  await db.close();
});

describe("analytics rollups", () => {
  test("mergeBucketRanges collapses contiguous 15-minute buckets", () => {
    const t0 = Date.parse("2026-12-10T10:00:00.000Z");
    const merged = mergeBucketRanges([t0, t0 + ROLLUP_BUCKET_MS, t0 + 2 * ROLLUP_BUCKET_MS, t0 + 5 * ROLLUP_BUCKET_MS]);
    expect(merged.starts).toEqual(["2026-12-10T10:00:00.000Z", "2026-12-10T11:15:00.000Z"]);
    expect(merged.ends).toEqual(["2026-12-10T10:45:00.000Z", "2026-12-10T11:30:00.000Z"]);
  });

  test("handles cross-bucket retried failures, half-hour timezones, and direct SQL mutations", async () => {
    // Anchor at a safe time today in Asia/Kolkata (+05:30).
    const nowMs = Date.now();
    const istOffsetMs = 5.5 * 3_600_000;
    const istMidnightMs = Math.floor((nowMs + istOffsetMs) / 86_400_000) * 86_400_000 - istOffsetMs;
    // Place events 30 minutes after IST midnight (an exact 15-min UTC boundary: 19:00Z -> 00:30 IST)
    // and ensure they are in the past; if we're within the first 45 min of the IST day, use yesterday.
    const anchorMs = nowMs - istMidnightMs >= 50 * 60_000 ? istMidnightMs + 20 * 60_000 : istMidnightMs - 2 * 3_600_000;
    // Align to a 15-minute boundary + 14 min so retry (+2 min) crosses into the next 15-min bucket.
    const baseBucket = Math.floor(anchorMs / ROLLUP_BUCKET_MS) * ROLLUP_BUCKET_MS;
    const tFail = new Date(baseBucket + 14 * 60_000);
    const tRetryOk = new Date(baseBucket + 16 * 60_000);
    const tDoomed1 = new Date(baseBucket + 14 * 60_000 + 5_000);
    const tDoomed2 = new Date(baseBucket + 16 * 60_000 + 5_000);

    const retriedTrace = randomUUID();
    const doomedTrace = randomUUID();
    const threadId = randomUUID();
    const subId = randomUUID();

    // Insert only the failed attempt first and build board -> counts as 1 failed request.
    const failedFirst = ev({
      apiKey: KEY_ALICE,
      at: tFail,
      sessionId: threadId,
      requestId: retriedTrace,
      failedStatus: 502,
    });
    await insertEvents(db.sql, [failedFirst]);

    resetBoardCaches(db.sql);
    const b1 = await buildBoard(db.sql, TZ_HALF_HOUR, "7d", 1);
    assertBoard(JSON.parse(JSON.stringify(b1)));
    expect(b1.totals.requests).toBe(1);
    expect(b1.totals.failedRequests).toBe(1);

    // Now insert the succeeded retry in the NEXT 15-min bucket, plus a permanently failed trace spanning two buckets,
    // plus a subagent event.
    const retryOk = ev({
      apiKey: KEY_ALICE,
      at: tRetryOk,
      sessionId: threadId,
      requestId: retriedTrace,
      latencyMs: 4200,
      usage: { input: 1000, cacheRead: 2000, cacheWrite: 0, answer: 500, reasoning: 0 },
    });
    const doomed1 = ev({
      apiKey: KEY_ALICE,
      at: tDoomed1,
      sessionId: threadId,
      requestId: doomedTrace,
      failedStatus: 500,
    });
    const doomed2 = ev({
      apiKey: KEY_ALICE,
      at: tDoomed2,
      sessionId: threadId,
      requestId: doomedTrace,
      failedStatus: 500,
    });
    const subEv = ev({
      apiKey: KEY_ALICE,
      at: new Date(baseBucket + 17 * 60_000),
      sessionId: subId,
      parentSessionId: threadId,
      latencyMs: 1200,
      usage: { input: 500, cacheRead: 0, cacheWrite: 0, answer: 200, reasoning: 0 },
    });
    await insertEvents(db.sql, [retryOk, doomed1, doomed2, subEv]);

    // Give them subscription costs via direct SQL UPDATE to exercise the update trigger.
    await db.sql`
      update events
      set sub_cost_usd = case when not failed then 1.25 else null end,
          quota_weeks = case when not failed then 0.01 else null end
    `;

    resetBoardCaches(db.sql);
    const b2 = await buildBoard(db.sql, TZ_HALF_HOUR, "7d", 1);
    assertBoard(JSON.parse(JSON.stringify(b2)));
    // Requests: retryOk (1) + subEv (1) + doomedTrace (1 failed across 2 buckets) = 3 requests, 1 failed.
    expect(b2.totals.requests).toBe(3);
    expect(b2.totals.failedRequests).toBe(1);
    expect(b2.totals.threads).toBe(1);
    expect(b2.totals.subagents).toBe(1);
    expect(b2.totals.tokens.total).toBe(4200);
    expect(b2.totals.costUsd).toBeCloseTo(2.5, 6);
    expect(b2.records.find((r) => r.id === "slowest-request")?.value).toBe("4.2s");
    expect(b2.records.find((r) => r.id === "biggest-thread")?.detail).toContain("3 requests");

    // Verify PersonDetail matches identically for Asia/Kolkata.
    const detail = await buildPersonDetail(db.sql, TZ_HALF_HOUR, "alice", "all", 1);
    expect(detail).not.toBeNull();
    assertPersonDetail(JSON.parse(JSON.stringify(detail)));
    expect(detail!.summary.requests).toBe(3);
    expect(detail!.summary.failedRequests).toBe(1);
    expect(detail!.summary.threads).toBe(1);
    expect(detail!.summary.subagents).toBe(1);
    expect(detail!.summary.costUsd).toBeCloseTo(2.5, 6);

    // Direct SQL DELETE of the doomed trace must clear it from failed_traces & rollups.
    await db.sql`delete from events where trace_id = ${doomedTrace}`;
    await ensureRollupsFresh(db.sql);
    const remainingFailed = await db.sql<{ trace_id: string }[]>`
      select trace_id from events_failed_traces where trace_id = ${doomedTrace}
    `;
    expect(remainingFailed.length).toBe(0);

    resetBoardCaches(db.sql);
    const b3 = await buildBoard(db.sql, TZ_HALF_HOUR, "7d", 1);
    expect(b3.totals.requests).toBe(2);
    expect(b3.totals.failedRequests).toBe(0);
  });

  test("upgrading historical Helium usage combines both reports and keeps each variant's price", async () => {
    await db.sql`truncate events restart identity cascade`;
    await db.sql`
      insert into model_price_overrides (model, input_cost_per_token, output_cost_per_token)
      values ('gemini-helium-high', 0.003, 0), ('gemini-helium-low', 0.001, 0)`;
    const at = new Date(Date.now() - 3_600_000);
    const legacy = ["gemini-helium-high", "gemini-helium-low"].map((model) => ({
      ...ev({
        kind: "gemini",
        apiKey: KEY_ALICE,
        at,
        model,
        usage: { input: 1000, cacheRead: 0, cacheWrite: 0, answer: 0, reasoning: 0 },
      }),
      provider: "antigravity",
      requested_model: model,
    }));
    await insertEvents(db.sql, [
      ...legacy,
      { ...ev({ apiKey: KEY_ALICE, at, model: "gemini-helium-low", failedStatus: 500 }), provider: "antigravity" },
    ]);
    resetBoardCaches(db.sql);
    const before = await buildBoard(db.sql, "UTC", "all", 1);
    expect(before.models).toHaveLength(2);

    await db.sql.unsafe(await Bun.file(`${import.meta.dir}/../migrations/016_gemini_thinking_levels.sql`).text());
    resetBoardCaches(db.sql);
    const board = await buildBoard(db.sql, "UTC", "all", 1);
    const detail = await buildPersonDetail(db.sql, "UTC", "alice", "all", 1);
    for (const report of [board, detail!]) {
      expect(report.models).toHaveLength(1);
      expect(report.models[0]).toMatchObject({
        model: "gemini-helium",
        displayName: "Gemini Helium",
        requests: 3,
        tokens: { total: 2000 },
        listCostUsd: 4,
      });
    }
    expect(detail!.models[0]!.failedRequests).toBe(1);
    expect(board.people.find((p) => p.id === "alice")!.topModel).toBe("Gemini Helium");
  });

  test("events_source_buckets and rollup-backed admin/key stats match raw events across insert, update, delete, and truncate", async () => {
    await db.sql`truncate events restart identity cascade`;
    await ensureRollupsFresh(db.sql);
    expect(await db.sql`select 1 from events_source_buckets`).toHaveLength(0);

    const KEY_ALICE_OLD = "sk-rollup-alice-revoked";
    const KEY_UNASSIGNED = "sk-rollup-unassigned";
    await db.sql`
      insert into api_keys (key_hash, person_id, revoked_at)
      values (${hashApiKey(KEY_ALICE_OLD)}, 'alice', now())
      on conflict (key_hash) do nothing
    `;

    const t1 = new Date("2026-12-10T10:05:00.000Z");
    const t2 = new Date("2026-12-10T10:20:00.000Z");
    const t3 = new Date("2026-12-10T10:35:00.000Z");
    const e1 = ev({
      apiKey: KEY_ALICE,
      at: t1,
      source: "acct-1@example.com",
      usage: { input: 1000, cacheRead: 2000, cacheWrite: 500, answer: 400, reasoning: 100 },
    });
    const e2 = ev({
      apiKey: KEY_ALICE_OLD,
      at: t2,
      source: "acct-1@example.com",
      speed: "fast",
      usage: { input: 2000, cacheRead: 0, cacheWrite: 0, answer: 300, reasoning: 0 },
    });
    const e3 = ev({
      apiKey: KEY_UNASSIGNED,
      at: t3,
      source: "acct-2@example.com",
      model: "unpriced-model",
      usage: { input: 500, cacheRead: 0, cacheWrite: 0, answer: 200, reasoning: 0 },
    });
    await insertEvents(db.sql, [e1, e2, e3]);

    // Update sub_cost_usd & quota_weeks via direct SQL to exercise the update trigger on events_source_buckets.
    await db.sql`
      update events
      set sub_cost_usd = case when event_id = ${e1.event_id} then 1.5 when event_id = ${e2.event_id} then 2.25 else null end,
          quota_weeks = case when event_id = ${e1.event_id} then 0.02 when event_id = ${e2.event_id} then 0.03 else null end
    `;

    // Compare listSubscriptions() (backed by events_source_buckets) against raw events_v.
    const subs = await listSubscriptions(db.sql, Date.parse("2026-12-10T12:00:00.000Z"));
    const rawAgg = await db.sql<
      {
        provider: string;
        source: string;
        events: number;
        quota_weeks: number;
        sub_cost_usd: number | null;
        api_cost_usd: number | null;
      }[]
    >`
      select lower(provider) as provider, source,
             count(*)::int as events,
             coalesce(sum(quota_weeks), 0)::float8 as quota_weeks,
             sum(sub_cost_usd)::float8 as sub_cost_usd,
             sum(api_cost_usd)::float8 as api_cost_usd
      from events_v
      where source is not null
      group by 1, 2
      order by 1, 2`;
    expect(subs.map((s) => ({ provider: s.provider, source: s.source, events: s.events }))).toEqual(
      rawAgg.map((r) => ({ provider: r.provider, source: r.source, events: Number(r.events) })),
    );
    for (let i = 0; i < rawAgg.length; i++) {
      expect(subs[i]!.quotaWeeks).toBeCloseTo(Number(rawAgg[i]!.quota_weeks), 9);
      if (rawAgg[i]!.sub_cost_usd === null) expect(subs[i]!.subCostUsd).toBeNull();
      else expect(subs[i]!.subCostUsd!).toBeCloseTo(Number(rawAgg[i]!.sub_cost_usd), 9);
      if (rawAgg[i]!.api_cost_usd === null) expect(subs[i]!.apiCostUsd).toBeNull();
      else expect(subs[i]!.apiCostUsd!).toBeCloseTo(Number(rawAgg[i]!.api_cost_usd), 9);
    }

    // Verify listKeys, revocableKeys, and buildAdminState person stats match raw events (including revoked keys).
    const listing = await listKeys(db.sql, null);
    expect(listing.keys.find((k) => k.keyHash === hashApiKey(KEY_ALICE))?.events).toBe(1);
    expect(listing.keys.find((k) => k.keyHash === hashApiKey(KEY_ALICE_OLD))?.events).toBe(1);
    expect(listing.keys.find((k) => k.keyHash === hashApiKey(KEY_UNASSIGNED))?.events).toBe(1);

    const revocable = await revocableKeys(db.sql, "alice");
    expect(revocable.keys).toHaveLength(1);
    expect(revocable.keys[0]!.events).toBe(1);
    expect(revocable.keys[0]!.lastSeenAt?.toISOString()).toBe(t1.toISOString());

    const adminState = await buildAdminState(db.sql, null, "UTC", null);
    const alice = adminState.people.find((p) => p.id === "alice");
    expect(alice?.events).toBe(2);
    expect(alice?.lastSeenAt).toBe(t2.toISOString());
    const bob = adminState.people.find((p) => p.id === "bob");
    expect(bob?.events).toBe(0);
    expect(bob?.lastSeenAt).toBeNull();

    // Direct SQL DELETE updates events_source_buckets and person stats.
    await db.sql`delete from events where event_id = ${e2.event_id}`;
    const afterDelete = await buildAdminState(db.sql, null, "UTC", null);
    expect(afterDelete.subscriptions.find((s) => s.source === "acct-1@example.com")?.events).toBe(1);
    expect(afterDelete.subscriptions.find((s) => s.source === "acct-1@example.com")?.subCostUsd).toBeCloseTo(1.5, 9);
    expect(afterDelete.people.find((p) => p.id === "alice")?.events).toBe(1);
    expect(afterDelete.people.find((p) => p.id === "alice")?.lastSeenAt).toBe(t1.toISOString());

    // TRUNCATE clears events_source_buckets via trigger.
    await db.sql`truncate events restart identity cascade`;
    await ensureRollupsFresh(db.sql);
    expect(await db.sql`select 1 from events_source_buckets`).toHaveLength(0);
  });
});
