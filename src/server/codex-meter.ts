import type { CodexAccount } from "./codex-attribution.ts";
import type { Db } from "./db.ts";
import type { TierSegment } from "./subscriptions.ts";

/** Keep only the quota missing from event rollups. Write under the same
 * lock and transaction as the corresponding event costs. */
export class CodexMeter {
  private changes: { source: string; after: number | null; gaps: Map<number, number> }[] = [];

  constructor(private readonly full: boolean) {}

  account(source: string, plan: string, segments: TierSegment[], after: number | null): CodexAccount {
    const gaps = new Map<number, number>();
    this.changes.push({ source, after, gaps });
    return { plan, segments, gaps };
  }

  get dirty() {
    return this.full || this.changes.length > 0;
  }

  async write(tx: Db) {
    if (this.full) await tx`delete from codex_quota_gaps`;
    for (const { source, after, gaps } of this.changes) {
      // Late traffic can close an earlier gap, including when the replay
      // produces no new gaps at all.
      if (!this.full) {
        await tx`delete from codex_quota_gaps
                 where source = ${source} and ts > ${after === null ? "-infinity" : new Date(after).toISOString()}`;
      }
      const rows = Array.from(gaps, ([at, points]) => ({ source, ts: new Date(at).toISOString(), points }));
      for (let i = 0; i < rows.length; i += 500) {
        await tx`insert into codex_quota_gaps ${tx(rows.slice(i, i + 500))}`;
      }
    }
  }
}
