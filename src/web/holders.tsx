import type { CSSProperties } from "react";
import { useState } from "react";
import type {
  HolderMonthlyBilling,
  HolderOverview,
  HolderPoolBalance,
  HolderSeatSegment,
  HolderSummary,
} from "../shared/api.ts";
import { Icon } from "./art.tsx";
import { go, hrefFor, providerLabel } from "./data.ts";
import { dayLabel, monthLabel, pct } from "./format.ts";
import memo from "./holder-icons/memo.svg";
import speedTransfer from "./holder-icons/speed-transfer.svg";
import taalimup from "./holder-icons/taalimup.webp";
import "./holders.css";

const seats = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 }).format;
const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  trailingZeroDisplay: "stripIfInteger",
}).format;

function seatLabel(value: number) {
  return `${seats(value)} ${value === 1 ? "seat" : "seats"}`;
}

function round2(value: number) {
  return Math.round(value * 100) / 100;
}

function signedDollars(value: number) {
  return value < 0 ? `−${dollars(Math.abs(value))}` : dollars(value);
}

function segmentRange(segment: HolderSeatSegment) {
  const startDay = Number(segment.startDate.slice(8, 10));
  const endDay = Number(segment.endDate.slice(8, 10));
  const endLabel = dayLabel(segment.endDate, false);
  if (startDay === endDay) return endLabel;
  const monthShort = endLabel.replace(/^\d+\s+/, "");
  return `${startDay}–${endDay} ${monthShort}`;
}

const CLAUDE_RAY_ANGLES = [0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330];

export function ProviderMark({ provider }: { provider: string }) {
  if (provider === "claude") {
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        {CLAUDE_RAY_ANGLES.map((angle) => (
          <path key={angle} transform={`rotate(${angle} 12 12)`} d="M10.8 1.3 13 .6 12.9 12h-1.7z" />
        ))}
      </svg>
    );
  }
  if (provider === "codex") {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
        strokeLinecap="round"
        aria-hidden="true"
      >
        <path d="m10 2 2-.4 2 .4 6.2 3.6q1.2.8 1.2 2.5v7.8q0 1.7-1.2 2.5L14 22l-2 .4-2-.4-6.2-3.6q-1.2-.8-1.2-2.5V8.1q0-1.7 1.2-2.5Z" />
        <path d="m7.5 9 3 3-3 3m5.5 0h3.5" />
      </svg>
    );
  }
  if (provider === "antigravity") {
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M.6 18.9c4.2-2.1 5.8-6.4 7.8-13Q9 3.3 12 3.3t3.6 2.6c2 6.6 3.6 10.9 7.8 13l-1.3 2c-5.4-2.2-7.6-8.4-10.1-8.4s-4.7 6.2-10.1 8.4Z" />
      </svg>
    );
  }
  return <i className="provider-dot" aria-hidden="true" />;
}

function SeatRing({ pools }: { pools: HolderPoolBalance[] }) {
  const active = pools.filter((p) => p.activeSeats > 0);
  const total = active.reduce((sum, p) => sum + p.activeSeats, 0);
  const label = seats(total);
  let start = 0;

  return (
    <div className="holder-ring" title="Active seats by provider">
      <svg viewBox="0 0 100 100" fill="none" strokeWidth="10" aria-hidden="true">
        {!active.length && <circle cx="50" cy="50" r="44" stroke="var(--line-2)" />}
        {active.map((pool) => {
          const size = (100 * pool.activeSeats) / total;
          const gap = active.length > 1 ? Math.min(1.2, size / 4) : 0;
          const offset = start + gap / 2;
          start += size;
          return (
            <circle
              key={pool.provider}
              data-provider={pool.provider}
              cx="50"
              cy="50"
              r="44"
              pathLength="100"
              stroke="var(--prov)"
              strokeDasharray={`${size - gap} 100`}
              strokeDashoffset={-offset}
            />
          );
        })}
      </svg>
      <b data-long={label.length > 4 || undefined}>{label}</b>
      <span>
        <span className="sr-only">active </span>
        {total === 1 ? "seat" : "seats"}
      </span>
    </div>
  );
}

