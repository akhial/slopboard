import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { setMeta } from "../db.ts";
import { schedulePriceRefresh } from "../prices.ts";
import { createTestDb, SETUP_TIMEOUT, type TestDb } from "./pg.ts";

setDefaultTimeout(30_000);

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb("prices");
}, SETUP_TIMEOUT);

afterAll(async () => {
  await db?.close();
});

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(20);
  }
  throw new Error("timed out waiting for condition");
}

describe("model_pricing fallbacks", () => {
  test("resolves claude-opus-5-6 variants while preserving exact and manual precedence", async () => {
    await db.sql`truncate models, model_prices, model_price_overrides restart identity cascade`;
    await db.sql`
      insert into model_prices (
        id, provider, mode, input_cost_per_token, output_cost_per_token,
        cache_read_input_token_cost, cache_creation_input_token_cost, raw
      )
      values
        ('claude-opus-5-6', 'anthropic', 'chat', 4e-6, 20e-6, 0.2e-6, 5e-6, '{}'::jsonb),
        ('claude-opus-4-6', 'anthropic', 'chat', 5e-6, 25e-6, 0.5e-6, 6.25e-6, '{}'::jsonb),
        ('claude-opus-4-6-20260205', 'anthropic', 'chat', 6e-6, 30e-6, 0.6e-6, 7.5e-6, '{}'::jsonb),
        ('gemini/gemini-4-neon', 'gemini', 'chat', 3e-6, 15e-6, 0.15e-6, 3e-6, '{}'::jsonb)
    `;

    const cases = [
      { model: "claude-opus-5-6", provider: "claude", id: "claude-opus-5-6", source: "exact", input: 4e-6 },
      { model: "claude-opus-5-6(high)", provider: "claude", id: "claude-opus-5-6", source: "exact", input: 4e-6 },
      { model: "claude-opus-5-6[1m]", provider: "claude", id: "claude-opus-5-6", source: "exact", input: 4e-6 },
      { model: "claude-opus-5-6[1m](high)", provider: "claude", id: "claude-opus-5-6", source: "exact", input: 4e-6 },
      { model: "claude-opus-5-6-20261221", provider: "claude", id: "claude-opus-5-6", source: "exact", input: 4e-6 },
      { model: "claude-opus-5-6@20261221", provider: "claude", id: "claude-opus-5-6", source: "exact", input: 4e-6 },
      { model: "claude-opus-5-6-2026-12-21", provider: "claude", id: "claude-opus-5-6", source: "exact", input: 4e-6 },
      {
        model: "claude-opus-5-6-20261221[1m]",
        provider: "claude",
        id: "claude-opus-5-6",
        source: "exact",
        input: 4e-6,
      },
      { model: "claude-opus-5-6-thinking", provider: "claude", id: "claude-opus-5-6", source: "exact", input: 4e-6 },
      { model: "anthropic/claude-opus-5-6", provider: "claude", id: "claude-opus-5-6", source: "exact", input: 4e-6 },
      { model: "claude/claude-opus-5-6", provider: "claude", id: "claude-opus-5-6", source: "exact", input: 4e-6 },
      { model: "claude-opus-5.6", provider: "claude", id: "claude-opus-5-6", source: "exact", input: 4e-6 },
      { model: "claude-opus-5.6[1m]", provider: "claude", id: "claude-opus-5-6", source: "exact", input: 4e-6 },
      {
        model: "claude-opus-4-6-20260205",
        provider: "claude",
        id: "claude-opus-4-6-20260205",
        source: "exact",
        input: 6e-6,
      },
      {
        model: "claude-opus-4-6-20260205[1m]",
        provider: "claude",
        id: "claude-opus-4-6-20260205",
        source: "exact",
        input: 6e-6,
      },
      {
        model: "gemini-4-neon-high",
        provider: "antigravity",
        id: "gemini/gemini-4-neon",
        source: "provider-prefix",
        input: 3e-6,
      },
      { model: "unlisted-model", provider: "claude", id: null, source: null, input: null },
    ];

    for (const c of cases) {
      await db.sql`insert into models (model, provider) values (${c.model}, ${c.provider})`;
    }

    const rows = await db.sql<
      { model: string; price_source: string | null; litellm_id: string | null; input_cost: number | null }[]
    >`select model, price_source, litellm_id, input_cost from model_pricing`;
    const byModel = new Map(rows.map((r) => [r.model, r]));

    for (const c of cases) {
      const got = byModel.get(c.model);
      expect(got).toBeDefined();
      expect(got!.litellm_id).toBe(c.id);
      expect(got!.price_source).toBe(c.source);
      if (c.input === null) expect(got!.input_cost).toBeNull();
      else expect(got!.input_cost!).toBeCloseTo(c.input, 12);
    }
  });
});

describe("schedulePriceRefresh", () => {
  test("retries early when an unpriced model exists and ignores unknown-only gaps", async () => {
    await db.sql`truncate models, model_prices, model_price_overrides, meta restart identity cascade`;

    let hits = 0;
    let payload: Record<string, unknown> = {
      "claude-opus-5-5": {
        litellm_provider: "anthropic",
        mode: "chat",
        input_cost_per_token: 4e-6,
        output_cost_per_token: 20e-6,
      },
    };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        hits++;
        return Response.json(payload);
      },
    });

    try {
      // Seed an existing priced model plus "unknown", with a 2h-old refresh under a 24h schedule.
      await db.sql`
        insert into model_prices (id, provider, mode, input_cost_per_token, output_cost_per_token, raw)
        values ('claude-opus-5-5', 'anthropic', 'chat', 4e-6, 20e-6, '{}'::jsonb)`;
      await db.sql`insert into models (model, provider) values ('claude-opus-5-5', 'claude'), ('unknown', 'claude')`;
      await setMeta(db.sql, "prices.refreshed_at", new Date(Date.now() - 2 * 3_600_000).toISOString());

      const changedCalls: { models: number; changed: number }[] = [];
      const handle = schedulePriceRefresh(db.sql, server.url.href, 24, {
        unpricedEveryHours: 1,
        checkIntervalMs: 60_000,
        nudgeCooldownMs: 0,
        log: () => {},
        onChanged: (res) => changedCalls.push(res),
      });

      // Give the startup check a moment: no real unpriced model, so no LiteLLM fetch.
      await Bun.sleep(150);
      expect(hits).toBe(0);

      // Now claude-opus-5-6 arrives and LiteLLM has published its prices.
      payload = {
        ...payload,
        "claude-opus-5-6": {
          litellm_provider: "anthropic",
          mode: "chat",
          input_cost_per_token: 4e-6,
          output_cost_per_token: 20e-6,
          cache_read_input_token_cost: 2e-7,
          cache_creation_input_token_cost: 5e-6,
        },
      };
      await db.sql`insert into models (model, provider) values ('claude-opus-5-6', 'claude')`;
      handle.nudge();

      await waitFor(() => hits === 1 && changedCalls.length === 1);
      const [opus] = await db.sql<{ price_source: string | null; input_cost: number | null }[]>`
        select price_source, input_cost from model_pricing where model = 'claude-opus-5-6'`;
      expect(opus?.price_source).toBe("exact");
      expect(opus?.input_cost).toBeCloseTo(4e-6, 12);

      // Another unpriced model arriving immediately after refresh respects unpricedEveryHours (no spam).
      await db.sql`insert into models (model, provider) values ('brand-new-unlisted', 'claude')`;
      handle.nudge();
      await Bun.sleep(150);
      expect(hits).toBe(1);

      handle.stop();
    } finally {
      await server.stop(true);
    }
  });
});
