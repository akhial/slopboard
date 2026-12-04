import { afterAll, beforeAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { buildBoard, resetBoardCaches } from "../board.ts";
import { hashApiKey, insertEvents, normalizeRecord, type EventRow } from "../ingest.ts";
import { buildPersonDetail, isPersonId, parseMonthParam, PersonCache } from "../person.ts";
import { refreshPrices } from "../prices.ts";
import { usageRecord, type SyntheticRecord } from "../synthetic.ts";
import { mockBoard, mockPersonDetail } from "../../web/mock.ts";
import { assertBoard, assertPersonDetail } from "./contract.ts";
import { createTestDb, SETUP_TIMEOUT, type TestDb } from "./pg.ts";

setDefaultTimeout(30_000);

// Asia/Tokyo (+09:00): 2026-11-30T16:00:00Z is already 2026-12-01 01:00 JST!
const TZ = "Asia/Tokyo";
const KEY_ALICE = "sk-person-alice";
const KEY_BOB = "sk-person-bob";
const KEY_SHARED = "sk-person-shared";

let db: TestDb;
let prices: ReturnType<typeof Bun.serve>;

function row(o: Partial<SyntheticRecord> & Pick<SyntheticRecord, "apiKey" | "at">): EventRow {
  return normalizeRecord(usageRecord({ kind: "claude", model: "priced-model", ...o }))!;
}

beforeAll(async () => {
  db = await createTestDb("person");
  prices = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(Bun.file(`${import.meta.dir}/fixtures/prices.json`)),
  });
  await refreshPrices(db.sql, prices.url.href);
  await db.sql`insert into people (id, name) values ('alice', 'Alice'), ('bob', 'Bob'), ('idle', 'Idle Person')`;
  await db.sql`
    insert into api_keys (key_hash, person_id)
    values (${hashApiKey(KEY_ALICE)}, 'alice'), (${hashApiKey(KEY_BOB)}, 'bob')
  `;

  const sNov = randomUUID();
  const sDec = randomUUID();
  const sDecSub = randomUUID();
  const sBob = randomUUID();

  // Pick dates anchored to the real current month and previous month in Asia/Tokyo so
  // daily series and current-month detection work deterministically whenever tests run.
  const nowParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const y = Number(nowParts.find((p) => p.type === "year")!.value);
  const m = Number(nowParts.find((p) => p.type === "month")!.value);
  // First day of current month in JST at 01:00 JST (= previous UTC day 16:00Z!)
  const curMonthStartJst = new Date(Date.UTC(y, m - 1, 1, 1 - 9, 0, 0));
  // Previous month 15th at 12:00 JST (= 03:00Z)
  const prevY = m === 1 ? y - 1 : y;
  const prevM = m === 1 ? 12 : m - 1;
  const prevMonthMidJst = new Date(Date.UTC(prevY, prevM - 1, 15, 12 - 9, 0, 0));
  const prevMonthNextDayJst = new Date(Date.UTC(prevY, prevM - 1, 16, 14 - 9, 0, 0));

  await insertEvents(db.sql, [
    // Alice in current month (at 01:00 JST on the 1st — crosses UTC month boundary!)
    row({
      apiKey: KEY_ALICE,
      at: curMonthStartJst,
      sessionId: sDec,
      usage: { input: 1000, cacheRead: 9000, cacheWrite: 500, answer: 500, reasoning: 100 },
    }),
    // Alice subagent in current month on Codex
    row({
      apiKey: KEY_ALICE,
      kind: "codex",
      model: "priced-model",
      at: new Date(curMonthStartJst.getTime() + 60_000),
      sessionId: sDecSub,
      parentSessionId: sDec,
      usage: { input: 2000, cacheRead: 0, cacheWrite: 0, answer: 1000, reasoning: 200 },
    }),
    // Alice in previous month across two days, two models (one unpriced)
    row({
      apiKey: KEY_ALICE,
      at: prevMonthMidJst,
      sessionId: sNov,
      usage: { input: 4000, cacheRead: 6000, cacheWrite: 0, answer: 2000, reasoning: 0 },
    }),
    row({
      apiKey: KEY_ALICE,
      at: prevMonthNextDayJst,
      model: "mystery-unpriced",
      sessionId: sNov,
      usage: { input: 500, cacheRead: 0, cacheWrite: 0, answer: 500, reasoning: 0 },
    }),
    // Bob in previous month
    row({
      apiKey: KEY_BOB,
      at: prevMonthMidJst,
      sessionId: sBob,
      usage: { input: 3000, cacheRead: 1000, cacheWrite: 0, answer: 1000, reasoning: 0 },
    }),
    // Shared key in current month
    row({
      apiKey: KEY_SHARED,
      at: new Date(curMonthStartJst.getTime() + 120_000),
      usage: { input: 1000, cacheRead: 0, cacheWrite: 0, answer: 500, reasoning: 0 },
    }),
  ]);

  // Attach real subscription spend to priced-model events so costMode === "subscription".
  await db.sql`
    update events
    set sub_cost_usd = case
      when model = 'mystery-unpriced' then null
      when provider = 'codex' then 1.5
      else 4.0
    end,
    quota_weeks = case when model = 'mystery-unpriced' then null else 0.05 end
  `;
}, SETUP_TIMEOUT);

