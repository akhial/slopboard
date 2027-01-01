import { useId, useRef, type ReactNode } from "react";
import { type Board, formatUsageMultiplier, type PoolPoint, type PoolStatus } from "../shared/api.ts";
import { Icon } from "./art.tsx";
import { useChartCursor } from "./charts.tsx";
import { providerLabel, useNow } from "./data.ts";
import { clockFor, pct, resetCountdown } from "./format.ts";
import { useSize } from "./ui.tsx";

const DAY = 86_400_000;

function burnLabel(rate: number | null) {
  if (rate === null) return "No history";
  if (rate <= 0) return "0%/h";
  if (rate < 0.1) return "<0.1%/h";
  return `${rate < 10 ? rate.toFixed(1) : Math.round(rate)}%/h`;
}

function Forecast({ pool, now, timezone }: { pool: PoolStatus; now: number; timezone: string }) {
  const wrap = useRef<HTMLDivElement>(null);
  const { width, rem } = useSize(wrap);
  const gradient = useId();
  const all = [...pool.recorded, ...pool.projected];
  const { active, pick, handlers } = useChartCursor(all.length);
  const clock = clockFor(timezone);
  const times = all.map((p) => Date.parse(p.at));
  const start = Math.min(now - 6 * DAY, ...times);
  const end = Math.max(now + 8 * DAY, ...times);
  const left = 4;
  const right = width - left;
  const top = 8;
  const bottom = rem * 10;
  const x = (t: number) => left + ((right - left) * (t - start)) / (end - start);
  const y = (v: number) => bottom - (bottom - top) * Math.max(0, Math.min(1, v / Math.max(1, pool.capacity)));
  const promo = pool.usageMultiplier;
  const promoFactor = promo && promo.multiplier > 1 ? formatUsageMultiplier(promo.multiplier) : null;
  const promoStartMs = promo ? Date.parse(promo.startsAt) : NaN;
  const promoEndMs = promo?.endsAt ? Date.parse(promo.endsAt) : NaN;
  const hasPromoEnd = promoFactor !== null && Number.isFinite(promoEndMs) && promoEndMs >= start && promoEndMs <= end;
  const promoX = hasPromoEnd ? x(promoEndMs) : 0;
  const promoStartX = hasPromoEnd && Number.isFinite(promoStartMs) ? x(Math.max(start, promoStartMs)) : left;
  const promoPoint = hasPromoEnd
    ? (pool.projected.find((p) => Math.abs(Date.parse(p.at) - promoEndMs) <= 60_000) ?? null)
    : null;
  const promoLabel = hasPromoEnd ? `${promoFactor} ends · ${clock.dayTime(promoEndMs)}` : "";
  const promoLabelWidth = promoLabel.length * (rem * 0.44) + 10;
  const promoLabelAnchor =
    right - promoX >= promoLabelWidth ? "start" : promoX - left >= promoLabelWidth ? "end" : "end";
  const promoLabelX = promoLabelAnchor === "start" ? promoX + 5 : promoX - left >= promoLabelWidth ? promoX - 5 : right;
  const path = (pts: PoolPoint[]) =>
    pts.map((p, i) => `${i ? "L" : "M"}${x(Date.parse(p.at))} ${y(p.remaining)}`).join(" ");
  const recorded = path(pool.recorded);
  const first = pool.recorded[0],
    last = pool.recorded.at(-1);
  const current = active === null ? null : all[active];
  const pickAt = (clientX: number, clientY: number) => {
    const rect = wrap.current?.getBoundingClientRect();
    if (!rect) return;
    // Both sides of a refill can have the same timestamp. Use the closer value to break ties.
    let best = 0,
      minDistance = Infinity;
    all.forEach((p, i) => {
      const dx = x(times[i]!) - (clientX - rect.left);
      const dy = y(p.remaining) - (clientY - rect.top);
      const distance = dx * dx + 0.03 * dy * dy;
      if (distance < minDistance) {
        minDistance = distance;
        best = i;
      }
    });
    pick(best);
  };

  return (
    <div className="u-forecast" ref={wrap}>
      {all.length < 2 ? (
        <p className="u-empty">Waiting for more quota samples.</p>
      ) : (
        <div
          className="u-chart"
          role="group"
          aria-label={`${providerLabel(pool.provider)} weekly quota. Step through recorded and projected values with arrow keys.`}
          {...handlers}
          onPointerMove={(e) => pickAt(e.clientX, e.clientY)}
          onPointerDown={(e) => pickAt(e.clientX, e.clientY)}
        >
          {width > 0 && (
            <svg width={width} height={bottom + rem * 1.6} aria-hidden="true">
              <defs>
                <linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
                  <stop offset="0" stopColor="var(--prov)" stopOpacity=".35" />
                  <stop offset="1" stopColor="var(--prov)" stopOpacity=".03" />
                </linearGradient>
              </defs>
              {[0, 0.25, 0.5, 0.75, 1].map((p) => (
                <line
                  className="u-gridline"
                  key={p}
                  x1={left}
                  x2={right}
                  y1={y(pool.capacity * p)}
                  y2={y(pool.capacity * p)}
                />
              ))}
              {first && last && (
                <path
                  d={`${recorded} L${x(Date.parse(last.at))} ${bottom} L${x(Date.parse(first.at))} ${bottom} Z`}
                  fill={`url(#${gradient})`}
                />
              )}
              {hasPromoEnd && promoX > promoStartX && (
                <rect
                  x={promoStartX}
                  y={top}
                  width={promoX - promoStartX}
                  height={bottom - top}
                  className="u-promo-band"
                />
              )}
              <path d={recorded} fill="none" stroke="var(--prov)" strokeWidth={2.5} strokeLinejoin="round" />
              <path d={path(pool.projected)} fill="none" stroke="var(--prov)" strokeWidth={2} strokeDasharray="5 4" />
              <line x1={x(now)} x2={x(now)} y1={top} y2={bottom} className="u-crosshair" />
              {hasPromoEnd && (
                <g className="u-promo-marker" data-promo-end={promo?.endsAt ?? undefined}>
                  <title>
                    {[promo?.note, `${promoFactor} promo ends ${clock.stamp(promoEndMs)}`].filter(Boolean).join(" · ")}
                  </title>
                  <line x1={promoX} x2={promoX} y1={top} y2={bottom} className="u-promo-line" />
                  {promoPoint && <circle cx={promoX} cy={y(promoPoint.remaining)} r={3.8} className="u-promo-dot" />}
                  <text x={promoLabelX} y={top + 11} textAnchor={promoLabelAnchor} className="u-promo-label">
                    {promoLabel}
                  </text>
                </g>
              )}
              <circle
                cx={x(now)}
                cy={y(pool.remaining)}
                r={4.5}
                fill="var(--prov)"
                stroke="var(--card)"
                strokeWidth={1.5}
              />
              {current && (
                <circle
                  cx={x(Date.parse(current.at))}
                  cy={y(current.remaining)}
                  r={5}
                  fill="var(--fg)"
                  stroke="var(--card)"
                  strokeWidth={1.5}
                />
              )}
              <text x={left} y={bottom + rem * 1.25}>
                {clock.date(start).slice(4)}
              </text>
              <text x={x(now)} y={bottom + rem * 1.25} textAnchor="middle">
                Now
              </text>
              <text x={right} y={bottom + rem * 1.25} textAnchor="end">
                {clock.date(end).slice(4)}
              </text>
            </svg>
          )}
          <div className="u-trace-readout u-caption" role="status">
            {current && active !== null && (
              <>
                {active >= pool.recorded.length ? "Projected" : "Recorded"} · {clock.dayTime(current.at)} ·{" "}
                <strong>{Math.round(current.remaining)}%</strong>
                {hasPromoEnd && Math.abs(Date.parse(current.at) - promoEndMs) <= 60_000 && <> · {promoFactor} ends</>}
              </>
            )}
          </div>
        </div>
      )}
      <AccountQuotas pool={pool} timezone={timezone} />
    </div>
  );
}

