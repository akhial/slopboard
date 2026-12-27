// Admin authentication (passphrase + stateless HMAC HttpOnly cookie) and
// DB-backed runtime settings for the /settings UI and /api/admin/* endpoints.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type {
  AdminHoldersState,
  AdminKey,
  AdminPerson,
  AdminSession,
  AdminState,
  AdminSubscription,
  AdminTargetMap,
  AdminTargetsState,
} from "../shared/api.ts";
import { sortAvailableProviders } from "./board.ts";
import { buildCardForecast } from "./card-forecast.ts";
import { parseIsoDate } from "./dates.ts";
import type { Db } from "./db.ts";
import {
  buildHolderMonthlyBilling,
  buildHolderOverview,
  listAllocationsRaw,
  listHolderHistory,
  listHoldersRaw,
  todayInTz,
} from "./holders.ts";
import { listKeys, UsageError } from "./keys.ts";
import { listPaymentCards } from "./payment-cards.ts";
import type { ProxyClient } from "./proxy.ts";
import { ensureRollupsFresh } from "./rollups.ts";
import type { SubscriptionTargets, TargetRange } from "./subscription-plan.ts";
import { listSubscriptions, loadSubscriptionInputs } from "./subscriptions.ts";

export const ADMIN_COOKIE_NAME = "slopboard_admin";
const SESSION_TTL_SECONDS = 30 * 86_400; // 30 days
const TOKEN_VERSION = "v1";
const META_SUBSCRIPTION_TARGETS_KEY = "subscription_targets";
const PROVIDER_KEY_RE = /^(\*|[a-z0-9][a-z0-9_-]{0,63})$/;

// ---------------------------------------------------------------- auth & cookies

function sha256(text: string): Buffer {
  return createHash("sha256").update(text, "utf8").digest();
}

function sessionSigningKey(adminPassword: string): Buffer {
  return sha256(`slopboard-admin-session-v1:${adminPassword}`);
}

function signExpiry(expiresAtSec: number, adminPassword: string): string {
  return createHmac("sha256", sessionSigningKey(adminPassword))
    .update(`${TOKEN_VERSION}.${expiresAtSec}`)
    .digest("hex");
}

/** Constant-time passphrase comparison via SHA-256 digests (avoids length leaks). */
export function verifyAdminPassword(candidate: string, adminPassword: string): boolean {
  if (!adminPassword || !candidate) return false;
  return timingSafeEqual(sha256(candidate), sha256(adminPassword));
}

export function createSessionToken(adminPassword: string, nowMs = Date.now()): { token: string; expiresAtSec: number } {
  const expiresAtSec = Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS;
  const sig = signExpiry(expiresAtSec, adminPassword);
  return { token: `${TOKEN_VERSION}.${expiresAtSec}.${sig}`, expiresAtSec };
}

export function verifySessionToken(
  token: string | null | undefined,
  adminPassword: string,
  nowMs = Date.now(),
): { valid: true; expiresAtSec: number } | { valid: false } {
  if (!token || !adminPassword) return { valid: false };
  const parts = token.split(".");
  if (parts.length !== 3) return { valid: false };
  const [version, expStr, sigHex] = parts;
  if (version !== TOKEN_VERSION || !expStr || !sigHex || !/^\d+$/.test(expStr) || !/^[0-9a-f]{64}$/.test(sigHex)) {
    return { valid: false };
  }
  const expiresAtSec = Number(expStr);
  if (!Number.isSafeInteger(expiresAtSec) || expiresAtSec <= Math.floor(nowMs / 1000)) {
    return { valid: false };
  }
  const expected = Buffer.from(signExpiry(expiresAtSec, adminPassword), "hex");
  const actual = Buffer.from(sigHex, "hex");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { valid: false };
  }
  return { valid: true, expiresAtSec };
}

export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return null;
}

export function isSecureRequest(req: Request): boolean {
  const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (proto === "https") return true;
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return false;
  }
}

