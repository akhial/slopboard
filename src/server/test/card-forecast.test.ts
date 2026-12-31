import { expect, spyOn, test } from "bun:test";
import { buildAdminState } from "../admin.ts";
import { buildBoardSubscriptionOps, buildSubscriptionPlans } from "../subscription-plan.ts";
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

test(
  "the board, CLI and card forecast debit the same paid periods and respect the budget on restart",
  async () => {
    const db = await createTestDb("budget_forecast");
    const nowMs = Date.parse("2027-01-12T12:00:00Z");
    const clock = spyOn(Date, "now").mockReturnValue(nowMs);
    try {
      await db.sql`
        insert into subscriptions (provider, source, monthly_cost_usd, billing_day, cancelled_at, created_at) values
          ('antigravity', 'restarted', 200, 9, null, '2027-01-09'),
          ('antigravity', 'available', 240, 15, '2026-11-10', '2026-11-02')`;
      await db.sql`
        insert into subscription_periods (provider, source, starts_on, ends_on, monthly_cost_usd, billing_day) values
          ('antigravity', 'restarted', '2026-12-05', '2027-01-05', 100, 5),
          ('antigravity', 'restarted', '2027-01-09', null, null, null),
          ('antigravity', 'retired', '2026-10-01', '2026-12-01', 500, 1)`;
      await db.sql`
        insert into quota_samples (provider, source, window_id, ts, used_pct, reset_at) values
          ('antigravity', 'available', 'seven_day', '2026-11-02', 40, '2026-11-03T18:30:00Z')`;
      const target = {
        antigravity: { min: 2, max: 2, budget: { monthlyUsd: 270, maxGapDays: 1, startsOn: "2026-12-01" } },
      };
      const { cardForecast } = await buildAdminState(db.sql, null, "UTC", target);
      const estimate = cardForecast!.budgets!.antigravity!;
      // Two allowances less the archived price and the new term. The unpaid gap costs nothing.
      expect(estimate.availableUsd).toBe(240);
      const [plan] = await buildSubscriptionPlans(db.sql, { target, nowMs, horizonDays: estimate.days - 1 });
      expect(plan?.budget).toEqual(estimate);
      expect(plan?.accounts).toHaveLength(2);
      expect(
        cardForecast!.months.flatMap((m) => m.charges.map(({ source, date, kind }) => ({ source, date, kind }))),
      ).toEqual(plan!.charges);
      expect(cardForecast!.months[0]?.charges).toEqual([
        {
          source: "available",
          provider: "antigravity",
          amountUsd: 240,
          paymentCardId: null,
          date: "2027-01-12",
          kind: "resubscribe",
        },
      ]);
      const { reminders } = await buildBoardSubscriptionOps(db.sql, { target, nowMs });
      expect(reminders.find((r) => r.action === "resubscribe")).toMatchObject({
        account: "available",
        dueDate: "2027-01-12",
        resetCount: 5,
      });

      // This provider now has only $239.99 available. The card path cannot force a top-up.
      await db.sql`update subscription_periods set monthly_cost_usd = 100.01 where ends_on = '2027-01-05'`;
      const limited = await buildAdminState(db.sql, null, "UTC", target);
      expect(limited.cardForecast!.budgets!.antigravity).toMatchObject({
        availableUsd: 239.99,
        firstBreach: "2027-01-13",
      });
      expect(limited.cardForecast!.months[0]!.charges).toEqual([]);
      expect(limited.cardForecast!.shortfalls).toHaveLength(1);

      // A long-running account debits at most the last twelve months.
      // Include today's renewal once and the closed period at its own rate.
      await db.sql`update subscriptions set billing_day = 12 where source = 'restarted'`;
      await db.sql`update subscription_periods set starts_on = '2027-01-12' where ends_on is null`;
      await db.sql`
        insert into subscriptions (provider, source, monthly_cost_usd, billing_day, created_at) values
          ('antigravity', 'long-running', 50, 12, '2025-06-12')`;
      target.antigravity.budget.startsOn = "2025-01-01";
      const rolling = await buildAdminState(db.sql, null, "UTC", target);
      // Includes the lapsed $240 account's November start and both retired terms.
      const paid = 12 * 50 + 240 + 2 * 500 + 100.01 + 200;
      expect(rolling.cardForecast!.budgets!.antigravity!.availableUsd).toBeCloseTo(12 * 270 - paid, 2);
    } finally {
      clock.mockRestore();
      await db.close();
    }
  },
  SETUP_TIMEOUT,
);