function PoolSummary({ pool, remainder }: { pool: HolderPoolBalance; remainder: string | null }) {
  return (
    <div className="holder-pool" data-provider={pool.provider}>
      <h3>
        <ProviderMark provider={pool.provider} />
        {providerLabel(pool.provider)}
      </h3>
      <strong>{dollars(pool.activeMonthlyCostUsd)}</strong>
      <span>
        {seatLabel(pool.activeSeats)} × {dollars(pool.unitMonthlyCostUsd)}
      </span>
      <p>
        {seats(pool.allocatedSeats)} fixed
        {pool.overAllocatedSeats > 0 && <b className="holder-over"> · Over by {seats(pool.overAllocatedSeats)}</b>}
        {pool.remainderSeats > 0 && remainder && ` · ${seats(pool.remainderSeats)} to ${remainder}`}
        {pool.remainderSeats > 0 && !remainder && (
          <b className="holder-warning"> · {seats(pool.remainderSeats)} unassigned</b>
        )}
      </p>
    </div>
  );
}

function BillingAlert({
  overview,
  settingsHref,
  onBackdate,
}: {
  overview: HolderOverview;
  settingsHref?: string;
  onBackdate?: (provider: string, date: string) => void;
}) {
  const over = overview.pools.filter((p) => p.overAllocatedSeats > 0);
  if (!over.length) return null;
  const excessUsd = round2(over.reduce((sum, p) => sum + p.overAllocatedSeats * p.unitMonthlyCostUsd, 0));
  const daysInMonth = overview.monthlyBilling?.[0]?.days ?? 30;
  const excessPerDay = round2(excessUsd / daysInMonth);

  return (
    <div className="holder-alert" role="alert">
      <div className="holder-alert-head">
        <b>
          <Icon name="alert" />
          Billing over-allocated · +{dollars(excessUsd)}/mo
        </b>
        {onBackdate ? (
          <span className="holder-alert-actions">
            {over.map((p) => {
              const date = p.overAllocatedSince ?? overview.asOf;
              return (
                <button
                  key={p.provider}
                  type="button"
                  className="holder-alert-link"
                  onClick={() => onBackdate(p.provider, date)}
                >
                  Backdate {providerLabel(p.provider)} to {dayLabel(date, false)}
                </button>
              );
            })}
          </span>
        ) : (
          settingsHref && (
            <a className="holder-alert-link" href={settingsHref} onClick={go}>
              Adjust seats
            </a>
          )
        )}
      </div>
      <p>
        Fixed holder bills ({dollars(overview.allocatedMonthlyCostUsd)}/mo) exceed active pool cost (
        {dollars(overview.totalMonthlyCostUsd)}/mo) by {dollars(excessUsd)}/mo ({dollars(excessPerDay)}/day):{" "}
        {over
          .map((p) => {
            const since = p.overAllocatedSince ? ` · since ${dayLabel(p.overAllocatedSince, false)}` : "";
            return `${providerLabel(p.provider)} ${seats(p.allocatedSeats)} fixed vs ${seatLabel(p.activeSeats)} active (over by ${seats(p.overAllocatedSeats)}${since})`;
          })
          .join(" · ")}
        . Lower a holder’s seats with an effective date to prorate their monthly bill.
      </p>
    </div>
  );
}

function Cancellations({ pools }: { pools: HolderPoolBalance[] }) {
  const ending = pools.filter((p) => p.continuingSeats < p.activeSeats);
  if (!ending.length) return null;

  return (
    <div className="holder-ending" data-warning={ending.some((p) => p.continuingDeficitSeats > 0) || undefined}>
      <b>
        <Icon name="time" />
        After cancellations
      </b>
      {ending.map((pool) => (
        <span
          key={pool.provider}
          title={`${seatLabel(pool.continuingSeats)} remaining for ${seats(pool.allocatedSeats)} fixed`}
        >
          <b>{providerLabel(pool.provider)}</b>
          <span>
            {seats(pool.activeSeats)} → {seatLabel(pool.continuingSeats)}
          </span>
          {pool.continuingDeficitSeats > 0 ? (
            <strong className="holder-warning">{seats(pool.continuingDeficitSeats)} short</strong>
          ) : (
            <span>Covered</span>
          )}
        </span>
      ))}
    </div>
  );
}

const UNITS = ["Seats", "Cost"] as const;
type Unit = (typeof UNITS)[number];

