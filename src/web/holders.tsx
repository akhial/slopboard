import type { HolderOverview, HolderPoolBalance, HolderSummary } from "../shared/api.ts";
import { Icon } from "./art.tsx";
import { providerLabel } from "./data.ts";
import { dayLabel, pct, usd } from "./format.ts";

function formatSeats(seats: number): string {
  if (Number.isInteger(seats)) return String(seats);
  return seats.toFixed(2).replace(/\.?0+$/, "");
}

function poolStatus(pool: HolderPoolBalance, remainderName: string | null): { text: string; tone: "danger" | "warn" | "ok" } {
  if (pool.overAllocatedSeats > 0) {
    return { text: `Over by ${formatSeats(pool.overAllocatedSeats)}`, tone: "danger" };
  }
  if (pool.continuingDeficitSeats > 0) {
    return { text: `Drops to ${formatSeats(pool.continuingSeats)}`, tone: "warn" };
  }
  if (!remainderName && pool.remainderSeats > 0) {
    return { text: `${formatSeats(pool.remainderSeats)} unassigned`, tone: "warn" };
  }
  if (remainderName && pool.remainderSeats > 0) {
    return { text: `${remainderName} +${formatSeats(pool.remainderSeats)}`, tone: "ok" };
  }
  return { text: "Balanced", tone: "ok" };
}

function HolderRow({ holder, total }: { holder: HolderSummary; total: number }) {
  const share = total > 0 ? holder.monthlyCostUsd / total : null;
  const caption = holder.providers.length
    ? holder.providers.map((p) => `${providerLabel(p.provider)} ${formatSeats(p.seats)}`).join(" · ")
    : holder.isRemainder
      ? "No unallocated seats"
      : "No active quota";

  return (
    <li>
      <details>
        <summary className="sp-grid sp-holder-grid" title={holder.name}>
          <span className="sp-name">
            <span className="sp-holder-badge" data-remainder={holder.isRemainder || undefined} aria-hidden="true">
              {holder.name.slice(0, 1).toUpperCase()}
            </span>
            <span>
              <b>
                {holder.name}
                {holder.isRemainder && <em className="sp-holder-tag">Remainder</em>}
              </b>
              <small>{caption}</small>
            </span>
          </span>
          <span className="sp-share">
            <i aria-hidden="true">{share !== null && <i style={{ width: `${Math.min(100, share * 100)}%` }} />}</i>
            <span>
              <span className="sr-only">Share </span>
              {share === null ? "–" : pct(share)}
            </span>
          </span>
          <span className="sp-holder-pills">
            {holder.providers.length ? (
              holder.providers.map((p) => (
                <span className="sp-holder-pill" key={p.provider} data-provider={p.provider}>
                  <i aria-hidden="true" />
                  {providerLabel(p.provider)} <b>{formatSeats(p.seats)}</b>
                </span>
              ))
            ) : (
              <span className="sp-holder-muted">–</span>
            )}
          </span>
          <strong>{usd(holder.monthlyCostUsd)}/mo</strong>
          <Icon name="chevron" />
        </summary>
        <div className="sp-details">
          {holder.providers.length > 0 ? (
            <dl>
              {holder.providers.map((p) => (
                <div key={p.provider}>
                  <dt>{providerLabel(p.provider)}</dt>
                  <dd>
                    {formatSeats(p.seats)} seat{p.seats === 1 ? "" : "s"} · {usd(p.monthlyCostUsd)}/mo
                  </dd>
                  <p>
                    {p.poolShare !== null ? `${pct(p.poolShare)} of pool` : "Pool inactive"}
                    {p.isRemainder ? " · Auto remainder" : p.effectiveFrom ? ` · Since ${dayLabel(p.effectiveFrom, false)}` : ""}
                  </p>
                </div>
              ))}
            </dl>
          ) : (
            <p>{holder.isRemainder ? "Absorbs any unallocated seats across pools." : "No seats currently assigned."}</p>
          )}
          {holder.note && <p>{holder.note}</p>}
        </div>
      </details>
    </li>
  );
}

export function HoldersLedger({ overview }: { overview: HolderOverview }) {
  const denominator = Math.max(overview.totalMonthlyCostUsd, overview.allocatedMonthlyCostUsd);

  return (
    <div className="sp-holders">
      <div className="sp-period">
        <strong>{usd(overview.totalMonthlyCostUsd)}/mo</strong>
        <div>
          <span>As of {dayLabel(overview.asOf, false)}</span>
          <span>
            {overview.holders.length} holder{overview.holders.length === 1 ? "" : "s"}
          </span>
          {overview.remainderHolderName && <span>Remainder → {overview.remainderHolderName}</span>}
        </div>
      </div>

      {overview.pools.length > 0 && (
        <div className="sp-holder-pools">
          {overview.pools.map((pool) => {
            const status = poolStatus(pool, overview.remainderHolderName);
            const hasCancellations = pool.continuingSeats < pool.activeSeats;
            return (
              <div className="sp-holder-pool" key={pool.provider} data-provider={pool.provider}>
                <div className="sp-holder-pool-head">
                  <span className="sp-holder-pool-name">
                    <i aria-hidden="true" />
                    <b>{providerLabel(pool.provider)}</b>
                  </span>
                  <span className="sp-holder-status" data-tone={status.tone}>
                    {status.text}
                  </span>
                </div>
                <div className="sp-holder-pool-meta">
                  <span>
                    <b>{formatSeats(pool.allocatedSeats)}</b> / {formatSeats(pool.activeSeats)} allocated
                  </span>
                  <span>
                    {usd(pool.activeMonthlyCostUsd)}/mo ({usd(pool.unitMonthlyCostUsd)}/seat)
                  </span>
                </div>
                {hasCancellations && (
                  <p className="sp-holder-pool-sub">
                    {formatSeats(pool.continuingSeats)} continuing after pending cancellations
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="sp-rows">
        <div className="sp-grid sp-holder-grid sp-labels" aria-hidden="true">
          <span>Holder</span>
          <span className="sp-share">Share</span>
          <span className="sp-holder-pills">Quota seats</span>
          <span>Monthly</span>
        </div>
        <ul>
          {overview.holders.map((holder) => (
            <HolderRow key={holder.id} holder={holder} total={denominator} />
          ))}
        </ul>
      </div>

      {overview.recentChanges.length > 0 && (
        <details className="sp-holder-changes">
          <summary>Recent swaps &amp; changes ({overview.recentChanges.length})</summary>
          <ul>
            {overview.recentChanges.map((c, idx) => (
              <li key={`${c.date}:${c.holderId}:${c.provider}:${idx}`}>
                <time dateTime={c.date}>{dayLabel(c.date, false)}</time>
                <b>{c.holderName}</b>
                <span className="sp-holder-pill" data-provider={c.provider}>
                  <i aria-hidden="true" />
                  {providerLabel(c.provider)}
                </span>
                <span className="sp-holder-delta">
                  {formatSeats(c.previousSeats)} → {formatSeats(c.seats)}
                </span>
                {c.note && <span className="sp-holder-note">{c.note}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