function AccountQuotas({ pool, timezone }: { pool: PoolStatus; timezone: string }) {
  const now = useNow(5000);
  const clock = clockFor(timezone);
  const dual = pool.provider === "antigravity";

  function meter(index: number, window: "7d" | "5h", remaining: number | null, reset: string | null) {
    const period = window === "7d" ? "weekly" : "five-hour";
    const label = `${providerLabel(pool.provider)} account ${index + 1} ${period} quota available`;
    const detail = reset ? `Resets ${clock.stamp(reset)}` : "No scheduled reset";
    if (remaining === null || (window === "5h" && reset && Date.parse(reset) <= now)) {
      return (
        <div className="u-five-hour" title={`${label}: unavailable`}>
          <span>5h unavailable</span>
        </div>
      );
    }
    return (
      <div
        className={window === "5h" ? "u-five-hour" : undefined}
        role="meter"
        aria-label={label}
        aria-valuenow={remaining}
        aria-valuetext={`${remaining}%. ${detail}`}
        title={`${label}: ${remaining}%. ${detail}`}
      >
        {window === "7d" && (
          <i>
            <i style={{ width: `${remaining}%` }} />
          </i>
        )}
        <span>
          {dual && <strong>{window}</strong>}
          {pct(remaining / 100)}
          <Icon name="refresh" />
          {reset ? <time dateTime={reset}>{resetCountdown(Date.parse(reset) - now)}</time> : "—"}
        </span>
      </div>
    );
  }

  return (
    <div className={dual ? "u-account-quotas has-five-hour" : "u-account-quotas"}>
      {pool.accountRemainingPct.map((remaining, i) => {
        const short = pool.accountFiveHour?.[i];
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: anonymous per-account quota slots have no account id
          <div key={i}>
            {meter(i, "7d", remaining, pool.accountResetAt[i] ?? null)}
            {dual && meter(i, "5h", short?.remainingPct ?? null, short?.resetAt ?? null)}
          </div>
        );
      })}
    </div>
  );
}

