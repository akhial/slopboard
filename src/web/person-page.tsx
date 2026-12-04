// Dedicated per-user detail page (/people/:id):
// monthly spend history, daily cost & token charts, per-model & per-provider breakdown,
// personal activity heatmap, and recent requests.

import { useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type {
  CostMode,
  HeatCell,
  LiveEvent,
  PersonDayPoint,
  PersonDetail,
  PersonModelRow,
  PersonMonthSummary,
  PersonProviderRow,
} from "../shared/api.ts";
import { Cutout, Icon } from "./art.tsx";
import { colourOf } from "./colors.ts";
import { boardHref, go, personHref, providerLabel } from "./data.ts";
import { clockFor, compact, dayLabel, full, hourLabel, monthLabel, pct, usd, WEEKDAYS } from "./format.ts";
import { Avatar, Num, personStyle, SectionHead, SplitBar, SplitLegend, TOKEN_KINDS, useSize } from "./ui.tsx";

function niceCeil(value: number): number {
  if (value <= 0) return 1;
  const power = Math.pow(10, Math.floor(Math.log10(value)));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    if (m * power >= value) return m * power;
  }
  return 10 * power;
}

function formatUsdTicks(ticks: readonly number[]): string[] {
  if (ticks.every((t) => t === 0)) return ticks.map(() => "$0");
  const max = Math.max(...ticks);
  if (max >= 1000) return ticks.map((t) => `$${compact(t)}`);
  const pick = (scale: number, prefix: string, suffix: string, maxDecimals: number): string[] | null => {
    for (let d = 0; d <= maxDecimals; d++) {
      const out = ticks.map((t) => `${prefix}${(t * scale).toFixed(d)}${suffix}`);
      if (new Set(out).size === out.length && out[0] !== `${prefix}${(0).toFixed(d)}${suffix}`) return out;
    }
    return null;
  };
  return (
    pick(1, "$", "", 4) ??
    pick(1e6, "", "µ$", 4) ??
    ticks.map((t) => `$${t.toExponential(1)}`)
  );
}

function fmtMult(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "–";
  if (n >= 100) return `${Math.round(n)}×`;
  return `${n.toFixed(1)}×`;
}

// ------------------------------------------------------------ suspect switcher

function PersonSwitcher({ detail, requestedMonth }: { detail: PersonDetail; requestedMonth: string | null }) {
  if (detail.people.length <= 1) return null;
  return (
    <nav className="person-switcher" aria-label="Switch suspect">
      <span className="person-switcher-label">Suspects</span>
      <div className="person-switcher-pills">
        {detail.people.map((p) => {
          const active = p.id === detail.person.id;
          return (
            <a
              key={p.id}
              href={personHref(p.id, requestedMonth)}
              onClick={go}
              className={`person-chip ${active ? "is-active" : ""} ${p.unassigned ? "is-ghost" : ""}`}
              style={personStyle(p.id)}
              aria-current={active ? "page" : undefined}
            >
              <i className="who-dot" aria-hidden="true" />
              <span>{p.name}</span>
            </a>
          );
        })}
      </div>
    </nav>
  );
}

// ------------------------------------------------------------ header & month picker

