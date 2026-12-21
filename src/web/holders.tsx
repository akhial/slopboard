import type { CSSProperties } from "react";
import { useState } from "react";
import type {
  HolderMonthlyBilling,
  HolderMonthlyBillingEntry,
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
  daysInMonth,
}: {
  overview: HolderOverview;
  settingsHref?: string;
  onBackdate?: (provider: string, date: string) => void;
  daysInMonth?: number;
}) {
  const over = overview.pools.filter((p) => p.overAllocatedSeats > 0);
  if (!over.length) return null;
  const excessUsd = round2(over.reduce((sum, p) => sum + p.overAllocatedSeats * p.unitMonthlyCostUsd, 0));
  const excessPerDay = daysInMonth ? round2(excessUsd / daysInMonth) : null;

  return (
    <div className="holder-alert" role="alert">
      <div className="holder-alert-head">
        <b>
          <Icon name="alert" />
          Over-allocated · +{dollars(excessUsd)}/mo
          {excessPerDay !== null && <span className="holder-alert-rate">({dollars(excessPerDay)}/day)</span>}
        </b>
        {!onBackdate && settingsHref && (
          <a className="holder-alert-link" href={settingsHref} onClick={go}>
            Adjust seats
          </a>
        )}
      </div>
      <ul className="holder-alert-items">
        {over.map((p) => {
          const date = p.overAllocatedSince ?? overview.asOf;
          const dateShort = dayLabel(date, false);
          return (
            <li key={p.provider} className="holder-alert-item" data-provider={p.provider}>
              <span className="holder-key">{providerLabel(p.provider)}</span>
              <span className="holder-alert-flow">
                {seats(p.allocatedSeats)} fixed → {seatLabel(p.activeSeats)} active
              </span>
              <strong className="holder-alert-cut">−{seatLabel(p.overAllocatedSeats)}</strong>
              {p.overAllocatedSince && <span className="holder-alert-since">since {dateShort}</span>}
              {onBackdate && (
                <button type="button" className="holder-alert-link" onClick={() => onBackdate(p.provider, date)}>
                  Backdate to {dateShort}
                </button>
              )}
            </li>
          );
        })}
      </ul>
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

export function HolderIcon({ holder }: { holder: Pick<HolderSummary, "id" | "name"> }) {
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
  daysInMonth,
}: {
  overview: HolderOverview;
  settingsHref?: string;
  onBackdate?: (provider: string, date: string) => void;
  daysInMonth?: number;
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
      <BillingAlert overview={overview} settingsHref={settingsHref} onBackdate={onBackdate} daysInMonth={daysInMonth} />
      <Cancellations pools={pools} />
    </>
  );
}

const invoiceDollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format;

function invoiceAmount(value: number, showPlus = false) {
  const sign = value < 0 ? "−" : showPlus && value > 0 ? "+" : "";
  return sign + invoiceDollars(Math.abs(value));
}

function billingPeriod(billing: HolderMonthlyBilling) {
  const month = monthLabel(billing.month, "name");
  const nextMonth = monthLabel(billing.nextInvoiceDate.slice(0, 7), "name");
  let description = `${nextMonth} seats billed in advance`;
  if (!billing.holders.length) {
    description = "No seats assigned this month.";
  } else if (billing.holders.some((entry) => entry.adjustmentUsd !== 0)) {
    description = billing.holders.some((entry) => entry.nextAdvanceUsd > 0)
      ? `${nextMonth} seats with ${month} adjustments`
      : `${month} adjustments only`;
  }
  return {
    description,
    month,
    nextMonth,
    days: billing.days,
    start: dayLabel(`${billing.month}-01`, false),
    invoiceDate: dayLabel(billing.nextInvoiceDate, false),
  };
}

function SeatHistory({ entry, days }: { entry: HolderMonthlyBillingEntry; days: number }) {
  return (
    <details className="billing-history">
      <summary>
        Seat history
        <span>{seatLabel(round2(entry.avgTotalSeats))} on average</span>
        <Icon name="chevron" />
      </summary>
      <table>
        <thead>
          <tr>
            <th scope="col">Provider</th>
            <th scope="col">Dates</th>
            <th scope="col">Seats</th>
          </tr>
        </thead>
        {entry.providers.map((p) => (
          <tbody key={p.provider}>
            {p.segments.map((segment, index) => (
              <tr key={segment.startDate}>
                {index === 0 && (
                  <th scope="rowgroup" rowSpan={p.segments.length}>
                    {providerLabel(p.provider)}
                  </th>
                )}
                <td>{segment.days === days ? "All month" : segmentRange(segment)}</td>
                <td>{seats(segment.seats)}</td>
              </tr>
            ))}
          </tbody>
        ))}
      </table>
      {entry.isRemainder && <p>{entry.holderName} receives any seats left after fixed assignments.</p>}
    </details>
  );
}

function BillingBreakdown({
  entry,
  period,
}: {
  entry: HolderMonthlyBillingEntry;
  period: ReturnType<typeof billingPeriod>;
}) {
  const { month, days, start, nextMonth, invoiceDate } = period;
  const recorded = entry.providers.filter((p) => p.advanceRecorded).length;
  const advanceLabel =
    recorded === 0 ? "Assumed advance" : recorded === entry.providers.length ? "Recorded advance" : "Advance";

  return (
    <div className="billing-breakdown">
      <dl className="billing-calculation">
        <div>
          <dt>{month} seat cost</dt>
          <dd>{invoiceAmount(entry.proratedCostUsd)}</dd>
        </div>
        <div>
          <dt>
            {advanceLabel} on {start}
          </dt>
          <dd>{invoiceAmount(-entry.startCostUsd)}</dd>
        </div>
        <div className="billing-subtotal">
          <dt>{month} adjustment</dt>
          <dd data-adjustment={entry.adjustmentUsd > 0 ? "charge" : entry.adjustmentUsd < 0 ? "credit" : undefined}>
            {invoiceAmount(entry.adjustmentUsd, true)}
          </dd>
        </div>
        <div>
          <dt>{nextMonth} seats</dt>
          <dd>{invoiceAmount(entry.nextAdvanceUsd, true)}</dd>
        </div>
        <div className="billing-result" data-credit={entry.nextInvoiceUsd < 0 || undefined}>
          <dt>
            {entry.nextInvoiceUsd < 0 ? "Credit" : "Invoice"} on {invoiceDate}
          </dt>
          <dd>{invoiceAmount(entry.nextInvoiceUsd)}</dd>
        </div>
      </dl>
      <div className="billing-usage">
        <h3>
          {month} cost by provider <span>{invoiceAmount(entry.proratedCostUsd)}</span>
        </h3>
        {entry.providers.length > 1 && entry.proratedCostUsd > 0 && (
          <div className="split billing-split" aria-hidden="true">
            {entry.providers.map(
              (p) =>
                p.proratedCostUsd > 0 && (
                  <i
                    key={p.provider}
                    data-provider={p.provider}
                    style={{ width: `${(100 * p.proratedCostUsd) / entry.proratedCostUsd}%` }}
                  />
                ),
            )}
          </div>
        )}
        <dl>
          {entry.providers.map((p) => (
            <div className="billing-provider" key={p.provider} data-provider={p.provider}>
              <dt>
                <ProviderMark provider={p.provider} />
                {providerLabel(p.provider)}
              </dt>
              <dd
                title={`${p.advanceRecorded ? "Recorded" : "Assumed"} advance ${invoiceAmount(p.startCostUsd)} on ${start} · ${invoiceAmount(p.nextInvoiceUsd)} on ${invoiceDate}`}
              >
                {invoiceAmount(p.proratedCostUsd)}
              </dd>
            </div>
          ))}
        </dl>
        {entry.providers.some((p) => p.segments.length > 0) && <SeatHistory entry={entry} days={days} />}
      </div>
    </div>
  );
}

function BillingSeatNotice({ dates, today }: { dates: string[]; today: string }) {
  if (!dates.length) return null;
  if (dates.includes(today)) {
    return (
      <p className="billing-notice billing-warning">
        <Icon name="alert" />
        <strong>Too many seats assigned today.</strong>
      </p>
    );
  }

  const past = dates.filter((date) => date < today).length;
  const next = dates[past];
  return (
    <p className="billing-notice">
      <span>
        {past > 0 && `Seat assignments exceeded capacity on ${past} ${past === 1 ? "day" : "days"}.`}
        {past > 0 && next && " "}
        {next && (
          <>
            Seat shortage projected for <time dateTime={next}>{dayLabel(next, false)}</time>. No action needed today.
          </>
        )}
      </span>
    </p>
  );
}

export function MonthlyBilling({ months, today }: { months: HolderMonthlyBilling[]; today: string }) {
  const [selectedMonth, setSelectedMonth] = useState(months[0]?.month ?? "");
  const billing = months.find((m) => m.month === selectedMonth) ?? months[0];
  if (!billing || !months.some((m) => m.holders.length)) return null;
  const period = billingPeriod(billing);
  const credit = billing.totalNextInvoiceUsd < 0;

  return (
    <section className="panel settings-pools" aria-label="Monthly billing">
      <div className="sp-holders holder-billing">
        <header className="billing-head">
          <h2>Monthly billing</h2>
          {months.length > 1 ? (
            <label className="sp-select holder-month-select">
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
            <span>{monthLabel(billing.month)}</span>
          )}
          <p>{period.description}</p>
          <div className="billing-total" aria-live="polite" aria-atomic="true">
            <strong data-credit={credit || undefined}>{invoiceAmount(billing.totalNextInvoiceUsd)}</strong>
            <span>
              {credit ? "Net credit" : "Invoice total"} ·{" "}
              <time dateTime={billing.nextInvoiceDate}>
                {period.invoiceDate} {billing.nextInvoiceDate.slice(0, 4)}
              </time>
            </span>
          </div>
        </header>
        <ul className="billing-rows" key={billing.month}>
          {billing.holders.map((entry) => (
            <li key={entry.holderId}>
              <details>
                <summary className="billing-summary">
                  <span className="billing-name">
                    <HolderIcon holder={{ id: entry.holderId, name: entry.holderName }} />
                    <b>{entry.holderName}</b>
                  </span>
                  <strong data-credit={entry.nextInvoiceUsd < 0 || undefined}>
                    {entry.nextInvoiceUsd < 0 && <span>Credit </span>}
                    {invoiceAmount(entry.nextInvoiceUsd)}
                  </strong>
                  <Icon name="chevron" />
                </summary>
                <BillingBreakdown entry={entry} period={period} />
              </details>
            </li>
          ))}
        </ul>
        <BillingSeatNotice dates={billing.overAllocatedDates} today={today} />
      </div>
    </section>
  );
}

export function HoldersLedger({ overview, isAdmin }: { overview: HolderOverview; isAdmin?: boolean }) {
  const [unit, setUnit] = useState<Unit>("Seats");
  const { pools, holders, recentChanges } = overview;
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
