// The HTTP surface: the three endpoints of src/shared/api.ts plus the UI.

import type { Server } from "bun";
import {
  ADMIN_PATH,
  type AdminAddKeyResult,
  type AdminCancelSubscriptionResult,
  type AdminRevokeKeyResult,
  type AdminSession,
  type AdminState,
  type AdminSyncSubscriptionsResult,
  type AdminTargetMap,
  type ApiError,
  BOARD_PATH,
  type Board,
  type Health,
  PERSON_PATH,
  type PersonDetail,
  type RangeKey,
} from "../shared/api.ts";
import {
  buildAdminState,
  buildClearCookieHeader,
  buildSessionCookieHeader,
  createSessionToken,
  getAdminSession,
  isSecureRequest,
  LoginRateLimiter,
  loadEffectiveSubscriptionTargets,
  saveSubscriptionTargets,
  verifyAdminPassword,
} from "./admin.ts";
import { BoardCache, buildBoard, isRangeKey, parseProvidersParam, RANGES } from "./board.ts";
import type { Collector } from "./collector.ts";
import { type Db, num } from "./db.ts";
import {
  addHolder,
  deleteHolder,
  renameHolder,
  setHolderAllocation,
  setRemainderHolder,
  todayInTz,
  transferHolderAllocation,
} from "./holders.ts";
import { addKey, dropProxyKey, OrphanedKeyError, renamePerson, revokeKeys, UsageError } from "./keys.ts";
import {
  assignPaymentCardAccounts,
  createPaymentCard,
  deletePaymentCard,
  setSubscriptionPaymentCard,
  updatePaymentCard,
} from "./payment-cards.ts";
import { buildPersonDetail, isPersonId, PersonCache, parseMonthParam } from "./person.ts";
import { type ProxyClient, ProxyError } from "./proxy.ts";
import { ensureRollupsFresh } from "./rollups.ts";
import { runReadOnly, SqlGate, SqlRequestError } from "./sqlapi.ts";
import type { SubscriptionTargets, TargetRange } from "./subscription-plan.ts";
import {
  billingCycleFor,
  deleteSubscription,
  listSubscriptions,
  recomputeSubscriptionCosts,
  setSubscriptionCancelled,
  setSubscriptionIgnored,
  syncQuotaHistory,
  syncSubscriptionEndDatesToProxy,
  upsertSubscription,
} from "./subscriptions.ts";

export interface ServerDeps {
  sql: Db;
  /** DATABASE_RO_URL: how POST /api/sql connects, anew for every request. Null switches it off. */
  roUrl: string | null;
  collector: Collector | null;
  /** The UI: Bun's HTML import of src/web/index.html. */
  index: Bun.HTMLBundle;
  boardTz: string;
  host: string;
  port: number;
  boardCacheMs: number;
  sqlTimeoutMs: number;
  sqlMaxRows: number;
  sqlMaxBytes: number;
  /** Optional target active subscription count/range for board reminders & burn sprints. */
  subscriptionTarget?: TargetRange | SubscriptionTargets | null;
  /** Optional proxy client used by admin key management and manual subscription sync. */
  proxy?: ProxyClient | null;
  /** Optional passphrase enabling /settings and /api/admin/*. Null disables admin. */
  adminPassword?: string | null;
  /** How long /api/health reuses its count of events. */
  healthCacheMs?: number;
  development?: boolean;
}

/** The collector counts as healthy while the proxy answered within this long. */
const HEALTHY_LAG_SECONDS = 120;
const MAX_SQL_BYTES = 100_000;

function json(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...extraHeaders } });
}

function fail(error: string, status: number): Response {
  return json({ error } satisfies ApiError, status);
}