function PersonHero({ detail }: { detail: PersonDetail }) {
  const { person, summary, costMode } = detail;
  const clock = clockFor(detail.timezone);
  const isSub = costMode === "subscription";

  // Build ordered list of selectable months (newest first), keeping the active month visible even if quiet.
  const monthList = [...detail.availableMonths];
  if (detail.month !== "all" && !monthList.includes(detail.month)) {
    monthList.push(detail.month);
    monthList.sort((a, b) => b.localeCompare(a));
  }
  const activeMonthIdx = detail.month === "all" ? -1 : monthList.indexOf(detail.month);
  const olderMonth = activeMonthIdx >= 0 && activeMonthIdx < monthList.length - 1 ? monthList[activeMonthIdx + 1] : null;
  const newerMonth = activeMonthIdx > 0 ? monthList[activeMonthIdx - 1] : null;

  const metaParts = [
    person.firstSeenAt ? `first seen ${clock.date(person.firstSeenAt)}` : "no activity recorded yet",
    person.lastSeenAt ? `last seen ${clock.dayTime(person.lastSeenAt)}` : null,
    person.streakDays > 0 ? `${person.streakDays}d streak` : null,
    summary.peakHour !== null ? `peaks ${hourLabel(summary.peakHour)}` : null,
  ].filter(Boolean);

  const teamSpendShare =
    summary.costUsd !== null && summary.teamCostUsd !== null && summary.teamCostUsd > 0
      ? Math.min(1, Math.max(0, summary.costUsd / summary.teamCostUsd))
      : null;
  const teamTokenShare =
    summary.teamTokens > 0 ? Math.min(1, Math.max(0, summary.tokens.total / summary.teamTokens)) : null;

  const periodTitle = detail.month === "all" ? "All time" : monthLabel(detail.month, "long");

  return (
    <section className="person-hero" aria-labelledby="person-name">
      <div className="person-hero-top">
        <div className="person-id" style={personStyle(person.id)}>
          <Avatar id={person.id} name={person.name} ghost={person.unassigned} className="avatar-xl" />
          <div className="person-id-text">
            <h1 id="person-name">
              {person.name}
              {person.unassigned ? <span className="tag tag-ghost">unclaimed</span> : null}
            </h1>
            <p className="person-meta">{metaParts.join(" · ")}</p>
          </div>
        </div>

        <nav className="month-nav" aria-label="Select month">
          {detail.month !== "all" && monthList.length > 1 ? (
            <div className="month-step">
              {olderMonth ? (
                <a
                  href={personHref(person.id, olderMonth)}
                  onClick={go}
                  className="month-step-btn"
                  title={`Previous month (${monthLabel(olderMonth)})`}
                  aria-label={`Previous month: ${monthLabel(olderMonth)}`}
                >
                  ‹
                </a>
              ) : (
                <span className="month-step-btn is-disabled" aria-hidden="true">
                  ‹
                </span>
              )}
              {newerMonth ? (
                <a
                  href={personHref(person.id, newerMonth)}
                  onClick={go}
                  className="month-step-btn"
                  title={`Next month (${monthLabel(newerMonth)})`}
                  aria-label={`Next month: ${monthLabel(newerMonth)}`}
                >
                  ›
                </a>
              ) : (
                <span className="month-step-btn is-disabled" aria-hidden="true">
                  ›
                </span>
              )}
            </div>
          ) : null}
          <div className="month-pills">
            {monthList.map((ym) => (
              <a
                key={ym}
                href={personHref(person.id, ym)}
                onClick={go}
                aria-current={detail.month === ym ? "page" : undefined}
              >
                {monthLabel(ym)}
              </a>
            ))}
            <a
              href={personHref(person.id, "all")}
              onClick={go}
              aria-current={detail.month === "all" ? "page" : undefined}
            >
              All time
            </a>
          </div>
        </nav>
      </div>

      <p className="person-period-note">
        Showing <b>{periodTitle}</b>
        {detail.providers ? ` · filtered to ${detail.providers.map(providerLabel).join(" + ")}` : null}
      </p>

      <ul className="person-kpis">
        <li className="person-kpi wonk fill-lime">
          <span className="kpi-label">{isSub ? "Real spend" : "API list value"}</span>
          <p className="kpi-num">
            {summary.costUsd !== null ? (
              <Num value={summary.costUsd} format={usd} />
            ) : (
              <span className="unpriced">unpriced</span>
            )}
          </p>
          <p className="kpi-sub">
            {isSub && summary.listCostUsd !== null && summary.listCostUsd > 0 ? (
              <>
                {usd(summary.listCostUsd)} API list
                {summary.subsidyMultiplier !== null && summary.subsidyMultiplier >= 1.5
                  ? ` · ${fmtMult(summary.subsidyMultiplier)} subsidy`
                  : null}
              </>
            ) : summary.quotaWeeks > 0 ? (
              `${(summary.quotaWeeks * 100).toFixed(0)}% weekly quota burned`
            ) : (
              "No metered spend in this period"
            )}
          </p>
          {teamSpendShare !== null ? (
            <span className="kpi-chip">{pct(teamSpendShare)} of team spend</span>
          ) : null}
        </li>

        <li className="person-kpi wonk fill-white">
          <span className="kpi-label">Tokens burned</span>
          <p className="kpi-num">
            <Num value={summary.tokens.total} />
            <span className="kpi-unit">tokens</span>
          </p>
          <SplitBar tokens={summary.tokens} />
          <p className="kpi-sub">
            {teamTokenShare !== null ? `${pct(teamTokenShare)} of team tokens` : "0 tokens in this period"}
            {summary.tokens.reasoning > 0 ? ` · ${compact(summary.tokens.reasoning)} reasoning` : null}
          </p>
        </li>

        <li className="person-kpi wonk fill-purple">
          <span className="kpi-label">Daily pace</span>
          <p className="kpi-num">
            {summary.avgDailyCostUsd !== null ? (
              <>
                <Num value={summary.avgDailyCostUsd} format={usd} />
                <span className="kpi-unit">/ active day</span>
              </>
            ) : (
              <>
                <Num value={summary.avgDailyTokens} />
                <span className="kpi-unit">tok / active day</span>
              </>
            )}
          </p>
          <p className="kpi-sub">
            {summary.activeDays > 0
              ? `${compact(summary.avgDailyTokens)} tok/day · ${summary.activeDays} of ${summary.daysInPeriod} ${summary.daysInPeriod === 1 ? "day" : "days"} active`
              : "Zero active days in this period"}
          </p>
        </li>

        <li className="person-kpi slab person-kpi-slab">
          <span className="kpi-label">Activity & cache</span>
          <p className="kpi-num">
            <Num value={summary.requests} />
            <span className="kpi-unit">{summary.requests === 1 ? "request" : "requests"}</span>
          </p>
          <p className="kpi-sub">
            {pct(summary.cacheHitRate)} cache hit · {full(summary.threads)} {summary.threads === 1 ? "thread" : "threads"} · {full(summary.subagents)} subagents
            {summary.failedRequests > 0 ? <span className="bad"> · {full(summary.failedRequests)} failed</span> : null}
          </p>
        </li>
      </ul>

      {summary.tokens.total > 0 ? (
        <div className="person-split-strip">
          <SplitLegend tokens={summary.tokens} />
        </div>
      ) : null}
    </section>
  );
}

// ------------------------------------------------------------ daily cost & token charts

