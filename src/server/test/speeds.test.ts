import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { buildBoard } from "../board.ts";
import { hashApiKey, insertEvents, normalizeRecord } from "../ingest.ts";
import { buildPersonDetail } from "../person.ts";
import { usageRecord, type SyntheticRecord } from "../synthetic.ts";
import { assertBoard, assertPersonDetail } from "./contract.ts";
import { createTestDb, SETUP_TIMEOUT } from "./pg.ts";

const turns = [
  { service_tier: "default", response_service_tier: " PRIORITY " },
  {
    service_tier: "ultrafast",
    effective_service_tier: "fast",
    response_service_tier: "default",
    upstream_service_tier: "priority",
  },
  { service_tier: "auto", upstream_service_tier: "ULTRAFAST" },
  { service_tier: "default", effective_service_tier: "priority" },
  { service_tier: " Fast " },
  { service_tier: "priority", speed: " ULTRA-FAST " },
  { service_tier: "auto" },
  { service_tier: "flex" },
  { service_tier: "future-tier" },
  { service_tier: "", response_service_tier: false },
  { request_service_tier: "priority" },
  { service_tier: "priority", response_service_tier: "unknown" },
];
const expected = [
  "fast",
  "standard",
  "ultrafast",
  "fast",
  "fast",
  "ultrafast",
  "auto",
  "flex",
  "other",
  null,
  "fast",
  "unknown",
];