afterAll(async () => {
  await prices.stop(true);
  await db.close();
});

describe("person detail & monthly spend", () => {
  test("validators accept clean slugs/months and reject invalid inputs", () => {
    expect(isPersonId("alice")).toBe(true);
    expect(isPersonId("shared")).toBe(true);
    expect(isPersonId("ada-lovelace")).toBe(true);
    expect(isPersonId("../etc")).toBe(false);
    expect(isPersonId("Alice")).toBe(false);

    expect(parseMonthParam(null)).toEqual({ ok: true, month: null });
    expect(parseMonthParam("")).toEqual({ ok: true, month: null });
    expect(parseMonthParam("all")).toEqual({ ok: true, month: "all" });
    expect(parseMonthParam("2026-12")).toEqual({ ok: true, month: "2026-12" });
    expect(parseMonthParam("2026-13").ok).toBe(false);
    expect(parseMonthParam("2026-00").ok).toBe(false);
    expect(parseMonthParam("0000-01").ok).toBe(false);
    expect(parseMonthParam("last-month").ok).toBe(false);
  });

  test("Board.monthlySpend aggregates per-user real spend across months in board timezone", async () => {
    resetBoardCaches(db.sql);
    const b = await buildBoard(db.sql, TZ, "7d", 5, null);
    assertBoard(JSON.parse(JSON.stringify(b)));

    expect(b.costMode).toBe("subscription");
    expect(b.monthlySpend.length).toBe(2);

    const [cur, prev] = b.monthlySpend;
    // Current month: Alice had $4.0 (claude) + $1.5 (codex) = $5.5, Shared had $4.0
    expect(cur!.costUsd).toBeCloseTo(9.5, 6);
    expect(cur!.people.map((p) => p.personId)).toEqual(["alice", "shared"]);
    expect(cur!.people[0]!.costUsd).toBeCloseTo(5.5, 6);
    expect(cur!.people[0]!.tokens).toBe(14_300);
    expect(cur!.people[1]!.costUsd).toBeCloseTo(4.0, 6);

    // Previous month: Alice ($4.0) and Bob ($4.0)
    expect(prev!.costUsd).toBeCloseTo(8.0, 6);
    expect(prev!.people.map((p) => p.personId)).toEqual(["alice", "bob"]);

    // Provider filter narrows monthlySpend to codex only
    resetBoardCaches(db.sql);
    const codexBoard = await buildBoard(db.sql, TZ, "7d", 5, ["codex"]);
    assertBoard(JSON.parse(JSON.stringify(codexBoard)));
    expect(codexBoard.monthlySpend.length).toBe(1);
    expect(codexBoard.monthlySpend[0]!.costUsd).toBeCloseTo(1.5, 6);
    expect(codexBoard.monthlySpend[0]!.people.map((p) => p.personId)).toEqual(["alice"]);
  });

  test("buildPersonDetail returns monthly history, daily cost/tokens, models, and providers", async () => {
    const curDetail = await buildPersonDetail(db.sql, TZ, "alice", null, 3, null);
    expect(curDetail).not.toBeNull();
    assertPersonDetail(JSON.parse(JSON.stringify(curDetail)));

    expect(curDetail!.costMode).toBe("subscription");
    expect(curDetail!.person.id).toBe("alice");
    expect(curDetail!.person.name).toBe("Alice");
    expect(curDetail!.availableMonths.length).toBe(2);
    expect(curDetail!.month).toBe(curDetail!.availableMonths[0]!);

    // Current month summary for Alice: 2 requests (claude + codex subagent), 14,300 tokens, $5.50 real spend
    expect(curDetail!.summary.requests).toBe(2);
    expect(curDetail!.summary.tokens.total).toBe(14_300);
    expect(curDetail!.summary.costUsd).toBeCloseTo(5.5, 6);
    expect(curDetail!.summary.threads).toBe(1);
    expect(curDetail!.summary.subagents).toBe(1);
    expect(curDetail!.summary.activeDays).toBe(1);
    expect(curDetail!.summary.teamCostUsd).toBeCloseTo(9.5, 6);

    // Monthly history lists both months for Alice
    expect(curDetail!.months.length).toBe(2);
    expect(curDetail!.months[0]!.costUsd).toBeCloseTo(5.5, 6);
    expect(curDetail!.months[1]!.costUsd).toBeCloseTo(4.0, 6);
    expect(curDetail!.months[1]!.activeDays).toBe(2);

    // Daily array starts on day 01 of the current month and has day 01's exact spend
    expect(curDetail!.daily[0]!.day).toBe(`${curDetail!.month}-01`);
    expect(curDetail!.daily[0]!.costUsd).toBeCloseTo(5.5, 6);
    expect(curDetail!.daily[0]!.tokens.total).toBe(14_300);

    // Provider breakdown has both claude ($4.0) and codex ($1.5)
    expect(curDetail!.byProvider.map((p) => p.provider)).toEqual(["claude", "codex"]);
    expect(curDetail!.byProvider[0]!.costUsd).toBeCloseTo(4.0, 6);
    expect(curDetail!.byProvider[1]!.costUsd).toBeCloseTo(1.5, 6);
    // priced-model ran across both claude and codex -> labelled mixed
    expect(curDetail!.models[0]!.provider).toBe("mixed");

    // Previous month for Alice includes both priced-model ($4) and unpriced mystery-unpriced (null)
    const prevMonth = curDetail!.availableMonths[1]!;
    const prevDetail = await buildPersonDetail(db.sql, TZ, "alice", prevMonth, 3, null);
    expect(prevDetail).not.toBeNull();
    assertPersonDetail(JSON.parse(JSON.stringify(prevDetail)));
    expect(prevDetail!.models.length).toBe(2);
    expect(prevDetail!.models[0]!.model).toBe("priced-model");
    expect(prevDetail!.models[0]!.costUsd).toBeCloseTo(4.0, 6);
    expect(prevDetail!.models[1]!.model).toBe("mystery-unpriced");
    expect(prevDetail!.models[1]!.priced).toBe(false);
    expect(prevDetail!.models[1]!.costUsd).toBeNull();

    // All-time view aggregates both months
    const allDetail = await buildPersonDetail(db.sql, TZ, "alice", "all", 3, null);
    expect(allDetail).not.toBeNull();
    assertPersonDetail(JSON.parse(JSON.stringify(allDetail)));
    expect(allDetail!.month).toBe("all");
    expect(allDetail!.summary.costUsd).toBeCloseTo(9.5, 6);
    expect(allDetail!.summary.tokens.total).toBe(27_300);

    // Provider filter on Alice
    const codexOnly = await buildPersonDetail(db.sql, TZ, "alice", "all", 3, ["codex"]);
    expect(codexOnly).not.toBeNull();
    assertPersonDetail(JSON.parse(JSON.stringify(codexOnly)));
    expect(codexOnly!.summary.costUsd).toBeCloseTo(1.5, 6);
    expect(codexOnly!.summary.tokens.total).toBe(3_200);
  });

  test("handles shared key, idle registered user, unknown user, and caching", async () => {
    const shared = await buildPersonDetail(db.sql, TZ, "shared", null, 3, null);
    expect(shared).not.toBeNull();
    assertPersonDetail(JSON.parse(JSON.stringify(shared)));
    expect(shared!.person.unassigned).toBe(true);
    expect(shared!.summary.costUsd).toBeCloseTo(4.0, 6);

    const idle = await buildPersonDetail(db.sql, TZ, "idle", null, 3, null);
    expect(idle).not.toBeNull();
    assertPersonDetail(JSON.parse(JSON.stringify(idle)));
    expect(idle!.summary.tokens.total).toBe(0);
    expect(idle!.summary.costUsd).toBe(0);
    expect(idle!.months).toEqual([]);

    const missing = await buildPersonDetail(db.sql, TZ, "nobody", null, 3, null);
    expect(missing).toBeNull();

    let calls = 0;
    const cache = new PersonCache(async (id, month, prov) => {
      calls++;
      return await buildPersonDetail(db.sql, TZ, id, month, 1, prov);
    }, 60_000);
    await cache.get("alice", null, null);
    await cache.get("alice", null, null);
    expect(calls).toBe(1);
  });

  test("mock board and mock person detail satisfy the wire contract", () => {
    const b = mockBoard("7d", "normal");
    assertBoard(JSON.parse(JSON.stringify(b)));
    expect(b.monthlySpend.length).toBeGreaterThanOrEqual(2);

    const p = mockPersonDetail("mira", null, "normal");
    expect(p).not.toBeNull();
    assertPersonDetail(JSON.parse(JSON.stringify(p)));

    const pAll = mockPersonDetail("mira", "all", "normal");
    expect(pAll).not.toBeNull();
    assertPersonDetail(JSON.parse(JSON.stringify(pAll)));

    const pIdle = mockPersonDetail("bram", null, "normal");
    expect(pIdle).not.toBeNull();
    assertPersonDetail(JSON.parse(JSON.stringify(pIdle)));

    expect(mockPersonDetail("ghost-nobody", null, "normal")).toBeNull();
  });

  test("preserves recorded cost on zero-token events and invalidates monthly cache on key reassignment", async () => {
    // 1. Insert a failed zero-token event for Bob in the current month with a recorded sub_cost_usd.
    const nowParts = new Intl.DateTimeFormat("en-CA", {
      timeZone: TZ,
      year: "numeric",
      month: "2-digit",
    }).formatToParts(new Date());
    const y = Number(nowParts.find((p) => p.type === "year")!.value);
    const m = Number(nowParts.find((p) => p.type === "month")!.value);
    const curStartJst = new Date(Date.UTC(y, m - 1, 1, 2 - 9, 0, 0));

    const zeroTokEv = row({
      apiKey: KEY_BOB,
      at: curStartJst,
      failedStatus: 500,
    });
    await insertEvents(db.sql, [zeroTokEv]);
    await db.sql`update events set sub_cost_usd = 2.25 where event_id = ${zeroTokEv.event_id}`;

    const bobCur = await buildPersonDetail(db.sql, TZ, "bob", null, 1, null);
    expect(bobCur).not.toBeNull();
    assertPersonDetail(JSON.parse(JSON.stringify(bobCur)));
    expect(bobCur!.summary.tokens.total).toBe(0);
    expect(bobCur!.summary.costUsd).toBeCloseTo(2.25, 6);
    expect(bobCur!.daily[0]!.costUsd).toBeCloseTo(2.25, 6);
    expect(bobCur!.recent[0]!.costUsd).toBeCloseTo(2.25, 6);

    // 2. Warm slowFacts (including completed past month), then reassign Bob's key to Idle Person without clearing caches.
    const before = await buildBoard(db.sql, TZ, "7d", 1, null);
    const prevBefore = before.monthlySpend[1]!;
    expect(prevBefore.people.find((p) => p.personId === "bob")?.costUsd).toBeCloseTo(4.0, 6);
    expect(prevBefore.people.find((p) => p.personId === "idle")).toBeUndefined();

    await db.sql`update api_keys set person_id = 'idle' where key_hash = ${hashApiKey(KEY_BOB)}`;
    const after = await buildBoard(db.sql, TZ, "7d", 1, null);
    const prevAfter = after.monthlySpend[1]!;
    expect(prevAfter.people.find((p) => p.personId === "idle")?.costUsd).toBeCloseTo(4.0, 6);
    expect(prevAfter.people.find((p) => p.personId === "bob")).toBeUndefined();

    // 3. Recomputing historical sub_cost_usd immediately updates monthlySpend without clearing caches.
    await db.sql`update events set sub_cost_usd = 7.5 where key_hash = ${hashApiKey(KEY_BOB)} and event_id <> ${zeroTokEv.event_id}`;
    const afterCost = await buildBoard(db.sql, TZ, "7d", 1, null);
    expect(afterCost.monthlySpend[1]!.people.find((p) => p.personId === "idle")?.costUsd).toBeCloseTo(7.5, 6);

    // Clean up test mutations so other tests stay isolated.
    await db.sql`update events set sub_cost_usd = 4.0 where key_hash = ${hashApiKey(KEY_BOB)} and event_id <> ${zeroTokEv.event_id}`;
    await db.sql`update api_keys set person_id = 'bob' where key_hash = ${hashApiKey(KEY_BOB)}`;
    await db.sql`delete from events where event_id = ${zeroTokEv.event_id}`;
  });
});