function CostShare({ holder, total }: { holder: HolderSummary; total: number }) {
  const share = total > 0 ? holder.monthlyCostUsd / total : null;
  return (
    <span className="holder-share" title={`${dollars(holder.monthlyCostUsd)} of ${dollars(total)}`}>
      <span className="holder-track" aria-hidden="true">
        {share !== null && (
          <span style={{ width: `${Math.min(100, share * 100)}%` }}>
            {holder.providers.map((a) => (
              <i key={a.provider} data-provider={a.provider} style={{ flexGrow: a.monthlyCostUsd }} />
            ))}
          </span>
        )}
      </span>
      <span>
        <span className="sr-only">Cost share </span>
        {share === null ? "–" : pct(share)}
      </span>
    </span>
  );
}

function ProviderAmounts({ holder, pools, unit }: { holder: HolderSummary; pools: HolderPoolBalance[]; unit: Unit }) {
  // With one pool, the holder totals already give both numbers.
  if (pools.length < 2) return null;
  const allocations = new Map(holder.providers.map((a) => [a.provider, a]));
  return (
    <span className="holder-providers">
      {pools.map(({ provider }) => {
        const allocation = allocations.get(provider);
        if (!allocation)
          return (
            <span key={provider} className="holder-none" aria-hidden="true">
              –
            </span>
          );
        const { seats: amount, monthlyCostUsd } = allocation;
        return (
          <span
            key={provider}
            data-provider={provider}
            title={`${providerLabel(provider)} · ${seatLabel(amount)} · ${dollars(monthlyCostUsd)}/mo`}
          >
            <span className="holder-key">{providerLabel(provider)} </span>
            {unit === "Seats" ? seats(amount) : dollars(monthlyCostUsd)}
            <span className="sr-only">{unit === "Cost" ? " per month" : amount === 1 ? " seat" : " seats"}</span>
          </span>
        );
      })}
    </span>
  );
}

const holderIcons = new Map([
  ["memo", memo],
  ["speed-transfer", speedTransfer],
  ["taalimup", taalimup],
]);

export function HolderIcon({ holder }: { holder: HolderSummary }) {
  // Wizuit uses a mask so its ink follows the board theme even when the OS theme differs.
  if (holder.id === "wizuit") return <span className="holder-icon" data-holder="wizuit" aria-hidden="true" />;
  const icon = holderIcons.get(holder.id);
  if (icon) return <img className="holder-icon" data-holder={holder.id} src={icon} alt="" />;

  // Keep each initial's color stable when filtering changes the cost ranking.
  const tone = Array.from(holder.id).reduce((sum, char) => sum + char.charCodeAt(0), 0) % 4;
  return (
    <span className="holder-initial" data-tone={tone} aria-hidden="true">
      {Array.from(holder.name)[0]?.toUpperCase()}
    </span>
  );
}

