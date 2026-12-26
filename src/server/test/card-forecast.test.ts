import { expect, spyOn, test } from "bun:test";
import { buildAdminState } from "../admin.ts";
import { createTestDb, SETUP_TIMEOUT } from "./pg.ts";

test(
  "card forecasts apply targets across cards, respect cancellations and bill each UTC cycle once",
  async () => {
    const db = await createTestDb("card_forecast");
    const clock = spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-26T13:00:00Z"));
    try {
      await db.sql`insert into payment_cards (id, brand) values ('grey', 'grey'), ('wise', 'wise')`;
      await db.sql`
      insert into subscriptions (provider, source, monthly_cost_usd, billing_day, payment_card_id, cancelled_at) values
        ('claude', 'one', 200, 30, 'grey', null),
        ('claude', 'two', 100, 10, 'wise', null),
        ('claude', 'ending', 200, 5, 'grey', '2026-12-23'),
        ('codex', 'one', 24.99, 31, 'wise', null),
        ('codex', 'paid-today', 50, 26, null, null),
        ('codex', 'lapsed', 200, 10, 'wise', '2026-11-20')`;
      const { cardForecast } = await buildAdminState(db.sql, null, "UTC", { claude: { min: 2, max: 2 } });
      const months = cardForecast!.months;
      expect(months.map((m) => m.month)).toEqual(["2026-12", "2027-01", "2027-02", "2027-03"]);
      expect(months[0]!.charges.map((c) => [c.date, c.paymentCardId, c.amountUsd])).toEqual([
        ["2026-12-30", "grey", 200],
        ["2026-12-31", "wise", 24.99],
      ]);
      expect(months[1]!.charges.map((c) => [c.date, c.paymentCardId, c.amountUsd])).toEqual([
        ["2027-01-10", "wise", 100],
        ["2027-01-26", null, 50],
        ["2027-01-30", "grey", 200],
        ["2027-01-31", "wise", 24.99],
      ]);
      expect(months[2]!.charges.map((c) => c.date)).toEqual(["2027-02-10", "2027-02-26", "2027-02-28", "2027-02-28"]);
      expect(months[3]!.charges.map((c) => c.date)).toEqual(["2027-03-10", "2027-03-26", "2027-03-30", "2027-03-31"]);
      expect(cardForecast!.shortfalls).toEqual([]);

      const limited = await buildAdminState(db.sql, null, "UTC", {
        "*": { min: 1, max: 1 },
        codex: { min: 3, max: 3 },
      });
      const january = limited.cardForecast!.months[1]!.charges;
      expect(january.filter((c) => c.provider === "claude")).toHaveLength(1);
      expect(january.filter((c) => c.provider === "codex")).toHaveLength(2);
      expect(limited.cardForecast!.shortfalls).toEqual([{ provider: "codex", min: 3, projected: 2 }]);

      // With a known reset phase the planner can start a new paid period on the assigned card.
      await db.sql`
        update subscriptions set payment_card_id = 'grey' where source = 'lapsed'`;
      await db.sql`
        insert into quota_samples (provider, source, window_id, ts, used_pct, reset_at)
        values ('codex', 'lapsed', 'seven_day', '2026-12-03', 60, '2026-12-06T07:00:00Z')`;
      const covered = await buildAdminState(db.sql, null, "UTC", { codex: { min: 3, max: 3 } });
      expect(covered.cardForecast!.months[0]!.charges[0]).toEqual({
        provider: "codex",
        source: "lapsed",
        date: "2026-12-26",
        paymentCardId: "grey",
        kind: "resubscribe",
        amountUsd: 200,
      });
      expect(covered.cardForecast!.shortfalls).toEqual([]);
    } finally {
      clock.mockRestore();
      await db.close();
    }
  },
  SETUP_TIMEOUT,
);
