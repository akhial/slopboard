import type { LiveEvent, SpeedUsage } from "../shared/api.ts";
import { codexSpeed } from "../shared/codex.ts";

// Both reports already scope "base" by period, provider and (on profiles) owner.
// Use successes, not distinct traces: one Codex connection can span many turns.
export const CODEX_SPEEDS_SQL = `
  coalesce((
    select json_agg(t order by model, speed) from (
      select requested_model as model, forwarded_speed as speed,
             sum(ok_events) as requests, sum(ok_tokens) as tokens,
             sum(ttft_sum_ms) as "firstTokenMs", sum(ttft_count) as "timedRequests"
      from base
      where provider_lower = 'codex' and ok_events > 0
      group by 1, 2
    ) t
  ), '[]'::json)`;

export type ModelSpeedUsage = SpeedUsage & { model: string };

export function speedsByModel(rows: ModelSpeedUsage[]): Map<string, SpeedUsage[]> {
  const byModel = new Map<string, SpeedUsage[]>();
  for (const { model, ...usage } of rows) {
    const group = byModel.get(model) ?? [];
    group.push(usage);
    byModel.set(model, group);
  }
  return byModel;
}

export const RECENT_TIER_SQL = `e.provider,
  codex_forwarded_speed(e.effective_service_tier, e.service_tier) as forwarded_speed`;

export function recentCodex(row: Record<string, unknown>): LiveEvent["codex"] {
  if (String(row.provider).toLowerCase() !== "codex") return null;
  return { speed: codexSpeed(typeof row.forwarded_speed === "string" ? row.forwarded_speed : null) };
}
