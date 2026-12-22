// Loads LiteLLM's public price list into `model_prices`.
// How a model finds its price is decided in SQL: see the `model_pricing` view.

import { getMeta, setMeta, type Db } from "./db.ts";

const REFRESHED_KEY = "prices.refreshed_at";
const HOUR_MS = 3_600_000;
const DEFAULT_UNPRICED_REFRESH_HOURS = 1;
const DEFAULT_NUDGE_COOLDOWN_MS = 5 * 60_000;

export interface PriceRefreshOptions {
  /** Retry interval in hours while any seen model is unpriced (default: min(everyHours, 1)). */
  unpricedEveryHours?: number;
  /** How often the background timer checks staleness (default: 1 hour). */
  checkIntervalMs?: number;
  /** Minimum delay between nudge-triggered checks (default: 5 minutes). */
  nudgeCooldownMs?: number;
  /** Called after a refresh inserts or updates at least one model price. */
  onChanged?: (result: { models: number; changed: number }) => void;
  log?: (message: string) => void;
}

export interface PriceRefreshHandle {
  /** Re-checks whether unpriced models warrant an earlier LiteLLM refresh (throttled). */
  nudge: () => void;
  stop: () => void;
}

interface PriceRow {
  id: string;
  provider: string | null;
  mode: string | null;
  input_cost_per_token: number | null;
  output_cost_per_token: number | null;
  cache_read_input_token_cost: number | null;
  cache_creation_input_token_cost: number | null;
  cache_creation_input_token_cost_above_1hr: number | null;
  output_cost_per_reasoning_token: number | null;
  fast_multiplier: number | null;
  raw: Record<string, unknown>;
}

function cost(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Picks the fields Slopboard prices with out of LiteLLM's file. */
export function parsePriceFile(file: unknown): PriceRow[] {
  if (!isObject(file)) throw new Error("price file is not a JSON object");
  // Keyed by lower-cased id; the first of any ids that collide wins.
  const rows = new Map<string, PriceRow>();
  for (const [key, entry] of Object.entries(file)) {
    const id = key.toLowerCase();
    // "sample_spec" documents the format and is not a model.
    if (id === "sample_spec" || !isObject(entry) || rows.has(id)) continue;
    const extra = isObject(entry.provider_specific_entry) ? entry.provider_specific_entry : {};
    const fast = cost(extra.fast);
    rows.set(id, {
      id,
      provider: typeof entry.litellm_provider === "string" ? entry.litellm_provider : null,
      mode: typeof entry.mode === "string" ? entry.mode : null,
      input_cost_per_token: cost(entry.input_cost_per_token),
      output_cost_per_token: cost(entry.output_cost_per_token),
      cache_read_input_token_cost: cost(entry.cache_read_input_token_cost),
      cache_creation_input_token_cost: cost(entry.cache_creation_input_token_cost),
      cache_creation_input_token_cost_above_1hr: cost(entry.cache_creation_input_token_cost_above_1hr),
      output_cost_per_reasoning_token: cost(entry.output_cost_per_reasoning_token),
      fast_multiplier: fast !== null && fast > 0 ? fast : null,
      raw: entry,
    });
  }
  if (rows.size === 0) throw new Error("price file has no models");
  return [...rows.values()];
}

/**
 * Downloads the price list and upserts it. Models that disappeared from the
 * file keep their last known price, so old events do not silently lose theirs.
 */
export async function refreshPrices(sql: Db, url: string): Promise<{ models: number; changed: number }> {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`price list: HTTP ${res.status} from ${url}`);
  const rows = parsePriceFile(await res.json());

  let changed = 0;
  await sql.begin(async (tx) => {
    for (let i = 0; i < rows.length; i += 250) {
      const chunk = rows.slice(i, i + 250);
      const res = await tx`
        insert into model_prices ${tx(chunk)}
        on conflict (id) do update set
          provider = excluded.provider,
          mode = excluded.mode,
          input_cost_per_token = excluded.input_cost_per_token,
          output_cost_per_token = excluded.output_cost_per_token,
          cache_read_input_token_cost = excluded.cache_read_input_token_cost,
          cache_creation_input_token_cost = excluded.cache_creation_input_token_cost,
          cache_creation_input_token_cost_above_1hr = excluded.cache_creation_input_token_cost_above_1hr,
          output_cost_per_reasoning_token = excluded.output_cost_per_reasoning_token,
          fast_multiplier = excluded.fast_multiplier,
          raw = excluded.raw,
          updated_at = now()
        where model_prices.raw is distinct from excluded.raw
        returning id`;
      changed += res.length;
    }
  });
  await setMeta(sql, REFRESHED_KEY, new Date().toISOString());
  return { models: rows.length, changed };
}

async function hasUnpricedModels(sql: Db): Promise<boolean> {
  const [row] = await sql<{ has_unpriced: boolean }[]>`
    select exists (
      select 1 from model_pricing where price_source is null and model <> 'unknown'
    ) as has_unpriced`;
  return row?.has_unpriced === true;
}

/**
 * Refreshes now if the list is older than `everyHours` — or older than
 * `unpricedEveryHours` (default 1 h) while any seen model is unpriced — then
 * keeps checking hourly.
 */
export function schedulePriceRefresh(
  sql: Db,
  url: string,
  everyHours: number,
  options: PriceRefreshOptions | ((message: string) => void) = {},
): PriceRefreshHandle {
  const opts: PriceRefreshOptions = typeof options === "function" ? { log: options } : options;
  const log = opts.log ?? ((m: string) => console.log(`[prices] ${m}`));
  const unpricedEveryHours = Math.min(everyHours, opts.unpricedEveryHours ?? DEFAULT_UNPRICED_REFRESH_HOURS);
  const checkIntervalMs = opts.checkIntervalMs ?? HOUR_MS;
  const nudgeCooldownMs = opts.nudgeCooldownMs ?? DEFAULT_NUDGE_COOLDOWN_MS;

  let busy = false;
  let stopped = false;
  let lastCheckAt = 0;

  const check = async () => {
    if (busy || stopped) return;
    busy = true;
    lastCheckAt = Date.now();
    try {
      const last = await getMeta<string>(sql, REFRESHED_KEY);
      const ageHours = (Date.now() - Date.parse(last ?? "")) / HOUR_MS;
      // Never refreshed, or an unreadable timestamp: both mean "do it now".
      const due = !(ageHours < everyHours);
      const retryForUnpriced = !due && !(ageHours < unpricedEveryHours) && (await hasUnpricedModels(sql));
      if (due || retryForUnpriced) {
        const res = await refreshPrices(sql, url);
        log(
          `loaded ${res.models} models from LiteLLM, ${res.changed} new or changed${retryForUnpriced ? " (unpriced models present)" : ""}`,
        );
        if (res.changed > 0 && !stopped) opts.onChanged?.(res);
      }
    } catch (error) {
      log(`refresh failed, keeping the prices already stored: ${(error as Error).message}`);
    } finally {
      busy = false;
    }
  };
  void check();
  const timer = setInterval(() => void check(), checkIntervalMs);
  return {
    nudge: () => {
      if (stopped || busy) return;
      if (Date.now() - lastCheckAt < nudgeCooldownMs) return;
      void check();
    },
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
