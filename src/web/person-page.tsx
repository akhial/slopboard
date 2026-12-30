// The developer report keeps the user, provider filter and month in the URL.
// Chart selection is local to the open period and survives background polling.
import { useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import type { PersonDayPoint, PersonDetail, PersonModelRow, PersonProviderRow, TokenCounts } from "../shared/api.ts";
import { Icon } from "./art.tsx";
import { CodexSpeeds, RequestSpeed } from "./codex-speed.tsx";
import { go, hrefFor, navigate, personHref, providerLabel, type UrlState } from "./data.ts";
import { clockFor, compact, count, dayLabel, full, hourLabel, monthLabel, pct, usd, WEEKDAYS } from "./format.ts";
import { ShareStatsButton } from "./share-dialog.tsx";
import { Avatar, personStyle, SplitBar, TOKEN_KINDS, useSize } from "./ui.tsx";
import "./person-page.css";

type Report = { detail: PersonDetail };
type Metric = "cost" | "tokens" | "requests" | "cache";
type SortBy = Exclude<Metric, "cache">;

const money = (cost: number | null) => (cost === null ? "Unpriced" : usd(cost));
const costLabel = (detail: PersonDetail) => (detail.costMode === "subscription" ? "Spend" : "API value");
const rate = (multiple: number) => `${multiple.toFixed(multiple >= 100 ? 0 : 1)}×`;
const dateLabel = (day: string) => `${dayLabel(day)} ${day.slice(0, 4)}`;

function cacheHit(tokens: TokenCounts) {
  const inputs = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  return inputs ? tokens.cacheRead / inputs : null;
}

function metricValue(row: PersonDayPoint | PersonModelRow | PersonProviderRow, key: Metric) {
  switch (key) {
    case "cost":
      return row.costUsd;
    case "tokens":
      return row.tokens.total;
    case "requests":
      return row.requests;
    case "cache":
      return cacheHit(row.tokens);
  }
}

function metricText(value: number | null, key: Metric) {
  if (key === "cost") return money(value);
  if (value === null) return "–";
  return key === "cache" ? pct(value) : key === "requests" ? count(value) : compact(value);
}

function Switch<T extends string>({
  label,
  choices,
  selected,
  onSelect,
  className = "",
}: {
  label: string;
  choices: readonly (readonly [T, string])[];
  selected: T;
  onSelect: (choice: T) => void;
  className?: string;
}) {
  return (
    <div role="group" aria-label={label} className={`pf-switch ${className}`}>
      {choices.map(([id, text]) => (
        <button key={id} type="button" aria-pressed={id === selected} onClick={() => onSelect(id)}>
          {text}
        </button>
      ))}
    </div>
  );
}

function Step({ label, onClick }: { label: string; onClick?: () => void }) {
  return (
    <button type="button" className="pf-step" disabled={!onClick} onClick={onClick} aria-label={label} title={label}>
      <Icon name="chevron" />
    </button>
  );
}

// Page large histories instead of growing the report by hundreds of rows.
function usePages<T>(items: readonly T[], limit = 8) {
  const [start, setStart] = useState(0);
  const at = Math.min(start, Math.max(0, Math.floor((items.length - 1) / limit) * limit));
  const rows = items.slice(at, at + limit);
  return {
    rows,
    reset: () => setStart(0),
    pager: items.length > limit && (
      <div className="pf-pages">
        <span aria-live="polite">
          {at + 1}–{at + rows.length} of {full(items.length)}
        </span>
        <Step label="Previous page" onClick={at > 0 ? () => setStart(at - limit) : undefined} />
        <Step label="Next page" onClick={at + limit < items.length ? () => setStart(at + limit) : undefined} />
      </div>
    ),
  };
}

function Header({ detail, requestedMonth, children }: Report & { requestedMonth: string | null; children: ReactNode }) {
  const { person, month } = detail;
  const months = [...detail.availableMonths];
  if (month !== "all" && !months.includes(month)) {
    months.push(month);
    months.sort().reverse();
  }
  const index = months.indexOf(month);
  const previous = index >= 0 ? months[index + 1] : null;
  const next = index > 0 ? months[index - 1] : null;
  const clock = clockFor(detail.timezone);
  return (
    <header className="pf-header person-hero">
      <div className="pf-identity">
        <div className="pf-badge">
          <Avatar id={person.id} ghost={person.unassigned} />
        </div>
        <div>
          <div className="pf-name">
            <h1>{person.name}</h1>
            {detail.people.length > 1 && (
              <label className="pf-picker">
                <Icon name="chevron" />
                <select
                  aria-label="Switch developer"
                  value={person.id}
                  onChange={(e) => navigate(personHref(e.currentTarget.value, requestedMonth))}
                >
                  {detail.people.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <p>
            {person.unassigned && <span>Unassigned</span>}
            {person.streakDays > 0 && (
              <strong>
                <Icon name="flame" /> {person.streakDays}d streak
              </strong>
            )}
            {person.lastSeenAt ? (
              <time dateTime={person.lastSeenAt} title={clock.stamp(person.lastSeenAt)}>
                Last seen {clock.dayTime(person.lastSeenAt)}
              </time>
            ) : (
              <span>No activity yet</span>
            )}
            {person.firstSeenAt && (
              <time dateTime={person.firstSeenAt} title={clock.stamp(person.firstSeenAt)}>
                First seen{" "}
                {new Date(person.firstSeenAt).toLocaleDateString("en-GB", {
                  dateStyle: "medium",
                  timeZone: clock.timezone,
                })}
              </time>
            )}
          </p>
        </div>
      </div>
      <nav className="pf-period" aria-label="Reporting period">
        <div>
          <Step
            label="Previous month"
            onClick={previous ? () => navigate(personHref(person.id, previous)) : undefined}
          />
          <label className="pf-picker">
            {monthLabel(month, "long")}
            <Icon name="chevron" />
            <select
              className="month-select"
              aria-label="Reporting month"
              value={month}
              onChange={(e) => navigate(personHref(person.id, e.currentTarget.value))}
            >
              {months.map((ym) => (
                <option key={ym} value={ym}>
                  {monthLabel(ym, "long")}
                </option>
              ))}
              <option value="all">All time</option>
            </select>
          </label>
          <Step label="Next month" onClick={next ? () => navigate(personHref(person.id, next)) : undefined} />
        </div>
        {months.length > 0 && (
          <a href={personHref(person.id, month === "all" ? months[0] : "all")} onClick={go}>
            {month === "all" ? "Latest" : "All time"}
          </a>
        )}
      </nav>
      {children}
    </header>
  );
}

function TokenMix({ tokens }: { tokens: TokenCounts }) {
  return (
    <div className="pf-mix">
      <SplitBar tokens={tokens} />
      <dl>
        {TOKEN_KINDS.map(({ key, label, hint }) => (
          <div key={key} title={`${hint} · ${full(tokens[key])}`}>
            <dt>
              <i className={`seg-${key}`} />
              {label}
            </dt>
            <dd>
              {compact(tokens[key])} <span>{tokens.total ? pct(tokens[key] / tokens.total) : "–"}</span>
            </dd>
          </div>
        ))}
      </dl>
      {tokens.reasoning > 0 && <small>{compact(tokens.reasoning)} reasoning tokens included in output</small>}
    </div>
  );
}

function Inspector({ detail, day, reset }: Report & { day?: PersonDayPoint; reset: () => void }) {
  const info = day ?? detail.summary;
  const hits = cacheHit(info.tokens);
  const sub = detail.costMode === "subscription";
  const ratio = !day && detail.summary.subsidyMultiplier;
  const baseRatio = !day && detail.summary.baseSubsidyMultiplier;
  const cost = day ? day.costUsd : detail.summary.avgDailyCostUsd;
  const tokens = day ? day.tokens.total : detail.summary.avgDailyTokens;
  return (
    <section className="pf-inspect">
      <div className="pf-row">
        <h2>{day ? dateLabel(day.day) : "Period details"}</h2>
        {day ? (
          <button className="pf-link" type="button" onClick={reset}>
            Reset
          </button>
        ) : (
          <span>{monthLabel(detail.month)}</span>
        )}
      </div>
      <dl className="pf-pair">
        <div>
          <dt>
            {costLabel(detail)}
            {!day && " / active day"}
          </dt>
          <dd>{money(cost)}</dd>
        </div>
        <div>
          <dt>Tokens{!day && " / active day"}</dt>
          <dd title={full(tokens)}>{compact(tokens)}</dd>
        </div>
      </dl>
      <TokenMix tokens={info.tokens} />
      <dl className="pf-details">
        {sub && (
          <div>
            <dt>API list value</dt>
            <dd>
              {ratio ? (
                <em title="API list value per dollar of subscription spend, for requests with both prices">
                  {rate(ratio)}
                </em>
              ) : null}
              {baseRatio ? (
                <span title="1× baseline subsidization excluding temporary usage-multiplier promotions">
                  ({rate(baseRatio)} base)
                </span>
              ) : null}{" "}
              {money(info.listCostUsd)}
            </dd>
          </div>
        )}
        {day ? (
          <>
            <div>
              <dt>Requests</dt>
              <dd>
                {info.failedRequests > 0 && <span className="pf-bad">{full(info.failedRequests)} failed</span>}{" "}
                {full(info.requests)}
              </dd>
            </div>
            <div>
              <dt>Cache hit</dt>
              <dd>{hits === null ? "–" : pct(hits)}</dd>
            </div>
          </>
        ) : (
          sub &&
          detail.summary.quotaWeeks > 0 && (
            <div>
              <dt>Weekly quota used</dt>
              <dd>{pct(detail.summary.quotaWeeks)}</dd>
            </div>
          )
        )}
        <div>
          <dt>Threads</dt>
          <dd>{full(info.threads)}</dd>
        </div>
        <div>
          <dt>Subagents</dt>
          <dd>
            {!day && info.subagents > 0 && <span>{pct(detail.summary.subagentTokenShare)} of tokens</span>}{" "}
            {full(info.subagents)}
          </dd>
        </div>
      </dl>
    </section>
  );
}

function Metrics({ detail, metric, change }: Report & { metric: Metric; change: (choice: Metric) => void }) {
  const s = detail.summary;
  const parts = [
    [
      "cost",
      detail.costMode === "subscription" ? "Subscription spend" : "API list value",
      s.costUsd,
      s.costUsd !== null && s.teamCostUsd ? `${pct(s.costUsd / s.teamCostUsd)} of team` : "No metered spend",
      "wallet",
    ],
    [
      "tokens",
      "Total tokens",
      s.tokens.total,
      s.teamTokens ? `${pct(s.tokens.total / s.teamTokens)} of team` : "No tokens",
      "layers",
    ],
    ["requests", "Requests", s.requests, `${full(s.failedRequests)} failed`, "requests"],
    ["cache", "Cache hit rate", cacheHit(s.tokens), `${compact(s.tokens.cacheRead)} cached`, "gauge"],
  ] as const;
  return (
    <div className="pf-metrics" role="group" aria-label="Daily metric">
      {parts.map(([key, label, value, note, icon]) => (
        <button key={key} type="button" aria-pressed={metric === key} onClick={() => change(key)}>
          <span>
            <Icon name={icon} />
            {label}
          </span>
          <b title={value !== null && (key === "tokens" || key === "requests") ? full(value) : undefined}>
            {metricText(value, key)}
          </b>
          <small>{note}</small>
        </button>
      ))}
    </div>
  );
}

function niceLimit(value: number) {
  if (value <= 0) return 1;
  const unit = 10 ** Math.floor(Math.log10(value));
  return (Math.ceil((value / unit) * 2) / 2) * unit;
}

function axisValue(n: number, metric: Metric) {
  if (metric === "cache") return pct(n);
  if (!n) return metric === "cost" ? "$0" : "0";
  if (metric !== "cost") return n >= 1000 ? compact(n) : String(Math.round(n * 100) / 100);
  if (n >= 1000) return "$" + compact(n);
  return n < 0.01 ? (n * 1e6).toPrecision(3) + "µ$" : "$" + Number(n.toPrecision(3));
}

// One focus stop for the chart. Arrow keys and a pair of visible controls also
// reach individual dates when there are more days than horizontal pixels.
function DailyChart({
  detail,
  metric,
  selected,
  setSelected: select,
  preview,
  showTable,
}: Report & {
  showTable: () => void;
  metric: Metric;
  selected: number | null;
  setSelected: (index: number | null) => void;
  preview: (index: number | null) => void;
}) {
  const { daily, summary } = detail;
  const wrap = useRef<HTMLDivElement>(null);
  const { width, rem } = useSize(wrap);
  const n = daily.length;
  const values = daily.map((day) => metricValue(day, metric));
  const peak = values.reduce<number>((at, value, i) => ((value ?? 0) > (values[at] ?? 0) ? i : at), -1);
  const max = metric === "cache" ? 1 : niceLimit(values[peak] ?? 0);
  const average =
    metric === "cost"
      ? summary.avgDailyCostUsd
      : metric === "tokens"
        ? summary.avgDailyTokens
        : metric === "cache"
          ? cacheHit(summary.tokens)
          : summary.activeDays
            ? summary.requests / summary.activeDays
            : null;
  const ticks = [1, 0.75, 0.5, 0.25, 0].map((f) => max * f);
  const labels = ticks.map((t) => axisValue(t, metric));
  const left = Math.max(...labels.map((x) => x.length)) * rem * 0.44 + rem * 0.6;
  const inner = Math.max(width - left - 6, 1);
  const height = rem * (width < 420 ? 10 : 12.5);
  const top = rem * 2;
  const bottom = top + height;
  const step = inner / n;
  const bar = Math.min(step * 0.68, rem * 2.9);
  const x = (i: number) => left + step * (i + 0.5);
  const y = (v: number) => bottom - (height * v) / max;
  const sparse = n < summary.daysInPeriod;
  const labelSlots = Math.max(2, Math.floor(inner / (rem * 3.25)));
  const every = Math.ceil(n / labelSlots);
  const point = selected !== null ? daily[selected] : null;
  const marker = selected ?? peak;
  const markerText = marker >= 0 ? metricText(values[marker] ?? null, metric) : null;

  const keyMove = (e: KeyboardEvent) => {
    const prev = selected ?? n;
    switch (e.key) {
      case "ArrowRight":
      case "ArrowUp":
        select(Math.min(n - 1, (selected ?? -1) + 1));
        break;
      case "ArrowLeft":
      case "ArrowDown":
        select(prev > 0 ? prev - 1 : null);
        break;
      case "Home":
        select(0);
        break;
      case "End":
        select(n - 1);
        break;
      case "Escape":
        select(null);
        break;
      default:
        return;
    }
    e.preventDefault();
  };
  const indexAt = (clientX: number) =>
    Math.max(
      0,
      Math.min(n - 1, Math.floor((clientX - (wrap.current?.getBoundingClientRect().left ?? 0) - left) / step)),
    );
  const name = { cost: costLabel(detail), tokens: "Tokens", requests: "Requests", cache: "Cache hit rate" }[metric];
  const hasUnpriced = metric === "cost" && daily.some((d) => d.requests && d.costUsd === null);
  return (
    <div className="pf-plot">
      <div className="pf-row">
        <h2>{name} per day</h2>
        <div className="pf-steps">
          <Step label="Previous day" onClick={selected === 0 ? undefined : () => select((selected ?? n) - 1)} />
          <Step label="Next day" onClick={selected === n - 1 ? undefined : () => select((selected ?? -1) + 1)} />
        </div>
      </div>
      <div className="pf-key">
        <span>
          {summary.activeDays} of {summary.daysInPeriod} days active
        </span>
        {average !== null && (
          <span>
            <i />
            {metricText(average, metric)} {metric === "cache" ? "overall" : "per active day"}
          </span>
        )}
      </div>
      <div
        className="pf-graph"
        ref={wrap}
        tabIndex={0}
        role="slider"
        aria-label={`Inspect daily ${name.toLowerCase()}`}
        aria-valuemin={0}
        aria-valuemax={n}
        aria-valuenow={selected === null ? 0 : selected + 1}
        aria-valuetext={
          point ? `${dateLabel(point.day)}, ${metricText(metricValue(point, metric), metric)}` : "Whole period"
        }
        onKeyDown={keyMove}
        onPointerMove={(e) => {
          if (e.pointerType === "mouse" && !e.buttons) preview(indexAt(e.clientX));
        }}
        onPointerLeave={() => preview(null)}
        onClick={(e) => select(indexAt(e.clientX))}
      >
        {width > 0 && (
          <svg width={width} height={bottom + rem * 2} aria-hidden="true">
            <defs>
              <linearGradient id="pf-bar-fill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--pf-bar)" />
                <stop offset="100%" stopColor="var(--pf-bar)" stopOpacity=".8" />
              </linearGradient>
            </defs>
            {ticks.map((v, i) => (
              <g key={v}>
                <line className="pf-grid" x1={left} x2={width - 6} y1={y(v)} y2={y(v)} />
                <text x={left - rem * 0.48} y={y(v)} textAnchor="end" dominantBaseline="middle">
                  {labels[i]}
                </text>
              </g>
            ))}
            {daily.map((day, i) => {
              const value = values[i] ?? 0;
              const center = x(i);
              const barX = center - bar / 2;
              const showLabel = (i % every === 0 && n - 1 - i >= every) || i === n - 1;
              const narrow = step < rem * 3;
              let total = 0;
              return (
                <g key={day.day} opacity={selected === null || i === selected ? 1 : 0.52}>
                  {selected === i && (
                    <rect x={center - step / 2} y={top} width={step} height={height} fill="var(--pc)" opacity=".11" />
                  )}
                  {metric === "tokens" ? (
                    TOKEN_KINDS.map(({ key }) => {
                      const base = y(total);
                      total += day.tokens[key];
                      return (
                        <rect
                          key={key}
                          x={barX}
                          y={y(total)}
                          width={bar}
                          height={base - y(total)}
                          className={`seg-${key}`}
                        />
                      );
                    })
                  ) : value > 0 ? (
                    <g>
                      <rect
                        x={barX}
                        y={y(value)}
                        width={bar}
                        height={bottom - y(value)}
                        rx={Math.min(bar * 0.1, 3)}
                        fill="url(#pf-bar-fill)"
                      />
                      {metric === "requests" && day.failedRequests > 0 && (
                        <rect
                          x={barX}
                          y={y(value)}
                          width={bar}
                          height={Math.max(1, y(value - day.failedRequests) - y(value))}
                          fill="var(--red)"
                        />
                      )}
                    </g>
                  ) : hasUnpriced && day.requests > 0 && day.costUsd === null ? (
                    <rect x={barX} y={bottom - 6} width={bar} height="6" fill="var(--faint)" />
                  ) : null}
                  {showLabel && (
                    <text x={center} y={bottom + rem * 1.35} textAnchor={narrow && i === n - 1 ? "end" : "middle"}>
                      {n > 31 || n <= 10 ? dayLabel(day.day, false) : day.day.slice(8)}
                    </text>
                  )}
                </g>
              );
            })}
            {average !== null && average > 0 && (
              <line className="pf-average" x1={left} x2={width - 6} y1={y(average)} y2={y(average)} />
            )}
            {markerText && (
              <text
                className="pf-marker"
                x={Math.min(width - rem * 2.1, Math.max(left + rem * 2, x(marker)))}
                y={y(values[marker] ?? 0) - rem * 0.69}
                textAnchor="middle"
              >
                {markerText}
              </text>
            )}
          </svg>
        )}
      </div>
      <div className="pf-row pf-bottom">
        {peak !== -1 && (
          <button className="pf-link" type="button" onClick={() => select(peak)}>
            <Icon name="activity" /> Peak {dayLabel(daily[peak]!.day, false)} · {metricText(values[peak]!, metric)}
          </button>
        )}
        {hasUnpriced && <span>Gray marks unpriced days</span>}
        {sparse && <span>Only active days shown</span>}
        {metric === "requests" && summary.failedRequests > 0 && <span>Red marks failures</span>}
        <button
          className="pf-link daily-ledger-toggle"
          type="button"
          onClick={showTable}
          aria-label="Show daily breakdown table"
        >
          <Icon name="layers" /> Table
        </button>
      </div>
    </div>
  );
}

function DailyLedger({ detail, inspect }: Report & { inspect: (index: number | null) => void }) {
  const sub = detail.costMode === "subscription";
  const { rows, pager } = usePages([...detail.daily].reverse());
  return (
    <div className="daily-ledger-wrap">
      <div className="pf-row pf-heading">
        <h2>Daily breakdown</h2>
        <button type="button" className="pf-link daily-ledger-toggle" onClick={() => inspect(null)}>
          <Icon name="board" /> Chart
        </button>
      </div>
      <div className="pf-table-scroll" tabIndex={0} role="region" aria-label="Daily breakdown">
        <table>
          <thead>
            <tr>
              <th>Date</th>
              <th>{costLabel(detail)}</th>
              {sub && <th>API list</th>}
              <th>Tokens</th>
              <th>Cache hit</th>
              <th>Requests</th>
              <th>Threads</th>
              <th>Subagents</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((d) => {
              const hits = cacheHit(d.tokens);
              return (
                <tr key={d.day}>
                  <th scope="row">
                    <button className="pf-link" type="button" onClick={() => inspect(detail.daily.indexOf(d))}>
                      {detail.month === "all" ? dateLabel(d.day) : dayLabel(d.day)} <Icon name="open" />
                    </button>
                  </th>
                  <td>{money(d.costUsd)}</td>
                  {sub && <td>{money(d.listCostUsd)}</td>}
                  <td title={full(d.tokens.total)}>{compact(d.tokens.total)}</td>
                  <td>{hits === null ? "–" : pct(hits)}</td>
                  <td>
                    {full(d.requests)}
                    {d.failedRequests > 0 && <small className="pf-bad">{full(d.failedRequests)} failed</small>}
                  </td>
                  <td>{full(d.threads)}</td>
                  <td>{full(d.subagents)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {pager}
    </div>
  );
}

function Trends({ detail }: Report) {
  const [metric, setMetric] = useState<Metric>(detail.summary.costUsd === null ? "tokens" : "cost");
  const [table, setTable] = useState(false);
  const [pinned, setPinned] = useState<number | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const selected = preview ?? pinned;
  const day = selected !== null ? detail.daily[selected] : undefined;
  const select = (index: number | null) => {
    setPinned(index);
    setPreview(null);
    setTable(false);
  };
  const { summary } = detail;
  return (
    <div className="pf-panel">
      <Metrics
        detail={detail}
        metric={metric}
        change={(key) => {
          setMetric(key);
          setTable(false);
        }}
      />
      {!summary.requests || !detail.daily.length ? (
        <NoActivity detail={detail} />
      ) : table ? (
        <DailyLedger detail={detail} inspect={select} />
      ) : (
        <div className="pf-trends">
          <DailyChart
            detail={detail}
            metric={metric}
            selected={selected}
            setSelected={select}
            preview={setPreview}
            showTable={() => setTable(true)}
          />
          <Inspector detail={detail} day={day} reset={() => select(null)} />
        </div>
      )}
    </div>
  );
}

function NoActivity({ detail }: Report) {
  return (
    <div className="pf-empty">
      <Icon name="activity" />
      <h2>No requests {detail.month === "all" ? "yet" : `in ${monthLabel(detail.month, "long")}`}</h2>
      {detail.months.length > 0 && (
        <a className="pf-link" href={personHref(detail.person.id, detail.months[0]!.month)} onClick={go}>
          View {monthLabel(detail.months[0]!.month)} <Icon name="open" />
        </a>
      )}
      {detail.providers && <p>Try another provider to see more activity.</p>}
    </div>
  );
}

function Months({ detail }: Report) {
  const { months } = detail;
  const { rows, pager } = usePages(months);
  if (!months.length) return <NoActivity detail={detail} />;
  const sub = detail.costMode === "subscription";
  const max = Math.max(...months.map((m) => m.costUsd ?? 0));
  const total = (key: "costUsd" | "listCostUsd") =>
    months.some((m) => m[key] !== null) ? months.reduce((s, m) => s + (m[key] ?? 0), 0) : null;
  const activeDays = months.reduce((s, m) => s + m.activeDays, 0);
  const tokens = months.reduce((s, m) => s + m.tokens.total, 0);
  const cost = total("costUsd");
  const monthLink = (month: string) => (
    <a
      className="pf-link"
      aria-current={detail.month === month ? "page" : undefined}
      href={hrefFor({ month, profile: null })}
      onClick={go}
    >
      {monthLabel(month)} <Icon name="open" />
    </a>
  );
  return (
    <section className="pf-panel">
      <div className="pf-row pf-heading">
        <h2>Monthly history</h2>
        <span>
          {months.length} active {months.length === 1 ? "month" : "months"}
        </span>
      </div>
      <div className="pf-table-scroll" tabIndex={0} role="region" aria-label="Monthly spending and activity">
        <table>
          <thead>
            <tr>
              <th>Month</th>
              <th>{costLabel(detail)}</th>
              <th>Tokens</th>
              <th>Per active day</th>
              <th>Days active</th>
              <th>Requests</th>
              <th>Threads</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((m) => (
              <tr key={m.month} aria-current={m.month === detail.month ? "true" : undefined}>
                <th scope="row">{monthLink(m.month)}</th>
                <td>
                  <b>{money(m.costUsd)}</b>
                  {sub && <small>{money(m.listCostUsd)} list</small>}
                  {max > 0 && m.costUsd !== null && (
                    <div className="pf-meter">
                      <i style={{ width: `${(100 * m.costUsd) / max}%` }} />
                    </div>
                  )}
                </td>
                <td title={full(m.tokens.total)}>
                  {compact(m.tokens.total)}
                  <SplitBar tokens={m.tokens} />
                </td>
                <td>
                  {m.avgDailyCostUsd === null ? "–" : usd(m.avgDailyCostUsd)}
                  <small>{compact(m.avgDailyTokens)} tokens</small>
                </td>
                <td>
                  {m.activeDays} / {m.daysInPeriod}
                </td>
                <td>
                  {full(m.requests)}
                  {m.failedRequests > 0 && <small className="pf-bad">{full(m.failedRequests)} failed</small>}
                </td>
                <td>{full(m.threads)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">{monthLink("all")}</th>
              <td>
                {money(cost)}
                {sub && <small>{money(total("listCostUsd"))} list</small>}
              </td>
              <td title={full(tokens)}>{compact(tokens)}</td>
              <td>
                {cost !== null && activeDays ? usd(cost / activeDays) : "–"}
                {activeDays > 0 && <small>{compact(tokens / activeDays)} tokens</small>}
              </td>
              <td>{full(activeDays)}</td>
              <td>{full(months.reduce((n, m) => n + m.requests, 0))}</td>
              <td title="A thread can span multiple months">–</td>
            </tr>
          </tfoot>
        </table>
      </div>
      {pager}
    </section>
  );
}

function Models({ detail }: Report) {
  const [group, groupBy] = useState<"models" | "providers">("models");
  const [sort, setSort] = useState<SortBy>(detail.summary.costUsd === null ? "tokens" : "cost");
  const sub = detail.costMode === "subscription";
  const data = group === "models" ? detail.models : detail.byProvider;
  const sorted = [...data].sort(
    (a, b) => (metricValue(b, sort) ?? -1) - (metricValue(a, sort) ?? -1) || b.tokens.total - a.tokens.total,
  );
  const total =
    sort === "cost"
      ? detail.summary.costUsd
      : sort === "tokens"
        ? detail.summary.tokens.total
        : detail.summary.requests;
  const { rows, pager, reset } = usePages<PersonModelRow | PersonProviderRow>(sorted);
  return (
    <section className="pf-panel">
      <div className="pf-row pf-heading">
        <Switch
          label="Group costs"
          selected={group}
          onSelect={(v) => {
            groupBy(v);
            reset();
          }}
          choices={[
            ["models", "Models"],
            ["providers", "Providers"],
          ]}
        />
        <Switch
          className="sort-pills"
          label="Sort by"
          selected={sort}
          onSelect={(v) => {
            setSort(v);
            reset();
          }}
          choices={[
            ["cost", costLabel(detail)],
            ["tokens", "Tokens"],
            ["requests", "Requests"],
          ]}
        />
      </div>
      {!rows.length && <NoActivity detail={detail} />}
      {rows.map((row) => {
        const model = "model" in row ? row : null;
        const label = providerLabel(row.provider);
        const modelCount = model ? null : detail.models.filter((m) => m.provider === row.provider).length;
        const amount = metricValue(row, sort);
        const share = amount !== null && total ? Math.min(1, amount / total) : null;
        return (
          <details className="pf-model" key={model?.model ?? row.provider}>
            <summary>
              <div className="pf-model-name">
                <b>{model?.displayName ?? label}</b>
                <small>{model ? label : `${modelCount} ${modelCount === 1 ? "model" : "models"}`}</small>
              </div>
              <div className="pf-model-share">
                <div className="pf-meter">{share !== null && <i style={{ width: `${100 * share}%` }} />}</div>
                {share !== null ? pct(share) : "–"}
              </div>
              <div className="pf-model-value">
                <b>{metricText(amount, sort)}</b>
                <small>{sort === "cost" ? (sub ? "spend" : "API list") : sort}</small>
              </div>
              <Icon name="chevron" />
            </summary>
            <div className="pf-model-body">
              <div>
                {model && <code>{model.model}</code>}
                <TokenMix tokens={row.tokens} />
              </div>
              <dl className="pf-details">
                <div>
                  <dt>{costLabel(detail)}</dt>
                  <dd>
                    {model?.costShare != null && <span>{pct(model.costShare)} of total</span>} {money(row.costUsd)}
                  </dd>
                </div>
                {sub && (
                  <div>
                    <dt>API list</dt>
                    <dd>
                      {row.subsidyMultiplier !== null && (
                        <em title="API list value per dollar of subscription spend, for requests with both prices">
                          {rate(row.subsidyMultiplier)}
                        </em>
                      )}
                      {row.baseSubsidyMultiplier !== null && (
                        <span title="1× baseline subsidization excluding temporary usage-multiplier promotions">
                          ({rate(row.baseSubsidyMultiplier)} base)
                        </span>
                      )}{" "}
                      {money(row.listCostUsd)}
                    </dd>
                  </div>
                )}
                <div>
                  <dt>Requests</dt>
                  <dd>
                    {model && model.failedRequests > 0 && (
                      <span className="pf-bad">{full(model.failedRequests)} failed</span>
                    )}{" "}
                    {full(row.requests)}
                  </dd>
                </div>
                <div>
                  <dt>Tokens</dt>
                  <dd>
                    {model && <span>{pct(model.tokenShare)} of total</span>} {full(row.tokens.total)}
                  </dd>
                </div>
                {sub && row.quotaWeeks > 0 && (
                  <div>
                    <dt>Weekly quota used</dt>
                    <dd>{pct(row.quotaWeeks)}</dd>
                  </div>
                )}
              </dl>
            </div>
          </details>
        );
      })}
      {pager}
    </section>
  );
}

function ActivityMap({ detail }: Report) {
  const [cell, setCell] = useState<number | null>(null);
  const hours = Array.from({ length: 24 }, (_, i) => i);
  const cells = new Map(detail.heatmap.map((event) => [event.weekday * 24 + event.hour, event]));
  const peak = detail.heatmap.reduce(
    (best, event) =>
      !best || event.tokens > best.tokens || (!best.tokens && event.requests > best.requests) ? event : best,
    detail.heatmap[0],
  );
  const at = cell ?? (peak ? peak.weekday * 24 + peak.hour : 0);
  const shown = cells.get(at);
  const move = (e: KeyboardEvent) => {
    const day = Math.floor(at / 24);
    const hour = at % 24;
    switch (e.key) {
      case "ArrowRight":
        setCell(day * 24 + ((hour + 1) % 24));
        break;
      case "ArrowLeft":
        setCell(day * 24 + ((hour + 23) % 24));
        break;
      case "ArrowUp":
        setCell(((day + 6) % 7) * 24 + hour);
        break;
      case "ArrowDown":
        setCell(((day + 1) % 7) * 24 + hour);
        break;
      case "Home":
        setCell(day * 24);
        break;
      case "End":
        setCell(day * 24 + 23);
        break;
      case "Escape":
        setCell(null);
        break;
      default:
        return;
    }
    e.preventDefault();
  };
  return (
    <section className="pf-panel pf-hours">
      <div className="pf-row">
        <h2>Activity by hour</h2>
        <span>{detail.timezone}</span>
      </div>
      <div
        className="pf-map"
        role="group"
        tabIndex={0}
        aria-label="Weekly activity. Use arrow keys to inspect hours."
        onKeyDown={move}
        onBlur={() => setCell(null)}
        onPointerLeave={(e) => {
          if (e.pointerType === "mouse") setCell(null);
        }}
      >
        {hours.map(
          (h) =>
            h % 3 === 0 && (
              <span key={h} style={{ gridColumn: `${h + 2} / span 2` }}>
                {String(h).padStart(2, "0")}
              </span>
            ),
        )}
        {WEEKDAYS.map((name, day) => [
          <span key={name} style={{ gridRow: day + 2 }}>
            {name}
          </span>,
          ...hours.map((hour) => {
            const id = day * 24 + hour;
            const info = cells.get(id);
            const value =
              info && peak ? (peak.tokens ? info.tokens / peak.tokens : info.requests / Math.max(peak.requests, 1)) : 0;
            return (
              <i
                key={id}
                data-picked={id === at}
                onPointerMove={() => setCell(id)}
                onPointerDown={() => setCell(id)}
                style={{
                  gridRow: day + 2,
                  gridColumn: hour + 2,
                  background: info
                    ? `color-mix(in oklab, var(--gold) ${14 + 86 * Math.sqrt(value)}%, var(--card-2))`
                    : undefined,
                }}
              />
            );
          }),
        ])}
      </div>
      <p className="pf-slot" aria-live="polite">
        <b>
          {cell === null ? "Peak · " : ""}
          {WEEKDAYS[Math.floor(at / 24)]} {hourLabel(at % 24)}
        </b>{" "}
        {compact(shown?.tokens ?? 0)} tokens · {full(shown?.requests ?? 0)} requests
      </p>
      {detail.summary.peakHour !== null && (
        <p className="pf-note">Across all days, the most tokens were used at {hourLabel(detail.summary.peakHour)}.</p>
      )}
    </section>
  );
}

function Requests({ detail }: Report) {
  const [filter, setFilter] = useState<"all" | "subagent" | "failed">("all");
  const { rows, pager, reset } = usePages(
    detail.recent.filter((e) => filter === "all" || e[filter]),
    6,
  );
  const clock = clockFor(detail.timezone);
  return (
    <section className="pf-panel pf-requests">
      <div className="pf-row pf-heading">
        <h2>Latest {detail.recent.length} requests</h2>
        <Switch
          label="Filter latest requests"
          selected={filter}
          onSelect={(v) => {
            setFilter(v);
            reset();
          }}
          choices={[
            ["all", "All"],
            ["subagent", "Subagents"],
            ["failed", "Failed"],
          ]}
        />
      </div>
      {!rows.length && <p className="pf-empty">No matching requests.</p>}
      <ol>
        {rows.map((event, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: recent requests have no unique id and can share timestamps
          <li key={`${event.at}-${i}`} className="pf-request">
            <time dateTime={event.at} title={clock.stamp(event.at)}>
              {clock.timeSec(event.at)}
              <small>{clock.date(event.at)}</small>
            </time>
            <div>
              <b title={event.model}>{event.modelName || event.model}</b>
              {event.subagent && <small>Subagent</small>}
              {event.failed && <small className="pf-bad">Failed</small>}
            </div>
            <span title={full(event.totalTokens)}>
              {compact(event.totalTokens)} <small>tokens</small>
            </span>
            <b>{money(event.costUsd)}</b>
            {event.codex && <RequestSpeed codex={event.codex} />}
          </li>
        ))}
      </ol>
      {pager}
    </section>
  );
}

export function PersonNotFound({ personId, error }: { personId: string; error: string }) {
  return (
    <main className="profile pf-empty state-down">
      <Icon name="board" />
      <h1>Developer not found</h1>
      <p>
        There’s no usage report for <code>{personId}</code>. Select another developer to continue.
      </p>
      <details>
        <summary>Error details</summary>
        <pre>{error}</pre>
      </details>
    </main>
  );
}

export function PersonPage({
  detail,
  requestedMonth,
  switching,
  section,
}: Report & { requestedMonth: string | null; switching: boolean; section: UrlState["profile"] }) {
  const tabs = [
    [null, "Overview", "board"],
    ["models", "Models", "layers"],
    ["activity", "Activity", "activity"],
    ["history", "History", "wallet"],
  ] as const;
  const period = `${detail.person.id}/${detail.month}/${detail.providers?.join(",")}`;
  return (
    <main className="profile person-page" aria-busy={switching} style={personStyle(detail.person.id)}>
      <Header detail={detail} requestedMonth={requestedMonth}>
        <ShareStatsButton key={period} detail={detail} disabled={switching} />
      </Header>
      <nav className="pf-tabs" aria-label="Developer report">
        {tabs.map(([id, label, icon]) => (
          <a
            key={label}
            href={hrefFor({ profile: id })}
            onClick={go}
            aria-current={id === section ? "page" : undefined}
          >
            <Icon name={icon} />
            {label}
          </a>
        ))}
      </nav>
      <div key={period} className="pf-content">
        {section === null && <Trends detail={detail} />}
        {section === "models" && (
          <>
            <CodexSpeeds models={detail.models} profile />
            <Models detail={detail} />
          </>
        )}
        {section === "activity" &&
          (detail.summary.requests ? (
            <div className="pf-activity">
              <ActivityMap detail={detail} />
              <Requests detail={detail} />
            </div>
          ) : (
            <NoActivity detail={detail} />
          ))}
        {section === "history" && <Months detail={detail} />}
      </div>
    </main>
  );
}