function DailyBarChart({
  mode,
  days,
  sparse,
  personId,
  costMode,
  avgValue,
  activeIdx,
  showDockedTip,
  onActiveChange,
}: {
  mode: "cost" | "tokens";
  days: readonly PersonDayPoint[];
  sparse: boolean;
  personId: string;
  costMode: CostMode;
  avgValue: number | null;
  activeIdx: number | null;
  showDockedTip: boolean;
  onActiveChange: (idx: number | null) => void;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const { width, rem } = useSize(wrap);
  const isSub = costMode === "subscription";
  const n = days.length;

  const values = days.map((d) => (mode === "cost" ? (d.costUsd ?? 0) : d.tokens.total));
  let maxVal = avgValue ?? 0;
  for (const v of values) if (v > maxVal) maxVal = v;
  const top = niceCeil(maxVal);
  const anything = values.some((v) => v > 0) || (mode === "cost" && days.some((d) => d.requests > 0 && d.costUsd === null));
  const hasRequests = days.some((d) => d.requests > 0);
  const hasUnpricedDays = mode === "cost" && days.some((d) => d.requests > 0 && d.costUsd === null);

  const showMonths = n > 31;
  const height = Math.round(rem * (showMonths ? 19.5 : 18.5));
  const ticks = [0.25, 0.5, 0.75, 1].map((f) => top * f);
  const tickLabels = mode === "cost" ? formatUsdTicks(ticks) : ticks.map((t) => compact(t));
  const maxLabelLen = Math.max(0, ...tickLabels.map((s) => s.length));
  const costPad = Math.max(3.6, maxLabelLen * 0.5 + 0.8);
  const pad = { left: rem * (mode === "cost" ? costPad : 3.3), right: rem * 0.5, top: rem * 1.1, bottom: rem * (showMonths ? 2.8 : 1.9) };
  const innerW = Math.max(10, width - pad.left - pad.right);
  const innerH = height - pad.top - pad.bottom;
  const step = n > 0 ? innerW / n : innerW;
  const barW = Math.max(Math.min(step, 1), Math.min(step * 0.76, rem * 2.4));
  const outlined = barW >= 6;
  const y = (v: number) => pad.top + innerH - (v / top) * innerH;

  const labelWidth = rem * (n <= 10 ? 2.9 : 1.8);
  const every = Math.max(1, Math.ceil(labelWidth / step));

  // Pre-compute month label slots so long histories never collide horizontally.
  const monthMarkers = new Set<number>();
  if (showMonths) {
    let lastX = -Infinity;
    const minMonthGap = rem * 2.7;
    for (let i = 0; i < n; i++) {
      if (i === 0 || days[i]!.day.slice(0, 7) !== days[i - 1]?.day.slice(0, 7)) {
        const x = pad.left + step * i;
        if (x - lastX >= minMonthGap) {
          monthMarkers.add(i);
          lastX = x;
        }
      }
    }
  }

  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (n === 0) return;
    const cur = activeIdx ?? (event.key === "ArrowLeft" ? n : -1);
    let next: number | null = null;
    if (event.key === "ArrowRight") next = Math.min(n - 1, cur + 1);
    else if (event.key === "ArrowLeft") next = Math.max(0, cur - 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = n - 1;
    else if (event.key === "Escape") {
      onActiveChange(null);
      return;
    } else return;
    event.preventDefault();
    onActiveChange(next);
  };

  const activeDay = activeIdx !== null ? days[activeIdx] : undefined;
  const tipX = activeIdx === null ? 0 : pad.left + step * (activeIdx + 0.5);
  const tipDocked = width > 0 && width < rem * 26;
  const tipSide = tipX > width / 2 ? "left" : "right";
  const tipStyle = tipDocked
    ? undefined
    : tipSide === "right"
      ? { left: Math.min(tipX, Math.max(0, width - rem * 13)) }
      : { right: Math.min(width - tipX, Math.max(0, width - rem * 13)) };
  const barColour = colourOf(personId);

  const title = mode === "cost" ? (isSub ? "Cost per" : "List value per") : "Tokens per";
  const mark = "day";
  const dayScope = sparse ? "active day (sparse view)" : "calendar day";
  const note =
    mode === "cost"
      ? `${isSub ? "Real subscription spend" : "Public API list value"} per ${dayScope}.${avgValue !== null && avgValue > 0 ? ` Dashed line marks ${usd(avgValue)} active-day average.` : ""}`
      : `Total tokens per ${dayScope}, stacked by token type.${avgValue !== null && avgValue > 0 ? ` Dashed line marks ${compact(avgValue)} active-day average.` : ""}`;

  const tokenStacks: readonly { key: "cacheRead" | "cacheWrite" | "input" | "output"; cls: string }[] = [
    { key: "cacheRead", cls: "day-seg-cacheRead" },
    { key: "cacheWrite", cls: "day-seg-cacheWrite" },
    { key: "input", cls: "day-seg-input" },
    { key: "output", cls: "day-seg-output" },
  ];

  return (
    <section className="panel daily-chart" aria-labelledby={`daily-${mode}-title`}>
      <SectionHead id={`daily-${mode}-title`} title={title} mark={mark} note={note} />
      {mode === "tokens" ? (
        <p className="daily-legend" aria-hidden="true">
          {TOKEN_KINDS.map((k) => (
            <span key={k.key} className="legend-item">
              <i className={`swatch daily-swatch-${k.key}`} />
              {k.short}
            </span>
          ))}
        </p>
      ) : hasUnpricedDays ? (
        <p className="daily-legend">
          <span className="legend-item">
            <i className="swatch daily-swatch-unpriced" aria-hidden="true" />
            unpriced activity
          </span>
        </p>
      ) : null}

      <div
        ref={wrap}
        className="chart"
        tabIndex={0}
        role="group"
        aria-label={`${mode === "cost" ? "Daily cost" : "Daily tokens"} chart across ${n} days. Use arrow keys to inspect individual days.`}
        onKeyDown={onKey}
        onBlur={() => onActiveChange(null)}
        onPointerLeave={() => onActiveChange(null)}
      >
        {width > 0 ? (
          <svg width={width} height={height} role="presentation">
            {ticks.map((t, idx) => (
              <g key={t}>
                <line className="grid-line" x1={pad.left} x2={width - pad.right} y1={y(t)} y2={y(t)} />
                <text className="axis-text" x={pad.left - rem * 0.45} y={y(t)} textAnchor="end" dominantBaseline="middle">
                  {tickLabels[idx]}
                </text>
              </g>
            ))}

            {days.map((d, i) => {
              const cx = pad.left + step * (i + 0.5);
              const isAct = activeIdx === i;
              const cls = isAct ? "bar is-active" : activeIdx === null ? "bar" : "bar is-dim";
              const dayNum = String(Number(d.day.slice(8, 10)));
              const showLabel = (i % every === 0 && n - 1 - i >= every * 0.6) || i === n - 1;
              const showMonthTick = monthMarkers.has(i);

              return (
                <g key={d.day} className={cls}>
                  {mode === "cost" ? (
                    d.costUsd !== null && d.costUsd > 0 ? (
                      <rect
                        x={cx - barW / 2}
                        y={y(d.costUsd)}
                        width={barW}
                        height={Math.max(1.5, y(0) - y(d.costUsd))}
                        fill={barColour}
                        style={personStyle(personId)}
                        className={outlined ? "bar-seg day-cost-bar" : "bar-seg day-cost-bar is-thin"}
                      />
                    ) : d.requests > 0 && d.costUsd === null ? (
                      <rect
                        x={cx - barW / 2}
                        y={y(0) - 8}
                        width={barW}
                        height={8}
                        className={outlined ? "bar-seg day-bar-unpriced" : "bar-seg day-bar-unpriced is-thin"}
                      />
                    ) : null
                  ) : (() => {
                    let acc = 0;
                    return tokenStacks.map((st) => {
                      const v = d.tokens[st.key];
                      if (v <= 0) return null;
                      const y1 = y(acc + v);
                      const h = y(acc) - y1;
                      acc += v;
                      return (
                        <rect
                          key={st.key}
                          x={cx - barW / 2}
                          y={y1}
                          width={barW}
                          height={Math.max(0.8, h)}
                          className={`${outlined ? "bar-seg" : "bar-seg is-thin"} ${st.cls}`}
                        />
                      );
                    });
                  })()}

                  {showLabel ? (
                    <text
                      className={i === n - 1 ? "axis-text is-now" : "axis-text"}
                      x={cx}
                      y={height - pad.bottom + rem * 1.15}
                      textAnchor="middle"
                    >
                      {n <= 10 ? dayLabel(d.day, false) : dayNum}
                    </text>
                  ) : null}

                  {showMonthTick ? (
                    <g>
                      <line
                        className="month-tick"
                        x1={pad.left + step * i}
                        x2={pad.left + step * i}
                        y1={y(0)}
                        y2={height - rem * 0.3}
                      />
                      <text className="axis-text is-month" x={pad.left + step * i + rem * 0.3} y={height - rem * 0.5}>
                        {monthLabel(d.day.slice(0, 7)).slice(0, 3)}
                      </text>
                    </g>
                  ) : null}

                  <rect
                    className="bar-hit"
                    x={pad.left + step * i}
                    y={pad.top}
                    width={step}
                    height={innerH + pad.bottom}
                    onPointerEnter={() => onActiveChange(i)}
                    onPointerDown={() => onActiveChange(i)}
                  />
                </g>
              );
            })}

            {avgValue !== null && avgValue > 0 && anything ? (
              <g className="avg-ref">
                <line
                  className="avg-line"
                  x1={pad.left}
                  x2={width - pad.right}
                  y1={y(avgValue)}
                  y2={y(avgValue)}
                />
                <text
                  className="avg-label"
                  x={width - pad.right - 2}
                  y={Math.max(pad.top + 8, y(avgValue) - 4)}
                  textAnchor="end"
                >
                  avg {mode === "cost" ? usd(avgValue) : compact(avgValue)}/d
                </text>
              </g>
            ) : null}

            <line className="axis-line" x1={pad.left} x2={width - pad.right} y1={y(0)} y2={y(0)} />
          </svg>
        ) : (
          <div style={{ height }} />
        )}

        {!anything && width > 0 ? (
          <p className="chart-empty">
            {hasRequests
              ? mode === "tokens"
                ? "Zero tokens reported across the requests in this period."
                : "No priced charges recorded in this period."
              : "Flatline. Zero requests recorded in this period."}
          </p>
        ) : null}

        {activeIdx !== null && activeDay && (!tipDocked || showDockedTip) ? (
          <div
            className={tipDocked ? "tip tip-docked" : `tip tip-${tipSide}`}
            style={tipStyle}
            role="status"
          >
            <p className="tip-title">{dayLabel(activeDay.day)}</p>
            {activeDay.requests === 0 && activeDay.tokens.total === 0 && (activeDay.costUsd ?? 0) === 0 ? (
              <p className="tip-none">Quiet day.</p>
            ) : mode === "cost" ? (
              <ul>
                <li>
                  <span>{isSub ? "Real spend" : "API list"}</span>
                  <b>{activeDay.costUsd !== null ? usd(activeDay.costUsd) : "unpriced"}</b>
                </li>
                {isSub && activeDay.listCostUsd !== null && activeDay.listCostUsd > 0 ? (
                  <li>
                    <span>API list</span>
                    <b>{usd(activeDay.listCostUsd)}</b>
                  </li>
                ) : null}
                <li>
                  <span>Tokens</span>
                  <b>{compact(activeDay.tokens.total)}</b>
                </li>
                <li>
                  <span>Requests</span>
                  <b>{full(activeDay.requests)}</b>
                </li>
                {activeDay.threads > 0 ? (
                  <li>
                    <span>Threads</span>
                    <b>{full(activeDay.threads)}</b>
                  </li>
                ) : null}
              </ul>
            ) : (
              <ul>
                <li>
                  <span>Total</span>
                  <b>{compact(activeDay.tokens.total)}</b>
                </li>
                {TOKEN_KINDS.map((k) =>
                  activeDay.tokens[k.key] > 0 ? (
                    <li key={k.key}>
                      <i className={`swatch seg-${k.key}`} aria-hidden="true" />
                      <span>{k.short}</span>
                      <b>{compact(activeDay.tokens[k.key])}</b>
                    </li>
                  ) : null,
                )}
                <li>
                  <span>{isSub ? "Spend" : "List"}</span>
                  <b>{activeDay.costUsd !== null ? usd(activeDay.costUsd) : "unpriced"}</b>
                </li>
              </ul>
            )}
          </div>
        ) : null}
      </div>
    </section>
  );
}

function DailySection({ detail }: { detail: PersonDetail }) {
  const [active, setActive] = useState<{ idx: number; source: "cost" | "tokens" } | null>(null);
  const [tableOpen, setTableOpen] = useState(false);
  const isSub = detail.costMode === "subscription";

  // Show newest first in the expandable daily table.
  const tableDays = [...detail.daily].reverse();
  const activeCount = detail.daily.filter((d) => d.requests > 0 || d.tokens.total > 0).length;
  const sparse = detail.daily.length > 0 && detail.daily.length < detail.summary.daysInPeriod;

  return (
    <div className="daily-section">
      <div className="duo">
        <DailyBarChart
          mode="cost"
          days={detail.daily}
          sparse={sparse}
          personId={detail.person.id}
          costMode={detail.costMode}
          avgValue={detail.summary.avgDailyCostUsd}
          activeIdx={active?.idx ?? null}
          showDockedTip={active?.source === "cost"}
          onActiveChange={(idx) => setActive(idx === null ? null : { idx, source: "cost" })}
        />
        <DailyBarChart
          mode="tokens"
          days={detail.daily}
          sparse={sparse}
          personId={detail.person.id}
          costMode={detail.costMode}
          avgValue={detail.summary.avgDailyTokens > 0 ? detail.summary.avgDailyTokens : null}
          activeIdx={active?.idx ?? null}
          showDockedTip={active?.source === "tokens"}
          onActiveChange={(idx) => setActive(idx === null ? null : { idx, source: "tokens" })}
        />
      </div>

      {detail.daily.length > 0 ? (
        <div className="daily-ledger">
          <button
            type="button"
            className="daily-ledger-toggle"
            onClick={() => setTableOpen((v) => !v)}
            aria-expanded={tableOpen}
          >
            <span>
              {tableOpen
                ? "Hide daily breakdown table"
                : sparse
                  ? `Show active-day breakdown table (${activeCount} active days of ${detail.summary.daysInPeriod}-day span)`
                  : `Show daily breakdown table (${activeCount} active of ${detail.daily.length} days)`}
            </span>
            <Icon name="chevron" className={tableOpen ? "is-open" : ""} />
          </button>

          {tableOpen ? (
            <div className="daily-ledger-wrap">
              <table className="person-table" aria-label="Daily cost and token ledger">
                <thead>
                  <tr>
                    <th scope="col">Date</th>
                    <th scope="col" className="num">
                      {isSub ? "Real spend" : "API list"}
                    </th>
                    {isSub ? (
                      <th scope="col" className="num">
                        API list
                      </th>
                    ) : null}
                    <th scope="col" className="num">
                      Tokens
                    </th>
                    <th scope="col" className="num">
                      Cache hit
                    </th>
                    <th scope="col" className="num">
                      Requests
                    </th>
                    <th scope="col" className="num">
                      Threads
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {tableDays.map((d) => {
                    const quiet = d.requests === 0 && d.tokens.total === 0 && (d.costUsd ?? 0) === 0;
                    const inputSide = d.tokens.input + d.tokens.cacheRead + d.tokens.cacheWrite;
                    const cacheRate = inputSide > 0 ? d.tokens.cacheRead / inputSide : 0;
                    return (
                      <tr key={d.day} className={quiet ? "is-quiet" : undefined}>
                        <th scope="row">{dayLabel(d.day)}</th>
                        <td className="num">
                          {quiet ? (
                            <span className="is-muted">–</span>
                          ) : d.costUsd !== null ? (
                            <b>{usd(d.costUsd)}</b>
                          ) : (
                            <span className="unpriced">unpriced</span>
                          )}
                        </td>
                        {isSub ? (
                          <td className="num">
                            {quiet ? (
                              <span className="is-muted">–</span>
                            ) : d.listCostUsd !== null ? (
                              usd(d.listCostUsd)
                            ) : (
                              <span className="is-muted">–</span>
                            )}
                          </td>
                        ) : null}
                        <td className="num" title={quiet ? undefined : full(d.tokens.total)}>
                          {quiet ? <span className="is-muted">–</span> : compact(d.tokens.total)}
                        </td>
                        <td className="num">{quiet ? <span className="is-muted">–</span> : pct(cacheRate)}</td>
                        <td className="num">
                          {quiet ? (
                            <span className="is-muted">–</span>
                          ) : (
                            <>
                              {full(d.requests)}
                              {d.failedRequests > 0 ? <small className="bad"> ({d.failedRequests} err)</small> : null}
                            </>
                          )}
                        </td>
                        <td className="num">{quiet ? <span className="is-muted">–</span> : full(d.threads)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------ monthly history table

function PersonMonths({ detail }: { detail: PersonDetail }) {
  const { months, person, costMode } = detail;
  if (months.length === 0) return null;
  const isSub = costMode === "subscription";

  const maxCost = Math.max(0, ...months.map((m) => m.costUsd ?? 0));
  const maxTokens = Math.max(1, ...months.map((m) => m.tokens.total));

  const totalTokens = months.reduce((s, m) => s + m.tokens.total, 0);
  const totalActiveDays = months.reduce((s, m) => s + m.activeDays, 0);
  const hasCost = months.some((m) => m.costUsd !== null);
  const totalCost = months.reduce((s, m) => s + (m.costUsd ?? 0), 0);
  const hasList = months.some((m) => m.listCostUsd !== null);
  const totalList = months.reduce((s, m) => s + (m.listCostUsd ?? 0), 0);

  return (
    <section className="person-months panel has-art" aria-labelledby="person-months-title" style={personStyle(person.id)}>
      <Cutout name="coin-stack" className="panel-art" />
      <SectionHead
        id="person-months-title"
        title="Spend by"
        mark="month"
        note={`Every calendar month ${person.name} has been active. Click any month to inspect its daily and model breakdown.`}
      />

      <div className="person-table-wrap">
        <table className="person-table person-months-table" aria-label={`${person.name} monthly spend history`}>
          <thead>
            <tr>
              <th scope="col">Month</th>
              <th scope="col" className="num">
                {isSub ? "Real spend" : "API list"}
              </th>
              <th scope="col">Tokens</th>
              <th scope="col" className="num">
                Avg / active day
              </th>
              <th scope="col" className="num">
                Active days
              </th>
              <th scope="col" className="num">
                Requests
              </th>
            </tr>
          </thead>
          <tbody>
            {months.map((m: PersonMonthSummary) => {
              const selected = detail.month === m.month;
              const barPct =
                m.costUsd !== null && maxCost > 0
                  ? (m.costUsd / maxCost) * 100
                  : (m.tokens.total / maxTokens) * 100;
              return (
                <tr key={m.month} className={selected ? "is-selected" : undefined}>
                  <th scope="row">
                    <a
                      href={personHref(person.id, m.month)}
                      onClick={go}
                      className="month-row-link"
                      aria-current={selected ? "page" : undefined}
                    >
                      <b>{monthLabel(m.month)}</b>
                      {selected ? <span className="tag tag-subsidy">viewing</span> : null}
                    </a>
                  </th>
                  <td className="num">
                    <div className="pm-cost">
                      <b>
                        {m.costUsd !== null ? usd(m.costUsd) : <span className="unpriced">unpriced</span>}
                      </b>
                      {isSub && m.listCostUsd !== null && m.listCostUsd > 0 ? (
                        <small>{usd(m.listCostUsd)} list</small>
                      ) : null}
                      <span className="pm-bar" aria-hidden="true">
                        <i style={{ width: `${Math.max(4, Math.min(100, barPct))}%` }} />
                      </span>
                    </div>
                  </td>
                  <td className="pm-tokens">
                    <div className="pm-tok-wrap">
                      <b title={full(m.tokens.total)}>{compact(m.tokens.total)}</b>
                      <SplitBar tokens={m.tokens} />
                    </div>
                  </td>
                  <td className="num">
                    <div className="pm-pace">
                      <b>{m.avgDailyCostUsd !== null ? `${usd(m.avgDailyCostUsd)}/d` : "–"}</b>
                      <small>{compact(m.avgDailyTokens)} tok/d</small>
                    </div>
                  </td>
                  <td className="num">
                    <b>{m.activeDays}</b>
                    <small> / {m.daysInPeriod}d</small>
                  </td>
                  <td className="num">
                    <b>{compact(m.requests)}</b>
                    <small> · {full(m.threads)} th</small>
                  </td>
                </tr>
              );
            })}
          </tbody>
          {months.length >= 2 ? (
            <tfoot>
              <tr className={detail.month === "all" ? "is-selected" : undefined}>
                <th scope="row">
                  <a
                    href={personHref(person.id, "all")}
                    onClick={go}
                    className="month-row-link"
                    aria-current={detail.month === "all" ? "page" : undefined}
                  >
                    <b>All months</b>
                    {detail.month === "all" ? <span className="tag tag-subsidy">viewing</span> : null}
                  </a>
                </th>
                <td className="num">
                  <b>{hasCost ? usd(totalCost) : <span className="unpriced">unpriced</span>}</b>
                  {isSub && hasList ? <small> {usd(totalList)} list</small> : null}
                </td>
                <td className="pm-tokens">
                  <b title={full(totalTokens)}>{compact(totalTokens)}</b>
                </td>
                <td className="num">
                  <b>{hasCost && totalActiveDays > 0 ? `${usd(totalCost / totalActiveDays)}/d` : "–"}</b>
                </td>
                <td className="num">
                  <b>{totalActiveDays}d</b>
                </td>
                <td className="num">
                  <span className="is-muted">–</span>
                </td>
              </tr>
            </tfoot>
          ) : null}
        </table>
      </div>
    </section>
  );
}

// ------------------------------------------------------------ per-model & per-provider breakdown

type ModelSort = "cost" | "tokens" | "requests";

function ProviderStrip({ rows, costMode }: { rows: readonly PersonProviderRow[]; costMode: CostMode }) {
  if (rows.length === 0) return null;
  const isSub = costMode === "subscription";
  return (
    <div className="person-providers" aria-label="Spend by provider">
      {rows.map((p) => (
        <div key={p.provider} className="person-prov-card" data-provider={p.provider}>
          <div className="person-prov-head">
            <span className="provider-dot" aria-hidden="true" />
            <strong>{providerLabel(p.provider)}</strong>
            {isSub && p.subsidyMultiplier !== null && p.subsidyMultiplier >= 1.5 ? (
              <span className="tag tag-subsidy">{fmtMult(p.subsidyMultiplier)}</span>
            ) : null}
          </div>
          <div className="person-prov-nums">
            <b>{p.costUsd !== null ? usd(p.costUsd) : <span className="unpriced">unpriced</span>}</b>
            <span>{compact(p.tokens.total)} tok</span>
            <span>{compact(p.requests)} reqs</span>
          </div>
          {isSub && p.listCostUsd !== null && p.listCostUsd > 0 ? (
            <small className="person-prov-list">
              {usd(p.listCostUsd)} API list{p.quotaWeeks > 0 ? ` · ${(p.quotaWeeks * 100).toFixed(0)}% wk quota` : ""}
            </small>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function PersonModels({ detail }: { detail: PersonDetail }) {
  const [sortBy, setSortBy] = useState<ModelSort>("cost");
  const isSub = detail.costMode === "subscription";

  const sorted = [...detail.models].sort((a, b) => {
    if (sortBy === "tokens") return b.tokens.total - a.tokens.total || (b.costUsd ?? -1) - (a.costUsd ?? -1);
    if (sortBy === "requests") return b.requests - a.requests || b.tokens.total - a.tokens.total;
    return (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.tokens.total - a.tokens.total;
  });

  const maxCost = Math.max(0, ...sorted.map((m) => m.costUsd ?? 0));
  const maxTokens = Math.max(1, ...sorted.map((m) => m.tokens.total));
  const maxReqs = Math.max(1, ...sorted.map((m) => m.requests));

  return (
    <section className="person-models panel has-art" aria-labelledby="person-models-title" style={personStyle(detail.person.id)}>
      <Cutout name="cloche" className="panel-art" />
      <SectionHead
        id="person-models-title"
        title="Models &"
        mark="cost"
        note={
          isSub
            ? "Cost and tokens per model in this period. Prices show real subscription spend alongside public API list value."
            : "Public API list value and tokens per model in this period."
        }
      >
        {detail.models.length >= 2 ? (
          <div className="sort-pills" role="group" aria-label="Sort models by">
            {(
              [
                ["cost", isSub ? "Real spend" : "List cost"],
                ["tokens", "Tokens"],
                ["requests", "Requests"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={sortBy === key ? "is-active" : undefined}
                aria-pressed={sortBy === key}
                onClick={() => setSortBy(key)}
              >
                {label}
              </button>
            ))}
          </div>
        ) : null}
      </SectionHead>

      <ProviderStrip rows={detail.byProvider} costMode={detail.costMode} />

      {sorted.length === 0 ? (
        <p className="panel-empty">No models called in this period.</p>
      ) : (
        <ol className="menu person-model-list">
          {sorted.map((m: PersonModelRow) => {
            const barWidth =
              sortBy === "cost"
                ? m.costUsd !== null && maxCost > 0
                  ? (m.costUsd / maxCost) * 100
                  : 0
                : sortBy === "requests"
                  ? (m.requests / maxReqs) * 100
                  : (m.tokens.total / maxTokens) * 100;

            return (
              <li key={m.model} className="dish person-dish" data-provider={m.provider.toLowerCase()}>
                <div className="dish-head">
                  <span className="person-dish-title">
                    <span className="provider-dot" aria-hidden="true" />
                    <h3>{m.displayName}</h3>
                  </span>
                  <span className="dish-dots" aria-hidden="true" />
                  <span className="person-dish-cost">
                    {m.priced && m.costUsd !== null ? (
                      <b
                        className="dish-price"
                        title={
                          isSub && m.listCostUsd !== null
                            ? `Real subscription spend (${usd(m.listCostUsd)} at public API list rates)`
                            : undefined
                        }
                      >
                        {usd(m.costUsd)}
                      </b>
                    ) : (
                      <b className="dish-price unpriced">unpriced</b>
                    )}
                    {m.costShare !== null ? <small className="person-dish-share">{pct(m.costShare)} of spend</small> : null}
                    {isSub && m.listCostUsd !== null && m.listCostUsd > 0 ? (
                      <small className="person-dish-list">{usd(m.listCostUsd)} list</small>
                    ) : null}
                  </span>
                </div>

                <div className="dish-bar">
                  <span style={{ width: `${Math.max(1.5, Math.min(100, barWidth))}%` }}>
                    <SplitBar tokens={m.tokens} />
                  </span>
                  <b title={`${full(m.tokens.total)} tokens`}>{compact(m.tokens.total)}</b>
                </div>

                <p className="dish-meta">
                  <span className="tag">{providerLabel(m.provider)}</span>
                  <code>{m.model}</code>
                  {isSub && m.subsidyMultiplier !== null && m.subsidyMultiplier >= 1.5 ? (
                    <span className="tag tag-subsidy">{fmtMult(m.subsidyMultiplier)} subsidy</span>
                  ) : null}
                  <span>{pct(m.tokenShare)} tokens</span>
                  <span>
                    {compact(m.requests)} {m.requests === 1 ? "request" : "requests"}
                    {m.failedRequests > 0 ? <em className="bad"> ({full(m.failedRequests)} failed)</em> : null}
                  </span>
                  <span className="person-dish-split">
                    in {compact(m.tokens.input)} · rd {compact(m.tokens.cacheRead)} · wr {compact(m.tokens.cacheWrite)} · out {compact(m.tokens.output)}
                  </span>
                </p>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

// ------------------------------------------------------------ personal heatmap & recent wiretap

const HEAT_STOPS = 5;

function heatColour(level: number): string {
  const clamped = Math.max(0, Math.min(1, level));
  const pos = clamped * (HEAT_STOPS - 1);
  const i = Math.min(HEAT_STOPS - 2, Math.floor(pos));
  const k = Math.round((pos - i) * 100);
  return `color-mix(in oklab, var(--heat-${i + 1}) ${k}%, var(--heat-${i}))`;
}

function PersonHeatmap({ detail }: { detail: PersonDetail }) {
  const [picked, setPicked] = useState<number | null>(null);
  const cells = new Map<number, HeatCell>();
  let maxTokens = 0;
  let maxReqs = 0;
  let peakKey: number | null = null;
  let peakByReqs: number | null = null;
  for (const cell of detail.heatmap) {
    if (cell.weekday < 0 || cell.weekday > 6 || cell.hour < 0 || cell.hour > 23) continue;
    const key = cell.weekday * 24 + cell.hour;
    cells.set(key, cell);
    if (cell.tokens > maxTokens) {
      maxTokens = cell.tokens;
      peakKey = key;
    }
    if (cell.requests > maxReqs) {
      maxReqs = cell.requests;
      peakByReqs = key;
    }
  }
  const effectivePeak = peakKey ?? peakByReqs;
  const describe = (key: number) => {
    const weekday = Math.floor(key / 24);
    const hour = key % 24;
    const cell = cells.get(key);
    const slot = `${WEEKDAYS[weekday] ?? "?"} ${hourLabel(hour)}–${hourLabel((hour + 1) % 24)}`;
    return cell
      ? `${slot}: ${compact(cell.tokens)} tokens across ${full(cell.requests)} ${cell.requests === 1 ? "request" : "requests"}`
      : `${slot}: quiet.`;
  };
  const shown = picked ?? effectivePeak;
  const hoursRow = Array.from({ length: 24 }, (_, h) => h);

  const onHeatKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const cur = picked ?? effectivePeak ?? 0;
    const wd = Math.floor(cur / 24);
    const hr = cur % 24;
    let next: number | null = null;
    if (event.key === "ArrowRight") next = wd * 24 + ((hr + 1) % 24);
    else if (event.key === "ArrowLeft") next = wd * 24 + ((hr + 23) % 24);
    else if (event.key === "ArrowDown") next = ((wd + 1) % 7) * 24 + hr;
    else if (event.key === "ArrowUp") next = ((wd + 6) % 7) * 24 + hr;
    else if (event.key === "Home") next = wd * 24;
    else if (event.key === "End") next = wd * 24 + 23;
    else if (event.key === "Escape") {
      setPicked(null);
      return;
    } else return;
    event.preventDefault();
    setPicked(next);
  };

  return (
    <section className="heat panel has-art" aria-labelledby="person-heat-title">
      <Cutout name="alarm-clock" className="panel-art" />
      <SectionHead
        id="person-heat-title"
        title="Hours of"
        mark="weakness"
        note={`${detail.person.name}'s tokens by weekday and hour in ${monthLabel(detail.month)}. ${detail.timezone} time.`}
      />
      <div
        className="heat-grid"
        tabIndex={0}
        role="group"
        aria-label={
          effectivePeak !== null
            ? `Activity heatmap. Busiest slot, ${describe(effectivePeak)}. Use arrow keys to inspect other slots.`
            : "Activity heatmap. No requests in this period. Use arrow keys to inspect slots."
        }
        onKeyDown={onHeatKey}
        onBlur={() => setPicked(null)}
        onPointerLeave={() => setPicked(null)}
      >
        <span className="heat-band band-night" aria-hidden="true">
          bad decisions
        </span>
        <span className="heat-band band-office" aria-hidden="true">
          "working hours"
        </span>
        {hoursRow.map((h) =>
          h % 3 === 0 ? (
            <span key={h} className="heat-hour" style={{ gridColumn: h + 2 }} aria-hidden="true">
              {String(h).padStart(2, "0")}
            </span>
          ) : null,
        )}
        {WEEKDAYS.map((name, weekday) => [
          <span key={name} className={`heat-day ${weekday >= 5 ? "is-weekend" : ""}`} style={{ gridRow: weekday + 3 }} aria-hidden="true">
            {name}
          </span>,
          ...hoursRow.map((hour) => {
            const key = weekday * 24 + hour;
            const cell = cells.get(key);
            const level =
              cell && maxTokens > 0
                ? Math.pow(cell.tokens / maxTokens, 0.7)
                : cell && maxReqs > 0
                  ? Math.pow(cell.requests / maxReqs, 0.7)
                  : 0;
            return (
              <i
                key={key}
                className={`heat-cell ${cell ? "" : "is-empty"} ${key === shown ? "is-picked" : ""}`}
                style={{ gridRow: weekday + 3, gridColumn: hour + 2, background: cell ? heatColour(0.06 + level * 0.94) : undefined }}
                title={describe(key)}
                onPointerEnter={() => setPicked(key)}
                onPointerDown={() => setPicked(key)}
              />
            );
          }),
        ])}
      </div>
      <div className="heat-foot">
        <p className="heat-readout" aria-live="polite">
          <b>{picked !== null ? "Slot" : "Peak"}</b> {shown !== null ? describe(shown) : "Zero requests in this period."}
        </p>
        <p className="heat-scale" aria-hidden="true">
          calm
          {[0.06, 0.3, 0.55, 0.8, 1].map((l) => (
            <i key={l} style={{ background: heatColour(l) }} />
          ))}
          feral
        </p>
      </div>
    </section>
  );
}

const RECENT_COLLAPSED = 11;

function PersonFeed({ detail }: { detail: PersonDetail }) {
  const [open, setOpen] = useState(false);
  const clock = clockFor(detail.timezone);
  const generated = new Date(detail.generatedAt).getTime();

  const counts = new Map<string, number>();
  const events = detail.recent.map((e: LiveEvent) => {
    const base = `${e.at}|${e.model}|${e.totalTokens}`;
    const nth = counts.get(base) ?? 0;
    counts.set(base, nth + 1);
    return { e, key: `${base}|${nth}` };
  });
  const shown = open ? events : events.slice(0, RECENT_COLLAPSED);

  return (
    <section className="feed slab has-art person-feed" aria-labelledby="person-feed-title">
      <Cutout name="telephone" className="panel-art" />
      <SectionHead
        id="person-feed-title"
        title="Recent"
        mark="wiretap"
        note={`Latest requests from ${detail.person.name} in ${monthLabel(detail.month)}, newest first.`}
      />
      {events.length === 0 ? (
        <p className="panel-empty">Nothing on the wire in this period.</p>
      ) : (
        <ol className="feed-list">
          {shown.map(({ e, key }) => {
            const old = generated - new Date(e.at).getTime() > 20 * 3_600_000;
            return (
              <li key={key} className={`feed-item person-feed-item ${e.failed ? "is-failed" : ""}`}>
                <time dateTime={e.at} title={clock.stamp(e.at)}>
                  {old ? clock.dayTime(e.at) : clock.timeSec(e.at)}
                </time>
                <span className="feed-model" title={e.model}>
                  {e.modelName || e.model}
                  {e.subagent ? <span className="tag tag-sub">subagent</span> : null}
                  {e.failed ? <span className="tag tag-bad">failed</span> : null}
                </span>
                <b className="feed-tokens" title={`${full(e.totalTokens)} tokens`}>
                  {e.failed && e.totalTokens === 0 ? "–" : compact(e.totalTokens)}
                </b>
                <span className={`feed-cost ${e.costUsd === null ? "unpriced" : ""}`}>
                  {e.costUsd === null ? "unpriced" : usd(e.costUsd)}
                </span>
              </li>
            );
          })}
        </ol>
      )}
      {events.length > RECENT_COLLAPSED ? (
        <button type="button" className="more" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {open ? "Show fewer" : `Show all ${events.length} requests`}
        </button>
      ) : null}
    </section>
  );
}

// ------------------------------------------------------------ missing person state

export function PersonNotFound({ personId, error }: { personId: string; error: string }) {
  return (
    <main className="state state-down">
      <div className="state-art-wrap" aria-hidden="true">
        <Cutout name="handcuffs" className="state-art" />
      </div>
      <h2>
        Suspect <em className="scrawl">at large</em>
      </h2>
      <p>
        We don't have a file on <code>{personId}</code>.
      </p>
      <pre className="state-error" role="alert">
        {error}
      </pre>
      <a className="btn" href={boardHref()} onClick={go}>
        Back to the board
      </a>
    </main>
  );
}

// ------------------------------------------------------------ page composition

export function PersonPage({
  detail,
  requestedMonth,
  switching,
}: {
  detail: PersonDetail;
  requestedMonth: string | null;
  switching: boolean;
}) {
  return (
    <main className={switching ? "board person-page is-switching" : "board person-page"} aria-busy={switching}>
      <PersonSwitcher detail={detail} requestedMonth={requestedMonth} />
      <PersonHero detail={detail} />
      <DailySection detail={detail} />
      <PersonMonths detail={detail} />
      <PersonModels detail={detail} />
      <div className="duo">
        <PersonHeatmap detail={detail} />
        <PersonFeed detail={detail} />
      </div>
    </main>
  );
}
