// The HTTP surface: the three endpoints of src/shared/api.ts plus the UI.

import type { Server } from "bun";
import {
  BOARD_PATH,
  PERSON_PATH,
  type ApiError,
  type Board,
  type Health,
  type PersonDetail,
  type RangeKey,
} from "../shared/api.ts";
import { BoardCache, buildBoard, isRangeKey, parseProvidersParam, RANGES } from "./board.ts";
import type { Collector } from "./collector.ts";
import { num, type Db } from "./db.ts";
import { buildPersonDetail, isPersonId, parseMonthParam, PersonCache } from "./person.ts";
import { ensureRollupsFresh } from "./rollups.ts";
import { runReadOnly, SqlGate, SqlRequestError } from "./sqlapi.ts";
import type { SubscriptionTargets, TargetRange } from "./subscription-plan.ts";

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
  /** How long /api/health reuses its count of events. */
  healthCacheMs?: number;
  development?: boolean;
}

/** The collector counts as healthy while the proxy answered within this long. */
const HEALTHY_LAG_SECONDS = 120;
const MAX_SQL_BYTES = 100_000;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function fail(error: string, status: number): Response {
  return json({ error } satisfies ApiError, status);
}

export function startServer(deps: ServerDeps): Server<undefined> {
  const lag = () => deps.collector?.lagSeconds() ?? null;
  const boards = new BoardCache(
    (range: RangeKey, providers: string[] | null) =>
      buildBoard(deps.sql, deps.boardTz, range, lag(), providers, deps.subscriptionTarget ?? null),
    deps.boardCacheMs,
  );
  const peopleCache = new PersonCache(
    (personId: string, month: string | null, providers: string[] | null) =>
      buildPersonDetail(deps.sql, deps.boardTz, personId, month, lag(), providers),
    deps.boardCacheMs,
  );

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
      [BOARD_PATH]: { GET: board, POST: methodNotAllowed },
      [`${PERSON_PATH}/:id`]: { GET: personEndpoint, POST: methodNotAllowed },
      "/api/health": { GET: health },
      "/api/sql": { POST: sqlEndpoint, GET: methodNotAllowed },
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