export function buildSessionCookieHeader(token: string, secure: boolean): string {
  const parts = [
    `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearCookieHeader(secure: boolean): string {
  const parts = [`${ADMIN_COOKIE_NAME}=`, "HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=0"];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function getAdminSession(req: Request, adminPassword: string | null, nowMs = Date.now()): AdminSession {
  if (!adminPassword) {
    return { configured: false, authenticated: false, expiresAt: null };
  }
  const token = readCookie(req, ADMIN_COOKIE_NAME);
  const verified = verifySessionToken(token, adminPassword, nowMs);
  if (!verified.valid) {
    return { configured: true, authenticated: false, expiresAt: null };
  }
  return {
    configured: true,
    authenticated: true,
    expiresAt: new Date(verified.expiresAtSec * 1000).toISOString(),
  };
}

/** Simple per-IP sliding-window rate limiter for failed admin login attempts. */
export class LoginRateLimiter {
  private readonly attempts = new Map<string, number[]>();

  constructor(
    private readonly maxAttempts = 10,
    private readonly windowMs = 15 * 60_000,
  ) {}

  clientKey(req: Request): string {
    const xff = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
    const real = req.headers.get("x-real-ip")?.trim();
    return xff || real || "local";
  }

  isLimited(key: string, nowMs = Date.now()): boolean {
    const list = this.prune(key, nowMs);
    return list.length >= this.maxAttempts;
  }

  recordFailure(key: string, nowMs = Date.now()): void {
    const list = this.prune(key, nowMs);
    list.push(nowMs);
    this.attempts.set(key, list);
  }

  reset(key: string): void {
    this.attempts.delete(key);
  }

  private prune(key: string, nowMs: number): number[] {
    const cutoff = nowMs - this.windowMs;
    const prev = this.attempts.get(key) ?? [];
    const next = prev.filter((ts) => ts > cutoff);
    if (next.length === 0) this.attempts.delete(key);
    else this.attempts.set(key, next);
    return next;
  }
}

// ---------------------------------------------------------------- DB-backed targets

function normalizeFallbackTargets(
  fallback: TargetRange | SubscriptionTargets | null | undefined,
): SubscriptionTargets | null {
  if (!fallback) return null;
  if ("min" in fallback && typeof fallback.min === "number" && "max" in fallback && typeof fallback.max === "number") {
    return { "*": { min: fallback.min, max: fallback.max } };
  }
  const entries = Object.entries(fallback as SubscriptionTargets);
  if (entries.length === 0) return null;
  const out: SubscriptionTargets = {};
  for (const [k, v] of entries) {
    if (v && Number.isInteger(v.min) && Number.isInteger(v.max) && v.min >= 1 && v.max >= v.min) {
      out[k.toLowerCase()] = { ...v };
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function validateSubscriptionTargets(raw: unknown): SubscriptionTargets {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new UsageError("targets must be an object mapping provider names to { min, max }");
  }
  const out: SubscriptionTargets = {};
  for (const [rawKey, val] of Object.entries(raw as Record<string, unknown>)) {
    const key = rawKey.trim().toLowerCase();
    if (!PROVIDER_KEY_RE.test(key)) {
      throw new UsageError(`invalid provider key "${rawKey}"`);
    }
    if (!val || typeof val !== "object" || Array.isArray(val)) {
      throw new UsageError(`target for "${key}" must be an object with min and max`);
    }
    const { min, max } = val as { min?: unknown; max?: unknown };
    if (typeof min !== "number" || !Number.isInteger(min) || min < 1 || min > 500) {
      throw new UsageError(`target min for "${key}" must be an integer between 1 and 500`);
    }
    if (typeof max !== "number" || !Number.isInteger(max) || max < min || max > 500) {
      throw new UsageError(`target max for "${key}" must be an integer >= min (${min}) and <= 500`);
    }
    const range: TargetRange = { min, max };
    if ("budget" in val) {
      if (key === "*") throw new UsageError("set a budget on an individual provider");
      const budget = val.budget;
      if (!budget || typeof budget !== "object" || Array.isArray(budget)) {
        throw new UsageError(`invalid budget for "${key}"`);
      }
      const { monthlyUsd, maxGapDays, startsOn } = budget as Record<string, unknown>;
      if (
        typeof monthlyUsd !== "number" ||
        !(monthlyUsd > 0 && monthlyUsd <= 1_000_000) ||
        Math.round(monthlyUsd * 100) / 100 !== monthlyUsd
      ) {
        throw new UsageError(
          `monthly budget for "${key}" must be a positive USD amount up to 1,000,000 with at most two decimals`,
        );
      }
      if (typeof maxGapDays !== "number" || !Number.isInteger(maxGapDays) || maxGapDays < 0 || maxGapDays > 31) {
        throw new UsageError(`maximum gap for "${key}" must be 0–31 days`);
      }
      range.budget = { monthlyUsd, maxGapDays };
      if (typeof startsOn === "string") range.budget.startsOn = parseIsoDate(startsOn);
    }
    out[key] = range;
  }
  return out;
}

function parseStoredTargets(value: unknown): SubscriptionTargets | null {
  let obj = value;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  try {
    return validateSubscriptionTargets(obj);
  } catch {
    return null;
  }
}

export async function loadEffectiveSubscriptionTargets(
  sql: Db,
  fallback: TargetRange | SubscriptionTargets | null | undefined,
): Promise<{
  targets: SubscriptionTargets | null;
  source: "db" | "env" | "none";
  envFallback: SubscriptionTargets | null;
}> {
  const envFallback = normalizeFallbackTargets(fallback);
  const rows = await sql<{ value: unknown }[]>`
    select value from meta where key = ${META_SUBSCRIPTION_TARGETS_KEY} limit 1`;
  if (rows.length > 0) {
    const parsed = parseStoredTargets(rows[0]!.value);
    if (parsed !== null) {
      return {
        targets: Object.keys(parsed).length > 0 ? parsed : null,
        source: "db",
        envFallback,
      };
    }
  }
  if (envFallback) {
    return { targets: envFallback, source: "env", envFallback };
  }
  return { targets: null, source: "none", envFallback: null };
}

export async function saveSubscriptionTargets(
  sql: Db,
  targets: AdminTargetMap | null,
): Promise<SubscriptionTargets | null> {
  if (targets === null) {
    await sql`delete from meta where key = ${META_SUBSCRIPTION_TARGETS_KEY}`;
    return null;
  }
  const clean = validateSubscriptionTargets(targets);
  if (Object.values(clean).some((t) => t.budget)) {
    const { targets: previous } = await loadEffectiveSubscriptionTargets(sql, null);
    const today = new Date(Date.now()).toISOString().slice(0, 10);
    for (const [provider, range] of Object.entries(clean)) {
      if (range.budget) range.budget.startsOn = previous?.[provider]?.budget?.startsOn ?? today;
    }
  }
  const serialized = JSON.stringify(clean);
  await sql`
    insert into meta (key, value, updated_at)
    values (${META_SUBSCRIPTION_TARGETS_KEY}, ${serialized}::jsonb, now())
    on conflict (key) do update set value = excluded.value, updated_at = now()`;
  return clean;
}

// ---------------------------------------------------------------- full admin state

export async function buildAdminTargetsState(
  sql: Db,
  envFallbackTargets: TargetRange | SubscriptionTargets | null | undefined,
): Promise<AdminTargetsState> {
  const [targetInfo, subProviders, allocProviders, modelProviders] = await Promise.all([
    loadEffectiveSubscriptionTargets(sql, envFallbackTargets),
    sql<{ provider: string }[]>`select distinct lower(provider) as provider from subscriptions`,
    sql<{ provider: string }[]>`select distinct lower(provider) as provider from holder_allocations`,
    sql<{ provider: string }[]>`select distinct lower(provider) as provider from models`,
  ]);
  const providerSet = new Set<string>(["claude", "codex", "antigravity"]);
  for (const r of subProviders) if (r.provider) providerSet.add(r.provider);
  for (const r of allocProviders) if (r.provider) providerSet.add(r.provider);
  for (const r of modelProviders) if (r.provider) providerSet.add(r.provider);
  for (const k of Object.keys(targetInfo.targets ?? {})) if (k !== "*") providerSet.add(k);
  return {
    effective: targetInfo.targets ?? {},
    source: targetInfo.source,
    envFallback: targetInfo.envFallback,
    providers: sortAvailableProviders(providerSet),
  };
}

export async function buildAdminState(
  sql: Db,
  proxy: ProxyClient | null,
  boardTz: string,
  envFallbackTargets: TargetRange | SubscriptionTargets | null | undefined,
): Promise<AdminState> {
  const nowMs = Date.now();
  const today = todayInTz(nowMs, boardTz);
  await ensureRollupsFresh(sql);

  const inputs = loadSubscriptionInputs(sql);
  const [
    targetInfo,
    subs,
    subMetaRows,
    paymentCards,
    holdersRows,
    allocationsRows,
    keyListing,
    peopleRows,
    eventProviderRows,
  ] = await Promise.all([
    loadEffectiveSubscriptionTargets(sql, envFallbackTargets),
    listSubscriptions(sql, nowMs, { rollupsFresh: true, includeHistoryOnly: true, inputs }),
    sql<{ provider: string; source: string; note: string | null; payment_card_id: string | null }[]>`
      select provider, source, note, payment_card_id from subscriptions`,
    listPaymentCards(sql),
    listHoldersRaw(sql),
    listAllocationsRaw(sql),
    listKeys(sql, proxy, { rollupsFresh: true }),
    sql<{ id: string; name: string }[]>`select id, name from people order by lower(name), id`,
    sql<{ provider: string }[]>`select distinct lower(provider) as provider from models`,
  ]);

  const [holderOverview, holderMonthlyBilling, holderHistory] = await Promise.all([
    buildHolderOverview(sql, {
      nowMs,
      tz: boardTz,
      asOf: today,
      holders: holdersRows,
      allocations: allocationsRows,
      subscriptions: subs,
    }),
    buildHolderMonthlyBilling(sql, {
      nowMs,
      tz: boardTz,
      asOf: today,
      holders: holdersRows,
      allocations: allocationsRows,
      subscriptions: subs,
    }),
    listHolderHistory(sql, {
      limit: 100,
      holders: holdersRows,
      allocations: allocationsRows,
    }),
  ]);

  const metaByAccount = new Map<string, { note: string | null; paymentCardId: string | null }>();
  for (const r of subMetaRows) {
    metaByAccount.set(`${r.provider.toLowerCase()}\0${r.source}`, {
      note: r.note ?? null,
      paymentCardId: r.payment_card_id ?? null,
    });
  }

  const liveAccounts = subs.filter((s) => !s.historyOnly);
  const subscriptions: AdminSubscription[] = liveAccounts.map((s) => {
    const meta = metaByAccount.get(`${s.provider.toLowerCase()}\0${s.source}`);
    return {
      provider: s.provider,
      source: s.source,
      plan: s.plan,
      configured: s.configured,
      startsOn: s.startsOn,
      startInferred: s.startInferred,
      pastPeriods: s.periods
        ?.filter((p) => p.endMs !== null)
        .map((p) => ({
          startsOn: new Date(p.startMs).toISOString().slice(0, 10),
          endsOn: new Date(p.endMs).toISOString().slice(0, 10),
        })),
      cancelledAt: s.cancelledAt,
      endsAt: s.endsAt,
      monthlyCostUsd: s.monthlyCostUsd,
      billingDay: s.billingDay,
      billingDayInferred: Boolean(s.billingDayInferred),
      note: meta?.note ?? null,
      paymentCardId: meta?.paymentCardId ?? null,
      currentCycle: s.currentCycle
        ? {
            startDate: new Date(s.currentCycle.cycle.startMs).toISOString().slice(0, 10),
            endDate: new Date(s.currentCycle.cycle.endMs).toISOString().slice(0, 10),
            resets: s.currentCycle.resets.length,
            costPerReset: s.currentCycle.costPerWeek,
          }
        : null,
      events: s.events,
      quotaWeeks: s.quotaWeeks,
      subCostUsd: s.subCostUsd,
      apiCostUsd: s.apiCostUsd,
    };
  });

  const providerSet = new Set<string>(["claude", "codex", "antigravity"]);
  for (const s of subscriptions) providerSet.add(s.provider.toLowerCase());
  for (const p of holderOverview?.pools ?? []) providerSet.add(p.provider.toLowerCase());
  for (const r of eventProviderRows) if (r.provider) providerSet.add(r.provider.toLowerCase());
  for (const k of Object.keys(targetInfo.targets ?? {})) if (k !== "*") providerSet.add(k);
  const providers = sortAvailableProviders(providerSet);

  const targets: AdminTargetsState = {
    effective: targetInfo.targets ?? {},
    source: targetInfo.source,
    envFallback: targetInfo.envFallback,
    providers,
  };

  const holders: AdminHoldersState = {
    overview: holderOverview,
    monthlyBilling: holderMonthlyBilling,
    history: holderHistory,
    providers,
    today,
  };

  const keys: AdminKey[] = keyListing.keys.map((k) => ({
    keyHash: k.keyHash,
    personId: k.personId,
    personName: k.personName,
    label: k.label,
    createdAt: k.createdAt ? k.createdAt.toISOString() : null,
    status: k.status,
    events: k.events,
    lastSeenAt: k.lastSeenAt ? k.lastSeenAt.toISOString() : null,
  }));

  const statsByPerson = new Map<string, { events: number; lastSeenMs: number | null }>();
  const keyCountsByPerson = new Map<string, { total: number; active: number }>();
  for (const k of keyListing.keys) {
    if (!k.personId) continue;
    const counts = keyCountsByPerson.get(k.personId) ?? { total: 0, active: 0 };
    counts.total += 1;
    if (k.status === "active") counts.active += 1;
    keyCountsByPerson.set(k.personId, counts);

    const stats = statsByPerson.get(k.personId) ?? { events: 0, lastSeenMs: null };
    stats.events += k.events;
    const seenMs = k.lastSeenAt ? k.lastSeenAt.getTime() : null;
    if (seenMs !== null && (stats.lastSeenMs === null || seenMs > stats.lastSeenMs)) {
      stats.lastSeenMs = seenMs;
    }
    statsByPerson.set(k.personId, stats);
  }

  const people: AdminPerson[] = peopleRows.map((p) => {
    const counts = keyCountsByPerson.get(p.id) ?? { total: 0, active: 0 };
    const stats = statsByPerson.get(p.id);
    return {
      id: p.id,
      name: p.name,
      keyCount: counts.total,
      activeKeyCount: counts.active,
      events: stats?.events ?? 0,
      lastSeenAt:
        stats?.lastSeenMs !== null && stats?.lastSeenMs !== undefined ? new Date(stats.lastSeenMs).toISOString() : null,
    };
  });

  return {
    timezone: boardTz,
    proxyConfigured: proxy !== null,
    proxyError: keyListing.proxyError,
    targets,
    subscriptions,
    paymentCards,
    cardForecast:
      paymentCards.length || Object.values(targets.effective).some((t) => t.budget)
        ? await buildCardForecast(sql, await inputs, subscriptions, targets.effective, nowMs, subs)
        : null,
    holders,
    people,
    keys,
  };
}
