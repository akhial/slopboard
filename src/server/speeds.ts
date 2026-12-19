import type { LiveEvent, SpeedUsage } from "../shared/api.ts";
import { codexSpeed } from "../shared/codex.ts";

// Both reports already scope "base" by period, provider and (on profiles) owner.
// Use successes, not distinct traces: one Codex connection can span many turns.
export const CODEX_SPEEDS_SQL = `
  coalesce((
    select json_agg(t order by model, speed, requested, forwarded, reported) from (
      select requested_model as model, coalesce(nullif(speed, ''), 'unknown') as speed,
             requested_tier as requested, forwarded_tier as forwarded, reported_tier as reported,
             sum(ok_events) as requests, sum(ok_tokens) as tokens,
             sum(confirmed_events) as confirmed, sum(ttft_sum_ms) as "firstTokenMs",
             sum(ttft_count) as "timedRequests"
      from base
      where provider_lower = 'codex' and ok_events > 0
      group by 1, 2, 3, 4, 5
    ) t
  ), '[]'::json)`;

export type ModelSpeedUsage = Omit<SpeedUsage, "requested" | "forwarded" | "reported"> & {
  model: string;
  requested: string;
  forwarded: string;
  reported: string;
};

export function speedsByModel(rows: ModelSpeedUsage[]): Map<string, SpeedUsage[]> {
  const byModel = new Map<string, SpeedUsage[]>();
  for (const { model, ...usage } of rows) {
    const group = byModel.get(model) ?? [];
    group.push({
      ...usage,
      requested: codexSpeed(usage.requested),
      forwarded: codexSpeed(usage.forwarded),
      reported: codexSpeed(usage.reported),
    });
    byModel.set(model, group);
  }
  return byModel;
}

export const RECENT_TIER_SQL = `e.provider, e.speed, e.service_tier, e.effective_service_tier,
  coalesce(e.response_service_tier, e.upstream_service_tier) as reported_tier`;

export function recentCodex(row: Record<string, unknown>): LiveEvent["codex"] {
  if (String(row.provider).toLowerCase() !== "codex") return null;
  return {
    speed: codexSpeed(typeof row.speed === "string" ? row.speed : null),
    requested: typeof row.service_tier === "string" ? row.service_tier : null,
    effective: typeof row.effective_service_tier === "string" ? row.effective_service_tier : null,
    reported: typeof row.reported_tier === "string" ? row.reported_tier : null,
  };
}