function HolderRow({
  holder,
  pools,
  total,
  unit,
}: {
  holder: HolderSummary;
  pools: HolderPoolBalance[];
  total: number;
  unit: Unit;
}) {
  return (
    <li>
      <details>
        <summary className="holder-grid">
          <span className="holder-name">
            <HolderIcon holder={holder} />
            <span>
              <b>{holder.name}</b>
              <small>
                {seatLabel(holder.totalSeats)}
                {holder.isRemainder && " · Remainder"}
              </small>
            </span>
          </span>
          <ProviderAmounts holder={holder} pools={pools} unit={unit} />
          <CostShare holder={holder} total={total} />
          <strong>
            {dollars(holder.monthlyCostUsd)}
            <span className="sr-only"> per month</span>
          </strong>
          <Icon name="chevron" />
        </summary>
        <div className="holder-detail">
          {holder.isRemainder && <p>{holder.name} automatically receives any seats left after fixed assignments.</p>}
          {holder.providers.length > 0 ? (
            <dl>
              {holder.providers.map((p) => (
                <div key={p.provider} data-provider={p.provider}>
                  <dt className="holder-key">{providerLabel(p.provider)}</dt>
                  <dd>
                    {seatLabel(p.seats)} · {dollars(p.monthlyCostUsd)}/mo
                  </dd>
                  <dd>
                    {p.poolShare !== null ? `${pct(p.poolShare)} of pool` : "Pool inactive"}
                    {p.effectiveFrom && ` · Since ${dayLabel(p.effectiveFrom, false)}`}
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <p>No seats currently assigned.</p>
          )}
          {holder.note && <p>{holder.note}</p>}
        </div>
      </details>
    </li>
  );
}

export function PoolOverview({
  overview,
  settingsHref,
  onBackdate,
}: {
  overview: HolderOverview;
  settingsHref?: string;
  onBackdate?: (provider: string, date: string) => void;
}) {
  const { pools, holders } = overview;
  const unbalanced = pools.some(
    (p) => p.overAllocatedSeats > 0 || (!overview.remainderHolderName && p.remainderSeats > 0),
  );
  return (
    <>
      <div className="holder-overview">
        <div className="holder-total">
          <SeatRing pools={pools} />
          <div>
            <strong title="Active subscriptions">
              {dollars(overview.totalMonthlyCostUsd)}
              <span>/mo</span>
            </strong>
            <p>
              {holders.length} holder{holders.length === 1 ? "" : "s"} · As of{" "}
              <time dateTime={overview.asOf}>{dayLabel(overview.asOf, false)}</time>
            </p>
            {unbalanced && <p>{dollars(overview.allocatedMonthlyCostUsd)} allocated</p>}
          </div>
        </div>
        {pools.length > 0 && (
          <div className="holder-pools">
            {pools.map((pool) => (
              <PoolSummary key={pool.provider} pool={pool} remainder={overview.remainderHolderName} />
            ))}
          </div>
        )}
      </div>
      <BillingAlert overview={overview} settingsHref={settingsHref} onBackdate={onBackdate} />
      <Cancellations pools={pools} />
    </>
  );
}

function MonthlyBilling({ months }: { months: HolderMonthlyBilling[] }) {
  const [selectedMonth, setSelectedMonth] = useState(months[0]?.month ?? "");
  const billing = months.find((m) => m.month === selectedMonth) ?? months[0];
  if (!billing?.holders.length) return null;
  const invoiceLabel = dayLabel(billing.nextInvoiceDate, false);
  const monthStartLabel = dayLabel(`${billing.month}-01`, false);

  return (
    <section className="holder-billing" aria-label="Monthly prorated billing">
      <div className="holder-billing-head">
        <div>
          <h3>
            <Icon name="wallet" />
            Monthly billing
          </h3>
          <small>
            Prorated across {billing.days} days · Next invoice {invoiceLabel}
            {billing.overAllocatedDays > 0 && (
              <span className="holder-over-pill">
                {billing.overAllocatedDays} {billing.overAllocatedDays === 1 ? "day" : "days"} over-allocated
              </span>
            )}
          </small>
        </div>
        <div className="holder-billing-controls">
          {months.length > 1 ? (
            <label className="sp-select holder-month-select">
              <span className="sr-only">Billing month</span>
              <select
                aria-label="Billing month"
                value={billing.month}
                onChange={(e) => setSelectedMonth(e.currentTarget.value)}
              >
                {months.map((m) => (
                  <option key={m.month} value={m.month}>
                    {monthLabel(m.month)}
                  </option>
                ))}
              </select>
              <Icon name="chevron" />
            </label>
          ) : (
            <span className="holder-month-label">{monthLabel(billing.month)}</span>
          )}
          <strong title={`Total to bill on ${invoiceLabel} (advance + prorated adjustments)`}>
            {signedDollars(billing.totalNextInvoiceUsd)}
          </strong>
        </div>
      </div>
      <div className="holder-billing-row holder-billing-cols" aria-hidden="true">
        <span>Holder</span>
        <span>Periods</span>
        <span>Month prorated</span>
        <span>Bill {invoiceLabel}</span>
      </div>
      <ul className="holder-billing-rows">
        {billing.holders.map((entry) => {
          const hasAdjustment = Math.abs(entry.adjustmentUsd) >= 0.01;
          const sign = entry.adjustmentUsd < 0 ? "down" : "up";
          const adjustmentLabel =
            entry.adjustmentUsd < 0 ? `−${dollars(Math.abs(entry.adjustmentUsd))}` : `+${dollars(entry.adjustmentUsd)}`;
          const invoiceTitle = hasAdjustment
            ? `${dollars(entry.endCostUsd)} (${invoiceLabel} advance) ${entry.adjustmentUsd < 0 ? "−" : "+"} ${dollars(Math.abs(entry.adjustmentUsd))} (${monthLabel(billing.month)} adj.) = ${signedDollars(entry.nextInvoiceUsd)}`
            : `${dollars(entry.endCostUsd)} (${invoiceLabel} advance)`;
          return (
            <li key={entry.holderId} className="holder-billing-row">
              <span className="holder-billing-name">
                <b>{entry.holderName}</b>
                <small>
                  {seatLabel(round2(entry.avgTotalSeats))} avg
                  {entry.isRemainder && " · Remainder"}
                </small>
              </span>
              <div className="holder-billing-periods">
                {entry.providers.map((p) => {
                  const fullMonth = p.segments.length === 1 && p.segments[0]!.days === billing.days;
                  return (
                    <span
                      key={p.provider}
                      className="holder-period"
                      data-provider={p.provider}
                      title={`${providerLabel(p.provider)}: ${dollars(p.proratedCostUsd)} prorated · ${signedDollars(p.nextInvoiceUsd)} on ${invoiceLabel}`}
                    >
                      <span className="holder-key">{providerLabel(p.provider)}</span>
                      {fullMonth ? (
                        <span>{seatLabel(p.endSeats)}</span>
                      ) : (
                        <span>{p.segments.map((seg) => `${segmentRange(seg)} (${seats(seg.seats)})`).join(" · ")}</span>
                      )}
                    </span>
                  );
                })}
              </div>
              <span className="holder-billing-prorated">
                <span>{dollars(entry.proratedCostUsd)}</span>
                {hasAdjustment && (
                  <small
                    className="holder-delta"
                    data-sign={sign}
                    title={`${adjustmentLabel} vs ${dollars(entry.startCostUsd)} pre-billed on ${monthStartLabel}`}
                  >
                    {adjustmentLabel}
                  </small>
                )}
              </span>
              <span className="holder-billing-amount" title={invoiceTitle}>
                <strong data-credit={entry.nextInvoiceUsd < 0 || undefined}>
                  {signedDollars(entry.nextInvoiceUsd)}
                </strong>
                {entry.nextInvoiceUsd < 0 && <small className="holder-credit-label">credit</small>}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function HoldersLedger({ overview, isAdmin }: { overview: HolderOverview; isAdmin?: boolean }) {
  const [unit, setUnit] = useState<Unit>("Seats");
  const { pools, holders, recentChanges, monthlyBilling } = overview;
  const hasColumns = pools.length === 2 || pools.length === 3;
  // Leave unassigned spend visible in the track and cap combined shares at 100% when over-allocated.
  const denominator = Math.max(overview.totalMonthlyCostUsd, overview.allocatedMonthlyCostUsd);
  const settingsHref = isAdmin ? hrefFor({ settings: true }) : undefined;
  return (
    <div
      className="sp-holders"
      data-columns={hasColumns || undefined}
      style={{ "--pools": pools.length } as CSSProperties}
    >
      <PoolOverview overview={overview} settingsHref={settingsHref} />

      <div className="holder-grid holder-head">
        <div>
          <span>Holder</span>
          {pools.length > 1 && (
            <div className="holder-unit" role="group" aria-label="Provider columns">
              {UNITS.map((label) => (
                <button key={label} type="button" aria-pressed={unit === label} onClick={() => setUnit(label)}>
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="holder-providers" aria-hidden="true">
          {pools.map(({ provider }) => (
            <span className="holder-key" data-provider={provider} key={provider}>
              {providerLabel(provider)}
            </span>
          ))}
        </div>
        <span aria-hidden="true">Cost share</span>
        <span aria-hidden="true">Monthly cost</span>
      </div>
      <ul className="holder-rows">
        {holders.map((holder) => (
          <HolderRow key={holder.id} holder={holder} pools={pools} total={denominator} unit={unit} />
        ))}
      </ul>
      {monthlyBilling && monthlyBilling.length > 0 && <MonthlyBilling months={monthlyBilling} />}
      {recentChanges.length > 0 && (
        <details className="holder-changes">
          <summary>
            <Icon name="requests" />
            Recent swaps &amp; changes <span>{recentChanges.length}</span>
            <Icon name="chevron" />
          </summary>
          <ul>
            {recentChanges.map((c) => (
              <li key={`${c.date}:${c.holderId}:${c.provider}`}>
                <time dateTime={c.date}>{dayLabel(c.date, false)}</time>
                <b>{c.holderName}</b>
                <span className="holder-key" data-provider={c.provider}>
                  {providerLabel(c.provider)}
                </span>
                <span>
                  {seats(c.previousSeats)} → {seatLabel(c.seats)}
                </span>
                {c.note && <span>{c.note}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