function PoolCard({ pool, now, timezone }: { pool: PoolStatus; now: number; timezone: string }) {
  const ratio = pool.capacity ? Math.min(1, Math.max(0, pool.remaining / pool.capacity)) : 0;
  const clock = clockFor(timezone);
  const urgent = ratio <= 0.12;
  const promo = pool.usageMultiplier;
  const promoFactor = promo ? formatUsageMultiplier(promo.multiplier) : null;
  const promoTitle = promo
    ? [promo.note, promo.endsAt ? `Ends ${clock.stamp(promo.endsAt)}` : null].filter(Boolean).join(" · ") || undefined
    : undefined;
  return (
    <article className="panel u-pool" data-provider={pool.provider}>
      <div className="u-heading">
        <h3>
          <i className="provider-dot" />
          {providerLabel(pool.provider)}
          {promo && promoFactor && (
            <span className="u-promo-pill" title={promoTitle}>
              {promoFactor} usage
              {promo.endsAt
                ? ` · until ${clock.dayOfMonth(promo.endsAt)} ${clock.month(promo.endsAt)} ${clock.time(promo.endsAt)}`
                : ""}
            </span>
          )}
        </h3>
        <span className="u-caption">
          {pool.accounts} {pool.accounts === 1 ? "account" : "accounts"}
        </span>
      </div>
      <div className="u-pool-intro">
        <div className={`u-gauge${urgent ? " is-critical" : ""}`}>
          <svg viewBox="0 0 110 88" aria-hidden="true">
            <path
              d="M 13,79 A 48 48 0 1 1 97,79"
              fill="none"
              pathLength="100"
              stroke="var(--line-2)"
              strokeWidth="10"
            />
            <path
              d="M 13,79 A 48 48 0 1 1 97,79"
              fill="none"
              pathLength="100"
              stroke="currentColor"
              strokeWidth="10"
              strokeDasharray={`${100 * ratio} 100`}
            />
            <path
              d="M 13,79 A 48 48 0 1 1 97,79"
              fill="none"
              pathLength="100"
              stroke="var(--card)"
              strokeWidth="11"
              strokeDasharray=".8 3.2"
            />
          </svg>
          <span>
            <b>{pct(ratio)}</b>available
          </span>
        </div>
        <dl>
          <div>
            <dt>Weekly pool</dt>
            <dd>
              {Math.round(pool.remaining)}% <small>of {Math.round(pool.capacity)}%</small>
            </dd>
          </div>
          <div>
            <dt>Burn · last hour</dt>
            <dd>{burnLabel(pool.burnPerHour)}</dd>
          </div>
        </dl>
      </div>
      <Forecast pool={pool} now={now} timezone={timezone} />
      <dl className="u-pool-timing">
        <div>
          <dt>Next refill</dt>
          <dd>
            {pool.nextResetAt ? (
              <>
                {clock.dayTime(pool.nextResetAt)}{" "}
                {pool.nextResetAmount !== null && <span>+{Math.round(pool.nextResetAmount)}%</span>}
              </>
            ) : (
              "Unknown"
            )}
          </dd>
        </div>
        <div>
          <dt>Projected empty</dt>
          <dd className={pool.emptyAt ? "u-alert" : undefined}>
            {pool.emptyAt ? clock.dayTime(pool.emptyAt) : pool.burnPerHour === null ? "No estimate" : "Beyond 8 days"}
          </dd>
        </div>
      </dl>
    </article>
  );
}

export function PoolStrip({ board, children }: { board: Board; children?: ReactNode }) {
  if (!board.pools.length) return <div className="panel u-empty">No weekly quota data for these providers.</div>;
  return (
    <section className="u-quotas">
      <div className="u-heading u-quota-heading">
        <h2>Weekly quota</h2>
        <p className="u-caption">Past 6 days · 8-day forecast · {board.timezone}</p>
        {children}
      </div>
      <div className="u-pool-grid">
        {board.pools.map((pool) => (
          <PoolCard key={pool.provider} pool={pool} now={Date.parse(board.generatedAt)} timezone={board.timezone} />
        ))}
      </div>
      <p className="u-caption">
        Each bar shows one account’s remaining quota and time until reset. Each standard $200-tier account contributes
        100% to its pool (Codex Pro 500 contributes 250%). The weekly forecast uses the last hour’s burn rate and
        scheduled refills.
      </p>
    </section>
  );
}