async function readJsonBody(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const raw = await req.text();
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function adminErrorResponse(error: unknown, context: string): Response {
  if (error instanceof UsageError) return fail(error.message, 400);
  if (error instanceof OrphanedKeyError) {
    return fail(`Proxy key ${error.keyHash.slice(0, 12)} may be orphaned: ${error.message}`, 502);
  }
  if (error instanceof ProxyError) return fail(`Proxy error: ${error.message}`, 502);
  if (error instanceof Error) {
    const msg = error.message || "request failed";
    if (
      msg.includes("is required") ||
      msg.includes("must be") ||
      msg.includes("invalid ") ||
      msg.includes("already exists")
    ) {
      return fail(msg, 400);
    }
    console.error(`[http] ${context} failed: ${error.stack ?? error}`);
    return fail(msg, 500);
  }
  console.error(`[http] ${context} failed:`, error);
  return fail("internal error", 500);
}

export function startServer(deps: ServerDeps): Server<undefined> {
  const lag = () => deps.collector?.lagSeconds() ?? null;
  const adminPassword = deps.adminPassword?.trim() || null;
  const proxy = deps.proxy ?? null;
  const loginLimiter = new LoginRateLimiter();

  const boards = new BoardCache(async (range: RangeKey, providers: string[] | null) => {
    const { targets } = await loadEffectiveSubscriptionTargets(deps.sql, deps.subscriptionTarget ?? null);
    return buildBoard(deps.sql, deps.boardTz, range, lag(), providers, targets);
  }, deps.boardCacheMs);
  const peopleCache = new PersonCache(
    (personId: string, month: string | null, providers: string[] | null) =>
      buildPersonDetail(deps.sql, deps.boardTz, personId, month, lag(), providers),
    deps.boardCacheMs,
  );

  const invalidateCaches = () => {
    boards.clear();
    peopleCache.clear();
  };

  const requireAdmin = (req: Request): Response | null => {
    if (!adminPassword) return fail("Admin is disabled: ADMIN_PASSWORD is not set", 503);
    const session = getAdminSession(req, adminPassword);
    if (!session.authenticated) return fail("Admin authentication required", 401);
    return null;
  };

  const sqlGate = new SqlGate();
  let eventCount = { at: 0, value: 0 };

  async function board(req: Request): Promise<Response> {
    const params = new URL(req.url).searchParams;
    const range = params.get("range") ?? "7d";
    if (!isRangeKey(range)) return fail(`range must be one of ${RANGES.join(", ")}`, 400);
    const parsedProviders = parseProvidersParam(params.getAll("providers"));
    if (!parsedProviders.ok) return fail(parsedProviders.error, 400);
    try {
      const cached = await boards.get(range, parsedProviders.providers);
      // The lag keeps moving while the rest of the board sits in the cache.
      return json({ ...cached, collectorLagSeconds: lag() } satisfies Board);
    } catch (error) {
      console.error(`[http] board ${range} failed: ${(error as Error).stack ?? error}`);
      return fail("the board could not be built, see the server log", 503);
    }
  }

  async function personEndpoint(req: Request & { params: { id: string } }): Promise<Response> {
    let rawId = "";
    try {
      rawId = decodeURIComponent(req.params.id ?? "");
    } catch {
      return fail("invalid person id encoding", 400);
    }
    const id = rawId.trim().toLowerCase();
    if (!isPersonId(id)) return fail(`invalid person id "${id}"`, 400);
    const params = new URL(req.url).searchParams;
    const parsedMonth = parseMonthParam(params.get("month"));
    if (!parsedMonth.ok) return fail(parsedMonth.error, 400);
    const parsedProviders = parseProvidersParam(params.getAll("providers"));
    if (!parsedProviders.ok) return fail(parsedProviders.error, 400);
    try {
      const detail = await peopleCache.get(id, parsedMonth.month, parsedProviders.providers);
      if (!detail) return fail(`person "${id}" not found`, 404);
      return json({ ...detail, collectorLagSeconds: lag() } satisfies PersonDetail);
    } catch (error) {
      console.error(`[http] person ${id} failed: ${(error as Error).stack ?? error}`);
      return fail("the user report could not be built, see the server log", 503);
    }
  }

  async function health(): Promise<Response> {
    let db = true;
    try {
      if (Date.now() - eventCount.at >= (deps.healthCacheMs ?? 30_000)) {
        await ensureRollupsFresh(deps.sql);
        const rows = await deps.sql`select coalesce(sum(total_events), 0)::bigint as n from events_bucket_rollup`;
        eventCount = { at: Date.now(), value: num(rows[0]?.n) };
      } else {
        await deps.sql`select 1`;
      }
    } catch {
      db = false;
    }
    const seconds = lag();
    const collectorOk = deps.collector === null || (seconds !== null && seconds <= HEALTHY_LAG_SECONDS);
    const body: Health = { ok: db && collectorOk, db, collectorLagSeconds: seconds, events: eventCount.value };
    // The status follows the database only: a proxy that is down is reported, not fatal.
    return json(body, db ? 200 : 503);
  }

  async function sqlEndpoint(req: Request): Promise<Response> {
    const roUrl = deps.roUrl;
    if (!roUrl) return fail("POST /api/sql is disabled: DATABASE_RO_URL is not set", 503);
    let text: unknown;
    try {
      const raw = await req.text();
      if (raw.length > MAX_SQL_BYTES) return fail("query too large", 413);
      text = (JSON.parse(raw) as { sql?: unknown } | null)?.sql;
    } catch {
      return fail('body must be JSON like {"sql": "select ..."}', 400);
    }
    if (typeof text !== "string") return fail('body must be JSON like {"sql": "select ..."}', 400);
    try {
      const limits = { timeoutMs: deps.sqlTimeoutMs, maxRows: deps.sqlMaxRows, maxBytes: deps.sqlMaxBytes };
      const query = text;
      return json(await sqlGate.run(() => runReadOnly(roUrl, query, limits)));
    } catch (error) {
      if (error instanceof SqlRequestError) return fail(error.message, error.status);
      console.error(`[http] sql failed: ${(error as Error).stack ?? error}`);
      return fail("query failed", 500);
    }
  }

  // ---------------------------------------------------------------- admin endpoints

  function adminSessionEndpoint(req: Request): Response {
    return json(getAdminSession(req, adminPassword) satisfies AdminSession);
  }

  async function adminLoginEndpoint(req: Request): Promise<Response> {
    if (!adminPassword) return fail("Admin is disabled: ADMIN_PASSWORD is not set", 503);
    const clientKey = loginLimiter.clientKey(req);
    if (loginLimiter.isLimited(clientKey)) {
      return fail("Too many failed login attempts. Try again in 15 minutes.", 429);
    }
    const body = await readJsonBody(req);
    if (!body || typeof body.password !== "string") return fail("password is required", 400);
    if (!verifyAdminPassword(body.password, adminPassword)) {
      loginLimiter.recordFailure(clientKey);
      return fail("Invalid admin passphrase", 401);
    }
    loginLimiter.reset(clientKey);
    const { token, expiresAtSec } = createSessionToken(adminPassword);
    const cookie = buildSessionCookieHeader(token, isSecureRequest(req));
    return json(
      {
        configured: true,
        authenticated: true,
        expiresAt: new Date(expiresAtSec * 1000).toISOString(),
      } satisfies AdminSession,
      200,
      { "Set-Cookie": cookie },
    );
  }

  function adminLogoutEndpoint(req: Request): Response {
    const cookie = buildClearCookieHeader(isSecureRequest(req));
    return json(
      {
        configured: adminPassword !== null,
        authenticated: false,
        expiresAt: null,
      } satisfies AdminSession,
      200,
      { "Set-Cookie": cookie },
    );
  }

  async function adminStateEndpoint(req: Request): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    try {
      const state = await buildAdminState(deps.sql, proxy, deps.boardTz, deps.subscriptionTarget ?? null);
      return json(state satisfies AdminState);
    } catch (error) {
      return adminErrorResponse(error, "admin state");
    }
  }

  async function adminTargetsPut(req: Request): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const body = await readJsonBody(req);
    if (!body || !("targets" in body)) return fail("targets field is required", 400);
    try {
      await saveSubscriptionTargets(deps.sql, body.targets as AdminTargetMap | null);
      invalidateCaches();
      const state = await buildAdminState(deps.sql, proxy, deps.boardTz, deps.subscriptionTarget ?? null);
      return json({ ok: true, targets: state.targets });
    } catch (error) {
      return adminErrorResponse(error, "admin targets");
    }
  }

  async function syncSubscriptionEndDate(provider: string, source: string) {
    if (!proxy) return { proxySynced: false, proxyError: null };
    try {
      const { errors } = await syncSubscriptionEndDatesToProxy(deps.sql, proxy, {
        onlyAccounts: [{ provider, source }],
      });
      return { proxySynced: errors.length === 0, proxyError: errors.join("; ") || null };
    } catch (err) {
      return { proxySynced: false, proxyError: err instanceof Error ? err.message : String(err) };
    }
  }

  async function adminSubscriptionUpsert(req: Request): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const body = await readJsonBody(req);
    if (!body) return fail("JSON body is required", 400);
    const provider = typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "";
    const source = typeof body.source === "string" ? body.source.trim() : "";
    if (!provider || !source) return fail("provider and source are required", 400);
    const monthlyCostUsd =
      body.monthlyCostUsd === null || body.monthlyCostUsd === undefined ? null : Number(body.monthlyCostUsd);
    const billingDay = body.billingDay === null || body.billingDay === undefined ? null : Number(body.billingDay);
    const plan = typeof body.plan === "string" ? body.plan : null;
    const note = typeof body.note === "string" ? body.note : null;
    try {
      let ignored: boolean;
      if (typeof body.ignored === "boolean") {
        ignored = body.ignored;
      } else {
        const existing = await deps.sql<{ ignored: boolean }[]>`
          select ignored from subscriptions where provider = ${provider} and source = ${source} limit 1`;
        ignored = existing[0]?.ignored === true;
      }
      await upsertSubscription(deps.sql, {
        provider,
        source,
        monthlyCostUsd,
        billingDay,
        plan,
        ignored,
        note,
      });
      await recomputeSubscriptionCosts(deps.sql);
      invalidateCaches();
      return json({ ok: true, ...(await syncSubscriptionEndDate(provider, source)) });
    } catch (error) {
      return adminErrorResponse(error, "admin subscription upsert");
    }
  }

  async function adminSubscriptionDelete(req: Request): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const body = await readJsonBody(req);
    if (!body) return fail("JSON body is required", 400);
    const provider = typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "";
    const source = typeof body.source === "string" ? body.source.trim() : "";
    if (!provider || !source) return fail("provider and source are required", 400);
    try {
      const deleted = await deleteSubscription(deps.sql, provider, source);
      if (deleted) {
        await recomputeSubscriptionCosts(deps.sql);
        invalidateCaches();
      }
      const sync = deleted ? await syncSubscriptionEndDate(provider, source) : { proxySynced: false, proxyError: null };
      return json({ ok: true, deleted, ...sync });
    } catch (error) {
      return adminErrorResponse(error, "admin subscription delete");
    }
  }

  async function adminSubscriptionCancel(req: Request): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const body = await readJsonBody(req);
    if (!body) return fail("JSON body is required", 400);
    const provider = typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "";
    const source = typeof body.source === "string" ? body.source.trim() : "";
    if (!provider || !source) return fail("provider and source are required", 400);
    if (typeof body.cancelled !== "boolean") return fail("cancelled (boolean) is required", 400);
    let cancelledAt: Date | null = null;
    if (body.cancelled) {
      if (typeof body.cancelledAt === "string" && body.cancelledAt.trim()) {
        cancelledAt = new Date(body.cancelledAt.trim());
        if (Number.isNaN(cancelledAt.getTime())) return fail("invalid cancelledAt timestamp", 400);
      } else {
        cancelledAt = new Date();
      }
    }
    try {
      const updated = await deps.sql.begin(async (tx) => {
        if (cancelledAt && body.expectedEndsDate !== undefined) {
          await tx`select 1 from subscriptions where provider = ${provider} and source = ${source} for update`;
          const account = (await listSubscriptions(tx)).find((s) => s.provider === provider && s.source === source);
          const { endMs } = billingCycleFor(cancelledAt.getTime(), account?.billingDay ?? null);
          const endsDate = new Date(endMs).toISOString().slice(0, 10);
          if (body.expectedEndsDate !== endsDate) {
            return fail(
              `Cancellation would end on ${endsDate}. The reminder expects ${body.expectedEndsDate}. Refresh the schedule.`,
              409,
            );
          }
        }
        return setSubscriptionCancelled(tx, provider, source, cancelledAt);
      });
      if (updated instanceof Response) return updated;
      const sync = await syncSubscriptionEndDate(provider, source);
      await recomputeSubscriptionCosts(deps.sql);
      invalidateCaches();
      const summary = (await listSubscriptions(deps.sql)).find(
        (s) => s.provider.toLowerCase() === provider && s.source === source,
      );
      return json({
        ok: true,
        provider: updated.provider,
        source: updated.source,
        cancelledAt: updated.cancelled_at,
        endsAt: summary?.endsAt ?? null,
        ...sync,
      } satisfies AdminCancelSubscriptionResult);
    } catch (error) {
      return adminErrorResponse(error, "admin subscription cancel");
    }
  }

  async function adminSubscriptionIgnore(req: Request): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const body = await readJsonBody(req);
    if (!body) return fail("JSON body is required", 400);
    const provider = typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "";
    const source = typeof body.source === "string" ? body.source.trim() : "";
    if (!provider || !source) return fail("provider and source are required", 400);
    if (typeof body.ignored !== "boolean") return fail("ignored (boolean) is required", 400);
    try {
      await setSubscriptionIgnored(deps.sql, provider, source, body.ignored);
      await recomputeSubscriptionCosts(deps.sql);
      invalidateCaches();
      return json({ ok: true });
    } catch (error) {
      return adminErrorResponse(error, "admin subscription ignore");
    }
  }

  async function adminSubscriptionSync(req: Request): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    try {
      let synced = false;
      let accounts = 0;
      let samplesStored = 0;
      let endDatesUpdated = 0;
      const errors: string[] = [];
      if (proxy) {
        const res = await syncQuotaHistory(deps.sql, proxy);
        synced = res.enabled;
        accounts = res.accounts;
        samplesStored = res.samplesStored;
        try {
          const endSync = await syncSubscriptionEndDatesToProxy(deps.sql, proxy, {
            historyAccounts: res.historyAccounts,
          });
          endDatesUpdated = endSync.updated;
          errors.push(...endSync.errors);
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }
      const recomputed = await recomputeSubscriptionCosts(deps.sql);
      invalidateCaches();
      return json({
        ok: true,
        synced,
        accounts: accounts || recomputed.accounts,
        samplesStored,
        eventsUpdated: recomputed.eventsUpdated,
        endDatesUpdated,
        errors,
      } satisfies AdminSyncSubscriptionsResult);
    } catch (error) {
      return adminErrorResponse(error, "admin subscription sync");
    }
  }

  async function adminSubscriptionCard(req: Request): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const body = await readJsonBody(req);
    if (!body) return fail("JSON body is required", 400);
    const provider = typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "";
    const source = typeof body.source === "string" ? body.source.trim() : "";
    if (!provider || !source) return fail("provider and source are required", 400);
    if (body.paymentCardId !== null && typeof body.paymentCardId !== "string") {
      return fail("paymentCardId must be a string or null", 400);
    }
    try {
      await setSubscriptionPaymentCard(deps.sql, provider, source, body.paymentCardId);
      return json({ ok: true });
    } catch (error) {
      return adminErrorResponse(error, "admin subscription card");
    }
  }

  async function adminPaymentCardCreate(req: Request): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const body = await readJsonBody(req);
    if (!body) return fail("JSON body is required", 400);
    try {
      const card = await createPaymentCard(deps.sql, {
        brand: body.brand,
        last4: body.last4,
        label: body.label,
      });
      return json({ ok: true, card });
    } catch (error) {
      return adminErrorResponse(error, "admin payment card create");
    }
  }

  async function adminPaymentCardPatch(req: Request & { params: { id: string } }): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const id = decodeURIComponent(req.params.id ?? "").trim();
    const body = await readJsonBody(req);
    if (!id || !body) return fail("payment card id and JSON body are required", 400);
    try {
      const card = await updatePaymentCard(deps.sql, id, body);
      return json({ ok: true, card });
    } catch (error) {
      return adminErrorResponse(error, "admin payment card update");
    }
  }

  async function adminPaymentCardDelete(req: Request & { params: { id: string } }): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const id = decodeURIComponent(req.params.id ?? "").trim();
    if (!id) return fail("payment card id is required", 400);
    try {
      const card = await deletePaymentCard(deps.sql, id);
      return json({ ok: true, card });
    } catch (error) {
      return adminErrorResponse(error, "admin payment card delete");
    }
  }

  async function adminPaymentCardAccountsPut(req: Request & { params: { id: string } }): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const id = decodeURIComponent(req.params.id ?? "").trim();
    const body = await readJsonBody(req);
    if (!id || !body || !Array.isArray(body.accounts)) {
      return fail("payment card id and accounts array are required", 400);
    }
    try {
      const accounts = body.accounts.map((entry) => {
        if (!entry || typeof entry !== "object") {
          throw new UsageError("each account must be an object with provider and source");
        }
        const { provider, source } = entry as { provider?: unknown; source?: unknown };
        if (typeof provider !== "string" || typeof source !== "string") {
          throw new UsageError("each account must have string provider and source");
        }
        return { provider, source };
      });
      const result = await assignPaymentCardAccounts(deps.sql, id, accounts);
      return json({ ok: true, ...result });
    } catch (error) {
      return adminErrorResponse(error, "admin payment card accounts");
    }
  }

  async function adminHolderCreate(req: Request): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const body = await readJsonBody(req);
    if (!body || typeof body.name !== "string") return fail("name is required", 400);
    try {
      const holder = await addHolder(deps.sql, {
        name: body.name,
        isRemainder: body.isRemainder === true,
        note: typeof body.note === "string" ? body.note : null,
      });
      invalidateCaches();
      return json({ ok: true, holder });
    } catch (error) {
      return adminErrorResponse(error, "admin holder create");
    }
  }

  async function adminHolderPatch(req: Request & { params: { id: string } }): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const id = decodeURIComponent(req.params.id ?? "").trim();
    const body = await readJsonBody(req);
    if (!id || !body) return fail("holder id and JSON body are required", 400);
    try {
      let holder = null;
      if (typeof body.name === "string" && body.name.trim()) {
        holder = await renameHolder(deps.sql, id, body.name);
      }
      if (typeof body.isRemainder === "boolean") {
        holder = await setRemainderHolder(deps.sql, body.isRemainder ? (holder?.id ?? id) : null);
      }
      invalidateCaches();
      return json({ ok: true, holder });
    } catch (error) {
      return adminErrorResponse(error, "admin holder update");
    }
  }

  async function adminHolderDelete(req: Request & { params: { id: string } }): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const id = decodeURIComponent(req.params.id ?? "").trim();
    if (!id) return fail("holder id is required", 400);
    try {
      const holder = await deleteHolder(deps.sql, id);
      invalidateCaches();
      return json({ ok: true, holder });
    } catch (error) {
      return adminErrorResponse(error, "admin holder delete");
    }
  }

  async function adminHolderRemainder(req: Request): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const body = await readJsonBody(req);
    if (!body || !("holderId" in body)) return fail("holderId (string or null) is required", 400);
    const holderId = typeof body.holderId === "string" && body.holderId.trim() ? body.holderId.trim() : null;
    try {
      const holder = await setRemainderHolder(deps.sql, holderId);
      invalidateCaches();
      return json({ ok: true, holder });
    } catch (error) {
      return adminErrorResponse(error, "admin holder remainder");
    }
  }

  async function adminHolderSetAllocation(req: Request): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const body = await readJsonBody(req);
    if (!body) return fail("JSON body is required", 400);
    const holderId = typeof body.holderId === "string" ? body.holderId.trim() : "";
    const provider = typeof body.provider === "string" ? body.provider.trim() : "";
    const seats = Number(body.seats);
    if (!holderId || !provider || !Number.isFinite(seats)) {
      return fail("holderId, provider, and numeric seats are required", 400);
    }
    const effectiveFrom =
      typeof body.effectiveFrom === "string" && body.effectiveFrom.trim()
        ? body.effectiveFrom.trim()
        : todayInTz(Date.now(), deps.boardTz);
    try {
      const result = await setHolderAllocation(deps.sql, {
        holder: holderId,
        provider,
        seats,
        effectiveFrom,
        note: typeof body.note === "string" ? body.note : null,
      });
      invalidateCaches();
      return json({ ok: true, result });
    } catch (error) {
      return adminErrorResponse(error, "admin holder set allocation");
    }
  }

  async function adminHolderTransfer(req: Request): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const body = await readJsonBody(req);
    if (!body) return fail("JSON body is required", 400);
    const fromHolder = typeof body.fromHolderId === "string" ? body.fromHolderId.trim() : "";
    const toHolder = typeof body.toHolderId === "string" ? body.toHolderId.trim() : "";
    const provider = typeof body.provider === "string" ? body.provider.trim() : "";
    const seats = Number(body.seats);
    if (!fromHolder || !toHolder || !provider || !Number.isFinite(seats)) {
      return fail("fromHolderId, toHolderId, provider, and numeric seats are required", 400);
    }
    const effectiveFrom =
      typeof body.effectiveFrom === "string" && body.effectiveFrom.trim()
        ? body.effectiveFrom.trim()
        : todayInTz(Date.now(), deps.boardTz);
    try {
      const result = await transferHolderAllocation(deps.sql, {
        from: fromHolder,
        to: toHolder,
        provider,
        seats,
        effectiveFrom,
        note: typeof body.note === "string" ? body.note : null,
      });
      invalidateCaches();
      return json({ ok: true, result });
    } catch (error) {
      return adminErrorResponse(error, "admin holder transfer");
    }
  }

  async function adminKeyCreate(req: Request): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    if (!proxy) return fail("Proxy is not configured (PROXY_URL / PROXY_MANAGEMENT_KEY)", 503);
    const body = await readJsonBody(req);
    let owner: string | { personId: string };
    if (typeof body?.personId === "string" && body.personId.trim() && body.personName === undefined) {
      owner = { personId: body.personId };
    } else if (typeof body?.personName === "string" && body.personName.trim() && body.personId === undefined) {
      owner = body.personName;
    } else {
      return fail("Provide exactly one of personId or personName", 400);
    }
    try {
      const added = await addKey(deps.sql, proxy, owner, {
        label: typeof body.label === "string" && body.label.trim() ? body.label.trim() : null,
        allowFirstKey: body.allowFirstKey === true,
      });
      invalidateCaches();
      return json({
        ok: true,
        person: added.person,
        key: added.key,
        keyHash: added.keyHash,
        proxyKeysBefore: added.proxyKeysBefore,
        proxyKeysAfter: added.proxyKeysAfter,
      } satisfies AdminAddKeyResult);
    } catch (error) {
      return adminErrorResponse(error, "admin key create");
    }
  }

  async function adminKeyRevoke(req: Request): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    if (!proxy) return fail("Proxy is not configured (PROXY_URL / PROXY_MANAGEMENT_KEY)", 503);
    const body = await readJsonBody(req);
    if (!body || typeof body.personId !== "string" || !body.personId.trim()) {
      return fail("personId is required", 400);
    }
    try {
      const res = await revokeKeys(deps.sql, proxy, body.personId, body.force === true);
      invalidateCaches();
      return json({
        ok: true,
        removedFromProxy: res.removedFromProxy.length,
        markedRevoked: res.revoked,
        proxyKeysAfter: res.proxyKeysAfter,
      } satisfies AdminRevokeKeyResult);
    } catch (error) {
      return adminErrorResponse(error, "admin key revoke");
    }
  }

  async function adminKeyDrop(req: Request): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    if (!proxy) return fail("Proxy is not configured (PROXY_URL / PROXY_MANAGEMENT_KEY)", 503);
    const body = await readJsonBody(req);
    if (!body || typeof body.keyHash !== "string" || !body.keyHash.trim()) {
      return fail("keyHash is required", 400);
    }
    try {
      const res = await dropProxyKey(deps.sql, proxy, body.keyHash, body.force === true);
      invalidateCaches();
      return json({
        ok: true,
        removedFromProxy: res.removedFromProxy.length,
        markedRevoked: res.revoked,
        proxyKeysAfter: res.proxyKeysAfter,
      } satisfies AdminRevokeKeyResult);
    } catch (error) {
      return adminErrorResponse(error, "admin key drop");
    }
  }

  async function adminPersonRename(req: Request & { params: { id: string } }): Promise<Response> {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const id = decodeURIComponent(req.params.id ?? "").trim();
    const body = await readJsonBody(req);
    if (!id || !body || typeof body.name !== "string") return fail("person id and name are required", 400);
    try {
      const person = await renamePerson(deps.sql, id, body.name);
      invalidateCaches();
      return json({ ok: true, person });
    } catch (error) {
      return adminErrorResponse(error, "admin person rename");
    }
  }

  const methodNotAllowed = () => fail("method not allowed", 405);

  return Bun.serve({
    hostname: deps.host,
    port: deps.port,
    idleTimeout: 60,
    development: deps.development ?? false,
    routes: {
      "/": deps.index,
      "/people/:id": deps.index,
      "/people/:id/": deps.index,
      "/settings": deps.index,
      "/settings/": deps.index,
      [BOARD_PATH]: { GET: board, POST: methodNotAllowed },
      [`${PERSON_PATH}/:id`]: { GET: personEndpoint, POST: methodNotAllowed },
      "/api/health": { GET: health },
      "/api/sql": { POST: sqlEndpoint, GET: methodNotAllowed },
      [`${ADMIN_PATH}/session`]: { GET: adminSessionEndpoint },
      [`${ADMIN_PATH}/login`]: { POST: adminLoginEndpoint },
      [`${ADMIN_PATH}/logout`]: { POST: adminLogoutEndpoint },
      [`${ADMIN_PATH}/state`]: { GET: adminStateEndpoint },
      [`${ADMIN_PATH}/targets`]: { PUT: adminTargetsPut },
      [`${ADMIN_PATH}/subscriptions`]: { PUT: adminSubscriptionUpsert, DELETE: adminSubscriptionDelete },
      [`${ADMIN_PATH}/subscriptions/cancel`]: { POST: adminSubscriptionCancel },
      [`${ADMIN_PATH}/subscriptions/ignore`]: { POST: adminSubscriptionIgnore },
      [`${ADMIN_PATH}/subscriptions/card`]: { POST: adminSubscriptionCard },
      [`${ADMIN_PATH}/subscriptions/sync`]: { POST: adminSubscriptionSync },
      [`${ADMIN_PATH}/payment-cards`]: { POST: adminPaymentCardCreate },
      [`${ADMIN_PATH}/payment-cards/:id`]: { PATCH: adminPaymentCardPatch, DELETE: adminPaymentCardDelete },
      [`${ADMIN_PATH}/payment-cards/:id/accounts`]: { PUT: adminPaymentCardAccountsPut },
      [`${ADMIN_PATH}/holders`]: { POST: adminHolderCreate },
      [`${ADMIN_PATH}/holders/remainder`]: { POST: adminHolderRemainder },
      [`${ADMIN_PATH}/holders/allocations`]: { POST: adminHolderSetAllocation },
      [`${ADMIN_PATH}/holders/transfer`]: { POST: adminHolderTransfer },
      [`${ADMIN_PATH}/holders/:id`]: { PATCH: adminHolderPatch, DELETE: adminHolderDelete },
      [`${ADMIN_PATH}/keys`]: { POST: adminKeyCreate },
      [`${ADMIN_PATH}/keys/revoke`]: { POST: adminKeyRevoke },
      [`${ADMIN_PATH}/keys/drop`]: { POST: adminKeyDrop },
      [`${ADMIN_PATH}/people/:id`]: { PATCH: adminPersonRename },
      "/api/*": () => fail("not found", 404),
    },
    fetch() {
      return new Response("Not found", { status: 404 });
    },
    error(error) {
      console.error(`[http] ${error.stack ?? error}`);
      return fail("internal error", 500);
    },
  });
}