describe("Codex service tiers", () => {
  test("prefers reported tiers, keeps request intent and does not guess from model names or reasoning", () => {
    const rows = turns.map(
      (fields) => normalizeRecord({ model: "gpt-6.2-astra(high)", provider: "Codex", ...fields })!,
    );
    expect(rows.map((r) => r.speed)).toEqual(expected);
    expect(rows[1]).toMatchObject({
      service_tier: "ultrafast",
      effective_service_tier: "fast",
      response_service_tier: "default",
      upstream_service_tier: "priority",
      speed: "standard",
    });
    expect(rows[0]!.raw.response_service_tier).toBe(" PRIORITY ");
    expect(normalizeRecord({ model: "claude", provider: "claude", service_tier: "priority" })!.speed).toBeNull();
    expect(
      normalizeRecord({ model: "claude", provider: "claude", speed: "FAST", response_service_tier: "default" })!.speed,
    ).toBe("fast");
  });

  test(
    "upgrading existing events recovers the same speeds as new ingestion and refreshes old summaries",
    async () => {
      const dir = `${import.meta.dir}/../migrations`;
      const db = await createTestDb("old_speeds", async (sql) => {
        for (const file of (await readdir(dir)).sort()) {
          if (file.endsWith(".sql") && file < "013") await sql.unsafe(await Bun.file(`${dir}/${file}`).text());
        }
      });
      try {
        const legacy = turns.map((raw, i) => ({
          event_id: String(100 + i),
          ts: new Date(Date.now() - i * 86400000).toISOString(),
          trace_id: "connection",
          model: "astra",
          requested_model: "astra",
          alias: "astra",
          provider: "codex",
          service_tier: raw.service_tier?.trim() || null,
          speed: raw.speed ?? null,
          raw,
          input_tokens: 10,
        }));
        await db.sql`insert into events ${db.sql(legacy)}`;
        await db.sql`delete from events_dirty_bucket_log`;
        await db.sql.unsafe(await Bun.file(`${dir}/013_codex_speed.sql`).text());
        await db.sql.unsafe(await Bun.file(`${dir}/014_codex_tiers.sql`).text());
        const rows = await db.sql<
          { speed: string | null }[]
        >`select speed, service_tier, effective_service_tier, response_service_tier, upstream_service_tier from events_v order by event_id`;
        expect(rows.map((r) => r.speed)).toEqual(expected);
        expect(rows[1]).toMatchObject({
          service_tier: "ultrafast",
          effective_service_tier: "fast",
          response_service_tier: "default",
          upstream_service_tier: "priority",
        });
        const board = await buildBoard(db.sql, "UTC", "all", 0);
        const stats = board.models[0]!.codexSpeeds;
        expect(stats.filter((s) => s.speed === "fast").reduce((sum, s) => sum + s.requests, 0)).toBe(4);
        expect(stats.filter((s) => s.speed === "unknown").reduce((sum, s) => sum + s.requests, 0)).toBe(2);
        expect(stats.find((s) => s.requested === "ultrafast")).toMatchObject({
          forwarded: "fast",
          reported: "standard",
          speed: "standard",
          tokens: 10,
          confirmed: 1,
        });
      } finally {
        await db.close();
      }
    },
    SETUP_TIMEOUT,
  );

  test(
    "refreshes clean historical buckets when Fast and Auto both received Standard",
    async () => {
      const dir = `${import.meta.dir}/../migrations`;
      const db = await createTestDb("tier_upgrade", async (sql) => {
        for (const file of (await readdir(dir)).sort()) {
          if (file.endsWith(".sql") && file < "014") await sql.unsafe(await Bun.file(`${dir}/${file}`).text());
        }
      });
      try {
        const at = new Date(Date.now() - 3600000);
        const events = ["priority", "auto"].map(
          (serviceTier) =>
            normalizeRecord(
              usageRecord({
                kind: "codex",
                model: "astra",
                apiKey: "alice",
                at,
                requestId: "persistent",
                serviceTier,
                effectiveServiceTier: serviceTier === "priority" ? serviceTier : undefined,
                responseServiceTier: "default",
                ttftMs: serviceTier === "priority" ? 200 : 700,
              }),
            )!,
        );
        await insertEvents(db.sql, events);
        await db.sql`delete from events_dirty_bucket_log`;
        await db.sql`insert into events_bucket_rollup (
          bucket_utc, key_hash, provider, model, requested_model, speed,
          is_subagent, has_unclassified, has_sub_cost, has_quota,
          total_events, ok_events, rate_limits, input_tokens, cache_read_tokens, cache_write_tokens,
          cache_write_1h_tokens, output_tokens, reasoning_tokens, unclassified_tokens, total_tokens,
          ttft_sum_ms, ttft_count, max_prompt_tokens, first_ts, last_ts
        ) select events_rollup_bucket_utc(ts), key_hash, provider, model, requested_model, speed,
          false, false, false, false, 2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 900, 2, 0, ts, ts
          from events limit 1`;
        await db.sql.unsafe(await Bun.file(`${dir}/014_codex_tiers.sql`).text());
        const board = await buildBoard(db.sql, "UTC", "all", 0);
        const stats = board.models[0]!.codexSpeeds;
        expect(stats).toHaveLength(2);
        expect(stats.find((s) => s.requested === "fast")).toMatchObject({
          forwarded: "fast",
          reported: "standard",
          speed: "standard",
          requests: 1,
          firstTokenMs: 200,
        });
        expect(stats.find((s) => s.requested === "auto")).toMatchObject({
          forwarded: "unknown",
          reported: "standard",
          requests: 1,
          firstTokenMs: 700,
        });
      } finally {
        await db.close();
      }
    },
    SETUP_TIMEOUT,
  );

  test(
    "counts successful turns per speed within one trace, including retries, date and owner filters, in both cost modes",
    async () => {
      const db = await createTestDb("speeds");
      try {
        const key = "speed-alice";
        await db.sql`insert into people (id, name) values ('alice', 'Alice')`;
        await db.sql`insert into api_keys (key_hash, person_id) values (${hashApiKey(key)}, 'alice')`;
        const turn = (offset: number, opts: Partial<SyntheticRecord>) =>
          normalizeRecord(
            usageRecord({
              kind: "codex",
              model: "plain-model",
              apiKey: key,
              at: new Date(Date.now() - offset),
              requestId: "same-websocket",
              ttftMs: 200,
              usage: { input: 80, cacheRead: 5, cacheWrite: 0, answer: 10, reasoning: 5 },
              ...opts,
            }),
          )!;
        const events = [
          turn(1000, { serviceTier: "ultrafast", effectiveServiceTier: "priority", responseServiceTier: "default" }),
          turn(2000, { serviceTier: "priority", responseServiceTier: "priority", ttftMs: 500 }),
          turn(3000, { serviceTier: "priority", failedStatus: 429 }),
          turn(4000, { serviceTier: "fast", ttftMs: 0 }),
          turn(5000, { serviceTier: "auto", upstreamServiceTier: "ultrafast" }),
          turn(6000, { apiKey: "other", responseServiceTier: "ultrafast" }),
          turn(7000, { kind: "claude", speed: "fast" }),
          turn(90 * 86400000, { serviceTier: "fast" }),
        ];
        expect(await insertEvents(db.sql, events)).toBe(events.length);
        expect(await insertEvents(db.sql, events)).toBe(0);
        const stored =
          await db.sql`select service_tier, effective_service_tier, response_service_tier, speed from events where event_id = ${events[0]!.event_id}`;
        expect(stored[0]).toMatchObject({
          service_tier: "ultrafast",
          effective_service_tier: "priority",
          response_service_tier: "default",
          speed: "standard",
        });
        for (const mode of ["list", "subscription"] as const) {
          if (mode === "subscription") await db.sql`update events set sub_cost_usd = 1 where not failed`;
          const board = await buildBoard(db.sql, "UTC", "7d", 1);
          assertBoard(board);
          expect(board.costMode).toBe(mode);
          const stats = board.models[0]!.codexSpeeds;
          expect(stats).toHaveLength(5);
          expect(stats.find((s) => s.reported === "fast")).toEqual({
            speed: "fast",
            requested: "fast",
            forwarded: "unknown",
            reported: "fast",
            requests: 1,
            tokens: 100,
            confirmed: 1,
            timedRequests: 1,
            firstTokenMs: 500,
          });
          expect(stats.find((s) => s.speed === "fast" && s.reported === "unknown")).toMatchObject({
            requested: "fast",
            requests: 1,
            tokens: 100,
            confirmed: 0,
            timedRequests: 0,
          });
          expect(stats.filter((s) => s.reported === "ultrafast")).toHaveLength(2);
          expect(board.recent[0]?.codex).toEqual({
            speed: "standard",
            requested: "ultrafast",
            effective: "priority",
            reported: "default",
          });
          expect(board.recent[2]).toMatchObject({ failed: true, codex: { speed: "fast", reported: null } });
          expect(board.recent[6]?.codex).toBeNull();
          const person = await buildPersonDetail(db.sql, "UTC", "alice", "all", 1, ["codex"]);
          assertPersonDetail(person);
          expect(person.recent[0]?.codex).toEqual(board.recent[0]?.codex);
          expect(person.models[0]?.codexSpeeds.find((s) => s.speed === "ultrafast")?.requests).toBe(1);
          expect(
            person.models[0]!.codexSpeeds.filter((s) => s.requested === "fast").reduce((sum, s) => sum + s.requests, 0),
          ).toBe(3);
        }
        const claude = await buildBoard(db.sql, "UTC", "all", 1, ["claude"]);
        expect(claude.models[0]?.codexSpeeds).toEqual([]);
      } finally {
        await db.close();
      }
    },
    SETUP_TIMEOUT,
  );
});
