import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Server } from "bun";
import type {
  AdminAddKeyResult,
  AdminCancelSubscriptionResult,
  AdminPaymentCard,
  AdminSession,
  AdminState,
  AdminSyncSubscriptionsResult,
} from "../../shared/api.ts";
import {
  createSessionToken,
  LoginRateLimiter,
  validateSubscriptionTargets,
  verifyAdminPassword,
  verifySessionToken,
} from "../admin.ts";
import { startServer } from "../http.ts";
import { normalizePaymentCardBrand, normalizePaymentCardLabel, normalizePaymentCardLast4 } from "../payment-cards.ts";
import { ProxyClient } from "../proxy.ts";
import { FakeProxy } from "./fake-proxy.ts";
import index from "./fixtures/index.html";
import { createTestDb, SETUP_TIMEOUT, type TestDb } from "./pg.ts";

setDefaultTimeout(30_000);

describe("admin auth & validation unit tests", () => {
  test("password check and HMAC session tokens", () => {
    const pw = "super-secret-passphrase";
    expect(verifyAdminPassword(pw, pw)).toBe(true);
    expect(verifyAdminPassword("wrong", pw)).toBe(false);
    expect(verifyAdminPassword("", pw)).toBe(false);

    const now = 1_700_000_000_000;
    const { token, expiresAtSec } = createSessionToken(pw, now);
    expect(verifySessionToken(token, pw, now + 1000)).toEqual({ valid: true, expiresAtSec });
    // Expired token is rejected.
    expect(verifySessionToken(token, pw, expiresAtSec * 1000 + 1000)).toEqual({ valid: false });
    // Password rotation invalidates existing tokens.
    expect(verifySessionToken(token, "rotated-password", now + 1000)).toEqual({ valid: false });
    // Tampered token is rejected.
    expect(verifySessionToken(`${token.slice(0, -1)}0`, pw, now + 1000)).toEqual({ valid: false });
  });

  test("login rate limiter enforces window", () => {
    const limiter = new LoginRateLimiter(3, 60_000);
    const t0 = 1_000_000;
    expect(limiter.isLimited("1.2.3.4", t0)).toBe(false);
    limiter.recordFailure("1.2.3.4", t0);
    limiter.recordFailure("1.2.3.4", t0 + 100);
    limiter.recordFailure("1.2.3.4", t0 + 200);
    expect(limiter.isLimited("1.2.3.4", t0 + 300)).toBe(true);
    expect(limiter.isLimited("1.2.3.4", t0 + 61_000)).toBe(false);
    limiter.recordFailure("1.2.3.4", t0 + 62_000);
    limiter.reset("1.2.3.4");
    expect(limiter.isLimited("1.2.3.4", t0 + 62_100)).toBe(false);
  });

  test("validateSubscriptionTargets validates shape and ranges", () => {
    expect(validateSubscriptionTargets({ claude: { min: 5, max: 6 }, "*": { min: 2, max: 2 } })).toEqual({
      claude: { min: 5, max: 6 },
      "*": { min: 2, max: 2 },
    });
    expect(() => validateSubscriptionTargets({ claude: { min: 6, max: 5 } })).toThrow();
    expect(() => validateSubscriptionTargets({ claude: { min: 0, max: 5 } })).toThrow();
    expect(() => validateSubscriptionTargets({ "bad provider!": { min: 1, max: 2 } })).toThrow();
  });

  test("subscription budgets require an individual provider, cents and a whole day gap", () => {
    const valid = { monthlyUsd: 270.55, maxGapDays: 0 };
    const validate = (budget: unknown, provider = "claude") =>
      validateSubscriptionTargets({
        [provider]: { min: 1, max: 2, budget },
      });
    expect(validate(valid).claude?.budget).toEqual(valid);
    expect(() => validate(valid, "*")).toThrow();
    for (const monthlyUsd of [0, -10, "270", 270.001, Infinity]) {
      expect(() => validate({ ...valid, monthlyUsd })).toThrow();
    }
    for (const maxGapDays of [-1, 0.5, 32, null]) {
      expect(() => validate({ ...valid, maxGapDays })).toThrow();
    }
  });

  test("payment card validators normalize brands, last4, and labels", () => {
    expect(normalizePaymentCardBrand(" Grey ")).toBe("grey");
    expect(normalizePaymentCardBrand("WISE")).toBe("wise");
    expect(() => normalizePaymentCardBrand("amex")).toThrow();

    expect(normalizePaymentCardLast4(" 4242 ")).toBe("4242");
    expect(normalizePaymentCardLast4("")).toBeNull();
    expect(normalizePaymentCardLast4(null)).toBeNull();
    expect(() => normalizePaymentCardLast4("42")).toThrow();
    expect(() => normalizePaymentCardLast4("abcd")).toThrow();

    expect(normalizePaymentCardLabel(" Personal ")).toBe("Personal");
    expect(normalizePaymentCardLabel("   ")).toBeNull();
    expect(() => normalizePaymentCardLabel("x".repeat(65))).toThrow();
  });
});

