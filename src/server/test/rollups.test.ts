import { afterAll, beforeAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { buildBoard, resetBoardCaches } from "../board.ts";
import { hashApiKey, insertEvents, normalizeRecord, type EventRow } from "../ingest.ts";
import { buildPersonDetail } from "../person.ts";
import { refreshPrices } from "../prices.ts";
import { ensureRollupsFresh, mergeBucketRanges, ROLLUP_BUCKET_MS } from "../rollups.ts";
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
    const merged = mergeBucketRanges([
      t0,
      t0 + ROLLUP_BUCKET_MS,
      t0 + 2 * ROLLUP_BUCKET_MS,
      t0 + 5 * ROLLUP_BUCKET_MS,
    ]);
    expect(merged.starts).toEqual([
      "2026-12-10T10:00:00.000Z",
      "2026-12-10T11:15:00.000Z",
    ]);
    expect(merged.ends).toEqual([
      "2026-12-10T10:45:00.000Z",
      "2026-12-10T11:30:00.000Z",
    ]);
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
});
