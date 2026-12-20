import type { CodexAttributionReport } from "../shared/api.ts";
import type { CodexAccount, CodexPeriod } from "./codex-attribution.ts";
import type { Db } from "./db.ts";
import type { TierSegment } from "./subscriptions.ts";

/** Written under the same lock and transaction as the corresponding event costs. */
export class CodexMeter {
  private changes: { source: string; after: number | null; periods: CodexPeriod[] }[] = [];

  constructor(
    private readonly from: number | null,
    private readonly full: boolean,
  ) {}

  account(source: string, plan: string, segments: TierSegment[], after: number | null): CodexAccount {
    const periods: CodexPeriod[] = [];
    this.changes.push({ source, after, periods });
    return { plan, segments, applyFromMs: this.from, periods };
  }

  get dirty() {
    return this.full || this.changes.length > 0;
  }

  async write(tx: Db) {
    if (this.full) await tx`delete from codex_quota_periods`;
    for (const { source, after, periods } of this.changes) {
      if (!this.full) {
        await tx`delete from codex_quota_periods where source = ${source} and ended_at > ${after === null ? "-infinity" : new Date(after).toISOString()}`;
      }
      for (let i = 0; i < periods.length; i += 500) {
        const rows = periods.slice(i, i + 500).map((p) => ({
          source,
          started_at: new Date(p.startMs).toISOString(),
          ended_at: new Date(p.endMs).toISOString(),
          status: p.status,
          points: p.points,
          gap_points: p.gap,
          cost_usd: p.costUsd,
          api_usd: p.apiUsd,
          applied: p.applied,
        }));
        await tx`insert into codex_quota_periods ${tx(rows)}`;
      }
    }
  }
}

export async function codexReport(sql: Db, since: Date, now: Date): Promise<CodexAttributionReport | null> {
  const rows = await sql<
    {
      source: string;
      started_at: Date;
      ended_at: Date;
      status: CodexPeriod["status"];
      points: number;
      gap_points: number;
      cost_usd: number;
      api_usd: number;
      applied: boolean;
    }[]
  >`
    select source, started_at, ended_at, status, points, gap_points, cost_usd, api_usd, applied
    from codex_quota_periods
    where ended_at >= ${since.toISOString()} and ended_at <= ${now.toISOString()}
    order by source, ended_at, started_at`;
  if (!rows.length) return null;
  const report: CodexAttributionReport = {
    observedUsd: 0,
    modeledUsd: 0,
    apiUsd: 0,
    unexplainedUsd: 0,
    idleUsd: 0,
    pendingUsd: 0,
    appliedUsd: 0,
    checkedPoints: 0,
    appliedPoints: 0,
    periods: [],
  };
  let lastSource: string | null = null;
  for (const r of rows) {
    const gapUsd = r.cost_usd * (r.gap_points / r.points);
    report.observedUsd += r.cost_usd;
    if (r.status === "modeled") {
      report.modeledUsd += r.cost_usd;
      report.checkedPoints += r.points;
      report.apiUsd += r.api_usd;
      report.unexplainedUsd += gapUsd;
      if (r.applied) {
        report.appliedPoints += r.points;
        report.appliedUsd += gapUsd;
      }
    } else if (r.status === "idle") report.idleUsd += gapUsd;
    else if (r.status === "pending") report.pendingUsd += r.cost_usd;
    if (gapUsd <= 0) continue;
    const start = r.started_at.toISOString();
    const end = r.ended_at.toISOString();
    const idle = r.status === "idle";
    const last = report.periods.at(-1);
    if (last && r.source === lastSource && last.end === start && idle === last.idle && r.applied === last.applied) {
      last.end = end;
      last.points += r.points;
      last.gapPoints += r.gap_points;
      last.gapUsd += gapUsd;
    } else {
      report.periods.push({ start, end, points: r.points, gapPoints: r.gap_points, gapUsd, idle, applied: r.applied });
    }
    lastSource = r.source;
  }
  // Simultaneous polls on different accounts can have identical timestamps.
  // Show one total per time span and treatment, without exposing identifiers.
  const spans = new Map<string, CodexAttributionReport["periods"][number]>();
  for (const p of report.periods) {
    const key = `${p.start}-${p.end}-${p.idle}-${p.applied}`;
    const existing = spans.get(key);
    if (existing) {
      existing.points += p.points;
      existing.gapPoints += p.gapPoints;
      existing.gapUsd += p.gapUsd;
    } else spans.set(key, p);
  }
  report.periods = [...spans.values()];
  report.periods.sort((a, b) => b.gapUsd - a.gapUsd || b.end.localeCompare(a.end));
  report.periods = report.periods.slice(0, 5);
  return report;
}