describe("admin HTTP API", () => {
  let db: TestDb;
  let proxy: FakeProxy;
  let server: Server<undefined>;
  let disabledServer: Server<undefined>;
  const PASSWORD = "test-admin-password-123";
  let cookie = "";

  beforeAll(async () => {
    db = await createTestDb("admin");
    proxy = new FakeProxy();
    proxy.apiKeys = ["sk-existing-seed-key"];
    const base = {
      sql: db.sql,
      roUrl: null,
      collector: null,
      index,
      boardTz: "UTC",
      host: "127.0.0.1",
      port: 0,
      boardCacheMs: 60_000,
      sqlTimeoutMs: 2000,
      sqlMaxRows: 10,
      sqlMaxBytes: 100_000,
      healthCacheMs: 0,
      subscriptionTarget: { claude: { min: 5, max: 6 } },
    };
    server = startServer({
      ...base,
      proxy: new ProxyClient(proxy.url, proxy.managementKey),
      adminPassword: PASSWORD,
    });
    disabledServer = startServer({
      ...base,
      proxy: null,
      adminPassword: null,
    });
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await server.stop(true);
    await disabledServer.stop(true);
    await proxy.stop();
    await db.close();
  });

  const api = (
    path: string,
    opts: { method?: string; body?: unknown; useCookie?: boolean; target?: Server<undefined> } = {},
  ) => {
    const headers: Record<string, string> = {};
    if (opts.useCookie !== false && cookie) headers.cookie = cookie;
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    return fetch(new URL(path, (opts.target ?? server).url), {
      method: opts.method ?? "GET",
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  };

  test("serves /settings SPA route and reports disabled admin when ADMIN_PASSWORD is unset", async () => {
    const html = await api("/settings", { useCookie: false });
    expect(html.status).toBe(200);

    const sessionRes = await api("/api/admin/session", { useCookie: false, target: disabledServer });
    expect(sessionRes.status).toBe(200);
    expect((await sessionRes.json()) as AdminSession).toEqual({
      configured: false,
      authenticated: false,
      expiresAt: null,
    });

    const stateRes = await api("/api/admin/state", { useCookie: false, target: disabledServer });
    expect(stateRes.status).toBe(503);
  });

  test("login, session, auth gate, and logout", async () => {
    expect((await api("/api/admin/state", { useCookie: false })).status).toBe(401);

    const bad = await api("/api/admin/login", { method: "POST", body: { password: "nope" }, useCookie: false });
    expect(bad.status).toBe(401);

    const ok = await api("/api/admin/login", { method: "POST", body: { password: PASSWORD }, useCookie: false });
    expect(ok.status).toBe(200);
    const setCookie = ok.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("slopboard_admin=");
    expect(setCookie).toContain("HttpOnly");
    cookie = setCookie.split(";")[0]!;

    const session = (await (await api("/api/admin/session")).json()) as AdminSession;
    expect(session.configured).toBe(true);
    expect(session.authenticated).toBe(true);
    expect(session.expiresAt).toBeTruthy();

    const logout = await api("/api/admin/logout", { method: "POST" });
    expect(logout.status).toBe(200);
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");

    // Re-login for remaining tests.
    const relogin = await api("/api/admin/login", { method: "POST", body: { password: PASSWORD }, useCookie: false });
    cookie = (relogin.headers.get("set-cookie") ?? "").split(";")[0]!;
  });

  test("planner targets persist in DB and fall back to env when reset", async () => {
    const initial = (await (await api("/api/admin/state")).json()) as AdminState;
    expect(initial.targets.source).toBe("env");
    expect(initial.targets.effective).toEqual({ claude: { min: 5, max: 6 } });

    const put = await api("/api/admin/targets", {
      method: "PUT",
      body: { targets: { claude: { min: 4, max: 5 }, codex: { min: 2, max: 3 } } },
    });
    expect(put.status).toBe(200);

    const after = (await (await api("/api/admin/state")).json()) as AdminState;
    expect(after.targets.source).toBe("db");
    expect(after.targets.effective).toEqual({ claude: { min: 4, max: 5 }, codex: { min: 2, max: 3 } });

    // The server records activation and preserves it when the user edits the policy.
    const setBudget = async (monthlyUsd: number) => {
      const res = await api("/api/admin/targets", {
        method: "PUT",
        body: {
          targets: { claude: { min: 3, max: 4, budget: { monthlyUsd, maxGapDays: 1, startsOn: "2000-01-01" } } },
        },
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as Pick<AdminState, "targets">).targets.effective.claude?.budget;
    };
    const first = await setBudget(800);
    expect(first).toEqual({ monthlyUsd: 800, maxGapDays: 1, startsOn: new Date().toISOString().slice(0, 10) });
    await db.sql`update meta set value =
      '{"claude":{"min":3,"max":4,"budget":{"monthlyUsd":800,"maxGapDays":1,"startsOn":"2025-10-20"}}}'::jsonb
      where key = 'subscription_targets'`;
    expect(await setBudget(810)).toEqual({ monthlyUsd: 810, maxGapDays: 1, startsOn: "2025-10-20" });

    // Reset to env fallback.
    const reset = await api("/api/admin/targets", { method: "PUT", body: { targets: null } });
    expect(reset.status).toBe(200);
    const reverted = (await (await api("/api/admin/state")).json()) as AdminState;
    expect(reverted.targets.source).toBe("env");
    expect(reverted.targets.effective).toEqual({ claude: { min: 5, max: 6 } });
  });

  test("subscriptions upsert, cancel/uncancel, sync, and delete", async () => {
    const up = await api("/api/admin/subscriptions", {
      method: "PUT",
      body: {
        provider: "claude",
        source: "alice@example.com",
        monthlyCostUsd: 200,
        billingDay: 15,
        plan: "max20",
        note: "primary",
      },
    });
    expect(up.status).toBe(200);

    const cancelRes = await api("/api/admin/subscriptions/cancel", {
      method: "POST",
      body: { provider: "claude", source: "alice@example.com", cancelled: true },
    });
    expect(cancelRes.status).toBe(200);
    const cancelJson = (await cancelRes.json()) as AdminCancelSubscriptionResult;
    expect(cancelJson.cancelledAt).toBeTruthy();
    expect(cancelJson.endsAt).toBeTruthy();

    // Updating only the note keeps the cancellation.
    const editNote = await api("/api/admin/subscriptions", {
      method: "PUT",
      body: { provider: "claude", source: "alice@example.com", note: "updated note" },
    });
    expect(editNote.status).toBe(200);

    const state = (await (await api("/api/admin/state")).json()) as AdminState;
    const acc = state.subscriptions.find((s) => s.source === "alice@example.com");
    expect(acc?.note).toBe("updated note");
    expect(acc?.cancelledAt).toBeTruthy();

    const uncancelRes = await api("/api/admin/subscriptions/cancel", {
      method: "POST",
      body: { provider: "claude", source: "alice@example.com", cancelled: false },
    });
    expect(uncancelRes.status).toBe(200);
    expect(((await uncancelRes.json()) as AdminCancelSubscriptionResult).cancelledAt).toBeNull();

    const syncRes = await api("/api/admin/subscriptions/sync", { method: "POST", body: {} });
    expect(syncRes.status).toBe(200);
    expect(((await syncRes.json()) as AdminSyncSubscriptionsResult).ok).toBe(true);

    const delRes = await api("/api/admin/subscriptions", {
      method: "DELETE",
      body: { provider: "claude", source: "alice@example.com" },
    });
    expect(delRes.status).toBe(200);
  });

  test("a pending Antigravity cancellation cannot be undone or reset, but a lapsed one can be cleared", async () => {
    const path = "/api/admin/subscriptions/cancel";
    const pending = { provider: "antigravity", source: "pending@example.com" };
    expect((await api(path, { method: "POST", body: { ...pending, cancelled: true } })).status).toBe(200);

    const undo = await api(path, { method: "POST", body: { ...pending, cancelled: false } });
    expect(undo.status).toBe(400);
    expect(((await undo.json()) as { error: string }).error).toContain("Antigravity does not allow undoing");
    const reset = await api("/api/admin/subscriptions", { method: "DELETE", body: pending });
    expect(reset.status).toBe(400);
    const state = (await (await api("/api/admin/state")).json()) as AdminState;
    expect(state.subscriptions.find((s) => s.source === pending.source)?.cancelledAt).toBeTruthy();

    const lapsed = { provider: "antigravity", source: "lapsed@example.com" };
    const cancelledAt = "2020-01-01T00:00:00Z";
    expect((await api(path, { method: "POST", body: { ...lapsed, cancelled: true, cancelledAt } })).status).toBe(200);
    const edit = (startsOn: string) =>
      api("/api/admin/subscriptions", { method: "PUT", body: { ...lapsed, startsOn } });
    expect((await edit("2020-01-02")).status).toBe(400);
    expect((await edit("2019-12-22")).status).toBe(200);
    const resume = (resumedOn: string) =>
      api(path, { method: "POST", body: { ...lapsed, cancelled: false, resumedOn } });
    expect((await resume("2020-01-31")).status).toBe(400);
    const resubscribed = await resume("2020-02-04");
    expect(resubscribed.status).toBe(200);
    expect(((await resubscribed.json()) as AdminCancelSubscriptionResult).cancelledAt).toBeNull();
    const updated = (await (await api("/api/admin/state")).json()) as AdminState;
    expect(updated.subscriptions.find((s) => s.source === lapsed.source)).toMatchObject({
      startsOn: "2020-02-04",
      pastPeriods: [{ startsOn: "2019-12-22", endsOn: "2020-02-01" }],
    });
  });

  test("subscription edits sync only the affected credential and reject a stale reminder before writing", async () => {
    const path = "/api/admin/subscriptions";
    const account = { provider: "claude", source: "target@example.com" };
    const cancel = { ...account, cancelled: true, cancelledAt: "2026-12-10T12:00:00Z" };
    const synced = { proxySynced: true, proxyError: null };
    const clear = { name: "target", subscription_ends_at: null };
    // An untargeted sync would also clear the stale date on the other managed account.
    await db.sql`insert into subscriptions (provider, source) values ('claude', 'other@example.com')`;
    proxy.credentials = [
      { id: "target", name: "target.json", provider: account.provider, email: account.source },
      {
        id: "other",
        name: "other.json",
        provider: account.provider,
        email: "other@example.com",
        subscription_ends_at: "2026-12-01T00:00:00Z",
      },
    ];
    const upsert = await api(path, { method: "PUT", body: { ...account, billingDay: 15 } });
    expect(await upsert.json()).toMatchObject(synced);
    expect(proxy.credentialPatches.splice(0)).toEqual([clear]);

    const stale = await api(`${path}/cancel`, {
      method: "POST",
      body: { ...cancel, expectedEndsDate: "2027-01-15" },
    });
    expect(stale.status).toBe(409);
    expect(await stale.text()).toContain("2026-12-15");
    const [row] = await db.sql`select cancelled_at from subscriptions where source = ${account.source}`;
    expect(row!.cancelled_at).toBeNull();
    expect(proxy.credentialPatches).toHaveLength(0);

    const cancelled = await api(`${path}/cancel`, {
      method: "POST",
      body: { ...cancel, expectedEndsDate: "2026-12-15" },
    });
    expect(await cancelled.json()).toMatchObject(synced);
    expect(proxy.credentialPatches.splice(0)).toEqual([
      { name: "target", subscription_ends_at: "2026-12-15T00:00:00.000Z" },
    ]);

    const edit = await api(path, { method: "PUT", body: { ...account, billingDay: 18 } });
    expect(await edit.json()).toMatchObject(synced);
    expect(proxy.credentialPatches.splice(0)).toEqual([
      { name: "target", subscription_ends_at: "2026-12-18T00:00:00.000Z" },
    ]);

    const undo = await api(`${path}/cancel`, { method: "POST", body: { ...account, cancelled: false } });
    expect(await undo.json()).toMatchObject(synced);
    expect(proxy.credentialPatches.splice(0)).toEqual([clear]);

    const deleted = await api(path, { method: "DELETE", body: account });
    expect(await deleted.json()).toMatchObject({ deleted: true, ...synced });
    expect(proxy.credentialPatches.splice(0)).toEqual([clear]);
    const missing = await api(path, { method: "DELETE", body: account });
    expect(await missing.json()).toMatchObject({ deleted: false, proxySynced: false, proxyError: null });
    expect(proxy.credentialPatches).toHaveLength(0);
    proxy.credentials = [];
  });

  test("a failed proxy sync reports the error and keeps the subscription edit", async () => {
    await proxy.down();
    try {
      const result = await api("/api/admin/subscriptions", {
        method: "PUT",
        body: { provider: "claude", source: "offline@example.com", billingDay: 23 },
      });
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({ ok: true, proxySynced: false, proxyError: expect.any(String) });
      const [row] = await db.sql`select billing_day from subscriptions where source = 'offline@example.com'`;
      expect(row!.billing_day).toBe(23);
    } finally {
      proxy.up();
    }
  });

  test("holders create, rename, remainder, allocations, transfer, and delete", async () => {
    const h1 = await api("/api/admin/holders", { method: "POST", body: { name: "Alpha", isRemainder: true } });
    expect(h1.status).toBe(200);
    const h2 = await api("/api/admin/holders", { method: "POST", body: { name: "Beta" } });
    expect(h2.status).toBe(200);

    const alloc = await api("/api/admin/holders/allocations", {
      method: "POST",
      body: { holderId: "beta", provider: "claude", seats: 2.5, effectiveFrom: "2026-12-01", note: "init" },
    });
    expect(alloc.status).toBe(200);

    const transfer = await api("/api/admin/holders/transfer", {
      method: "POST",
      body: {
        fromHolderId: "beta",
        toHolderId: "alpha",
        provider: "claude",
        seats: 0.5,
        effectiveFrom: "2026-12-10",
        note: "swap",
      },
    });
    expect(transfer.status).toBe(200);

    const rename = await api("/api/admin/holders/beta", { method: "PATCH", body: { name: "Beta Team" } });
    expect(rename.status).toBe(200);

    const state = (await (await api("/api/admin/state")).json()) as AdminState;
    expect(state.holders.overview?.holders.map((h) => h.name)).toContain("Beta Team");
    expect(state.holders.history.length).toBeGreaterThanOrEqual(2);

    const del = await api("/api/admin/holders/beta", { method: "DELETE" });
    expect(del.status).toBe(200);
  });

  test("people & keys add, rename, drop, and revoke", async () => {
    const created = await api("/api/admin/keys", {
      method: "POST",
      body: { personName: "Grace Hopper", label: "laptop" },
    });
    expect(created.status).toBe(200);
    const keyRes = (await created.json()) as AdminAddKeyResult;
    expect(keyRes.key.startsWith("sk-slop-")).toBe(true);
    expect(proxy.apiKeys).toContain(keyRes.key);

    const renamed = await api(`/api/admin/people/${keyRes.person.id}`, {
      method: "PATCH",
      body: { name: "Admiral Grace" },
    });
    expect(renamed.status).toBe(200);

    const before = proxy.apiKeys!.length;
    for (const personId of ["Admiral Grace", "missing-person"]) {
      const invalid = await api("/api/admin/keys", { method: "POST", body: { personId } });
      expect(invalid.status).toBe(400);
    }
    expect(proxy.apiKeys).toHaveLength(before);
    const second = await api("/api/admin/keys", {
      method: "POST",
      body: { personId: keyRes.person.id, label: "desktop" },
    });
    expect(second.status).toBe(200);
    const secondKey = (await second.json()) as AdminAddKeyResult;
    expect(secondKey.person).toEqual({ id: keyRes.person.id, name: "Admiral Grace" });
    expect(proxy.apiKeys).toContain(secondKey.key);

    const state = (await (await api("/api/admin/state")).json()) as AdminState;
    expect(state.people.some((p) => p.id === "missing-person")).toBeFalse();
    expect(state.keys.find((k) => k.keyHash === secondKey.keyHash)?.personId).toBe(keyRes.person.id);
    expect(state.people.find((p) => p.id === keyRes.person.id)?.name).toBe("Admiral Grace");
    expect(state.keys.find((k) => k.keyHash === keyRes.keyHash)?.status).toBe("active");

    const dropped = await api("/api/admin/keys/drop", {
      method: "POST",
      body: { keyHash: keyRes.keyHash.slice(0, 12) },
    });
    expect(dropped.status).toBe(200);
    expect(proxy.apiKeys).not.toContain(keyRes.key);
  });

  test("payment cards CRUD, single and bulk account assignment, and cascade-null delete", async () => {
    // Reject invalid card inputs.
    expect((await api("/api/admin/payment-cards", { method: "POST", body: { brand: "other" } })).status).toBe(400);
    expect(
      (await api("/api/admin/payment-cards", { method: "POST", body: { brand: "grey", last4: "12" } })).status,
    ).toBe(400);

    const greyRes = await api("/api/admin/payment-cards", {
      method: "POST",
      body: { brand: "grey", last4: "4242", label: "Team Grey" },
    });
    expect(greyRes.status).toBe(200);
    const { card: grey } = (await greyRes.json()) as { ok: true; card: AdminPaymentCard };
    expect(grey).toMatchObject({ brand: "grey", last4: "4242", label: "Team Grey" });

    const wiseRes = await api("/api/admin/payment-cards", {
      method: "POST",
      body: { brand: "wise" },
    });
    expect(wiseRes.status).toBe(200);
    const { card: wise } = (await wiseRes.json()) as { ok: true; card: AdminPaymentCard };
    expect(wise).toMatchObject({ brand: "wise", last4: null, label: null });

    // Seed an existing subscription with a historical updated_at so we verify card assignment preserves it.
    await db.sql`
      insert into subscriptions (provider, source, plan, monthly_cost_usd, billing_day, updated_at)
      values ('claude', 'c1@example.com', 'max20', 200, 10, '2026-01-01T00:00:00Z')`;

    const assignOne = await api("/api/admin/subscriptions/card", {
      method: "POST",
      body: { provider: "claude", source: "c1@example.com", paymentCardId: grey.id },
    });
    expect(assignOne.status).toBe(200);

    // Assigning a card must not advance updated_at on an existing subscription row.
    const [afterAssignRow] = await db.sql<{ updated_at: Date; payment_card_id: string | null }[]>`
      select updated_at, payment_card_id from subscriptions where provider = 'claude' and source = 'c1@example.com'`;
    expect(afterAssignRow!.payment_card_id).toBe(grey.id);
    expect(new Date(afterAssignRow!.updated_at).toISOString()).toBe("2026-01-01T00:00:00.000Z");

    // Editing another field on the subscription preserves paymentCardId.
    const editNote = await api("/api/admin/subscriptions", {
      method: "PUT",
      body: { provider: "claude", source: "c1@example.com", note: "kept card" },
    });
    expect(editNote.status).toBe(200);

    // Bulk-assign accounts across providers (including moving c1 to Wise and adding codex + antigravity).
    const bulkRes = await api(`/api/admin/payment-cards/${encodeURIComponent(wise.id)}/accounts`, {
      method: "PUT",
      body: {
        accounts: [
          { provider: "claude", source: "c1@example.com" },
          { provider: "codex", source: "chatgpt@example.com" },
          { provider: "antigravity", source: "ag1@example.com" },
        ],
      },
    });
    expect(bulkRes.status).toBe(200);
    expect(await bulkRes.json()).toEqual({ ok: true, assigned: 3, unassigned: 0 });

    const stateAfterBulk = (await (await api("/api/admin/state")).json()) as AdminState;
    expect(stateAfterBulk.paymentCards.map((c) => c.id)).toEqual([grey.id, wise.id]);
    expect(stateAfterBulk.subscriptions.find((s) => s.source === "c1@example.com")?.paymentCardId).toBe(wise.id);
    expect(stateAfterBulk.subscriptions.find((s) => s.source === "chatgpt@example.com")?.paymentCardId).toBe(wise.id);
    expect(stateAfterBulk.subscriptions.find((s) => s.source === "ag1@example.com")?.paymentCardId).toBe(wise.id);

    // Updating bulk assignment unassigns removed accounts.
    const bulkTrim = await api(`/api/admin/payment-cards/${encodeURIComponent(wise.id)}/accounts`, {
      method: "PUT",
      body: { accounts: [{ provider: "codex", source: "chatgpt@example.com" }] },
    });
    expect(bulkTrim.status).toBe(200);
    expect(await bulkTrim.json()).toEqual({ ok: true, assigned: 1, unassigned: 2 });

    // Edit card metadata.
    const patchRes = await api(`/api/admin/payment-cards/${encodeURIComponent(wise.id)}`, {
      method: "PATCH",
      body: { last4: "8814", label: "Wise Ops" },
    });
    expect(patchRes.status).toBe(200);
    expect(((await patchRes.json()) as { card: AdminPaymentCard }).card).toMatchObject({
      id: wise.id,
      brand: "wise",
      last4: "8814",
      label: "Wise Ops",
    });

    // Deleting a card unassigns linked subscriptions without deleting the subscription row.
    const delRes = await api(`/api/admin/payment-cards/${encodeURIComponent(wise.id)}`, { method: "DELETE" });
    expect(delRes.status).toBe(200);

    const stateAfterDel = (await (await api("/api/admin/state")).json()) as AdminState;
    expect(stateAfterDel.paymentCards.map((c) => c.id)).toEqual([grey.id]);
    const chatgpt = stateAfterDel.subscriptions.find((s) => s.source === "chatgpt@example.com");
    expect(chatgpt).toBeDefined();
    expect(chatgpt?.paymentCardId).toBeNull();
  });
});
