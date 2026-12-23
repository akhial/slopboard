import { useId, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import type { Board, HeatCell } from "../shared/api.ts";
import { Icon } from "./art.tsx";
import { colourOf } from "./colors.ts";
import { go, personHref, rangeInfo } from "./data.ts";
import { clockFor, compact, full, hourLabel, pct, WEEKDAYS } from "./format.ts";
import { atHourlyPace, hourInProgress } from "./pace.ts";
import { personStyle, useSize } from "./ui.tsx";

/** A single keyboard stop for a whole series or grid. Touch keeps the readout after lifting a finger. */
export function useChartCursor(length: number, columns = 0) {
  const [picked, pick] = useState<number | null>(null);
  const active = picked !== null && picked < length ? picked : null;
  const reset = () => pick(null);
  const onKeyDown = (event: KeyboardEvent) => {
    if (!length) return;
    const clamp = (n: number) => Math.max(0, Math.min(length - 1, n));
    switch (event.key) {
      case "Home":
        pick(0);
        break;
      case "End":
        pick(length - 1);
        break;
      case "ArrowRight":
        pick(clamp((active ?? -1) + 1));
        break;
      case "ArrowLeft":
        pick(clamp((active ?? length) - 1));
        break;
      case "ArrowDown":
        if (!columns) return;
        pick(clamp((active ?? -columns) + columns));
        break;
      case "ArrowUp":
        if (!columns) return;
        pick(clamp((active ?? length) - columns));
        break;
      case "Escape":
        reset();
        break;
      default:
        return;
    }
    event.preventDefault();
  };
  const onPointerLeave = (event: PointerEvent) => {
    if (event.pointerType !== "touch") reset();
  };
  return { active, pick, handlers: { tabIndex: 0, onKeyDown, onBlur: reset, onPointerLeave } };
}

function niceCeil(value: number): number {
  if (value < 4) return 4;
  const power = 10 ** Math.floor(Math.log10(value));
  return ([1, 1.5, 2, 3, 4, 5, 6, 8].find((m) => m * power >= value) ?? 10) * power;
}

export function Timeline({ board, children }: { board: Board; children: ReactNode }) {
  const wrap = useRef<HTMLDivElement>(null);
  const gradient = useId();
  const { width, rem } = useSize(wrap);
  const { buckets, series, unit } = board.timeline;
  const n = buckets.length;
  const { active, pick, handlers } = useChartCursor(n);
  const [stacked, setStacked] = useState(false);
  const [hidden, setHidden] = useState<string[]>([]);
  const clock = clockFor(board.timezone);
  const people = board.people.filter((p) => p.tokens.total > 0);
  const selected = people.filter((p) => !hidden.includes(p.id));
  const filtered = selected.length !== people.length;
  const value = (id: string, i: number) => series[id]?.[i] ?? 0;
  const totals = buckets.map((_, i) => selected.reduce((sum, p) => sum + value(p.id, i), 0));
  // Readouts keep the real counts. Only the drawn heights project the hour in progress.
  const projecting = hourInProgress(board) !== null;
  const drawn = atHourlyPace(totals, board);
  const drawnSeries = new Map(selected.map(({ id }) => [id, atHourlyPace(series[id] ?? [], board)]));
  const teamTotal =
    active === null ? board.totals.tokens.total : people.reduce((sum, p) => sum + value(p.id, active), 0);
  const visible = active === null ? selected.reduce((sum, p) => sum + p.tokens.total, 0) : (totals[active] ?? 0);
  const date = (iso: string) => (unit === "hour" ? clock.time(iso) : clock.date(iso));
  const focus = active !== null && buckets[active] ? date(buckets[active]) : null;
  const peak = Math.max(...totals, 0);
  const peakAt = buckets[totals.indexOf(peak)];
  const max = niceCeil(Math.max(...drawn, 0));
  const height = Math.min(14 * rem, Math.max(10 * rem, width * 0.36));
  const left = 3 * rem,
    right = width - 0.5 * rem,
    top = 0.7 * rem,
    bottom = height - 1.65 * rem;
  const step = Math.max(1, right - left) / Math.max(1, n);
  const x = (i: number) => left + (i + 0.5) * step;
  const y = (amount: number) => bottom - (amount / max) * (bottom - top);
  const labelEvery = Math.max(1, Math.ceil(((n <= 7 && unit === "day" ? 2.15 : 3.85) * rem) / step));
  const label = (iso: string) =>
    unit === "hour" ? clock.time(iso) : n <= 7 ? clock.weekday(iso) : clock.date(iso).slice(4);
  const points = drawn.map((amount, i) => `${x(i)} ${y(amount)}`);
  const path = `M${points.join(" L")}`;
  const solid = projecting ? points.slice(0, -1) : points;
  const placeholder = !people.length
    ? "No tokens in this range."
    : !selected.length
      ? "Select a developer to show their traffic."
      : null;
  const pickAt = (event: PointerEvent<HTMLDivElement>) => {
    const dx = event.clientX - event.currentTarget.getBoundingClientRect().left;
    pick(Math.min(n - 1, Math.max(0, Math.floor((dx - left) / step))));
  };
  const toggle = (id: string) =>
    setHidden((ids) => (ids.includes(id) ? ids.filter((key) => key !== id) : [...ids, id]));

  return (
    <section className="panel u-traffic">
      <div className="u-plot">
        <div className="u-heading">
          <div>
            <h2>Token traffic</h2>
            <p className="u-total" role="status">
              <b title={full(visible)}>{compact(visible)}</b>
              <span>
                {focus ?? (filtered ? "Selected" : rangeInfo(board.range).label)}
                {projecting && active === n - 1 && ` so far · on pace for ${compact(drawn[active] ?? 0)}`}
              </span>
            </p>
          </div>
          <div className="u-mode" role="group" aria-label="Chart type">
            <button type="button" aria-pressed={!stacked} onClick={() => setStacked(false)}>
              Total
            </button>
            <button type="button" aria-pressed={stacked} onClick={() => setStacked(true)}>
              By person
            </button>
          </div>
        </div>
        <div ref={wrap}>
          {placeholder ? (
            <p className="u-empty" style={{ height }}>
              {placeholder}
            </p>
          ) : (
            <div
              className="u-chart"
              role="group"
              aria-label={`Tokens per ${unit}. Use arrow keys to inspect team shares. Escape returns to totals.`}
              {...handlers}
              onPointerMove={pickAt}
              onPointerDown={pickAt}
            >
              {width > 0 && (
                <svg width={width} height={height} aria-hidden="true">
                  <defs>
                    <linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
                      <stop offset="0" stopColor="var(--gold)" stopOpacity=".4" />
                      <stop offset="1" stopColor="var(--gold)" stopOpacity=".02" />
                    </linearGradient>
                  </defs>
                  {[0, 0.25, 0.5, 0.75, 1].map((proportion) => (
                    <g key={proportion}>
                      <text x={left - 0.55 * rem} y={y(max * proportion)} textAnchor="end" dominantBaseline="middle">
                        {compact(proportion * max)}
                      </text>
                      <line
                        x1={left}
                        x2={right}
                        y1={y(max * proportion)}
                        y2={y(max * proportion)}
                        className="u-gridline"
                      />
                    </g>
                  ))}
                  {!stacked && (
                    <>
                      <path d={`${path} L${x(n - 1)} ${bottom} L${x(0)} ${bottom} Z`} fill={`url(#${gradient})`} />
                      {solid.length > 0 && (
                        <path
                          d={`M${solid.join(" L")}`}
                          fill="none"
                          stroke="var(--u-trace)"
                          strokeWidth={2.75}
                          strokeLinejoin="round"
                        />
                      )}
                      {projecting && n > 1 && (
                        <path
                          d={`M${points.slice(-2).join(" L")}`}
                          fill="none"
                          stroke="var(--u-trace)"
                          strokeWidth={2.75}
                          strokeDasharray="5 4"
                        />
                      )}
                    </>
                  )}
                  {buckets.map((iso, i) => {
                    let sum = 0;
                    const barWidth = Math.min(step * 0.7, 3.5 * rem);
                    const isActive = active === i;
                    const last = n - 1;
                    return (
                      <g key={iso}>
                        {stacked ? (
                          <g opacity={active === null || isActive ? 1 : 0.5}>
                            {selected.map(({ id }) => {
                              const v = drawnSeries.get(id)?.[i] ?? 0;
                              if (!v) return null;
                              sum += v;
                              return (
                                <rect
                                  key={id}
                                  x={x(i) - barWidth / 2}
                                  width={barWidth}
                                  y={y(sum)}
                                  height={Math.max(0.5, y(sum - v) - y(sum))}
                                  fill={colourOf(id)}
                                  fillOpacity={projecting && i === last ? 0.55 : 1}
                                  stroke="var(--card)"
                                  strokeWidth={barWidth > 4 ? 1 : 0}
                                />
                              );
                            })}
                          </g>
                        ) : (
                          <>
                            {isActive && <line x1={x(i)} x2={x(i)} y1={top} y2={bottom} className="u-crosshair" />}
                            {(isActive || n <= 12 || i === last) && (
                              <circle
                                cx={x(i)}
                                cy={y(drawn[i] ?? 0)}
                                r={isActive ? 5 : 3.5}
                                stroke="var(--card)"
                                strokeWidth={1.75}
                                fill="var(--u-trace)"
                              />
                            )}
                          </>
                        )}
                        {(last - i) % labelEvery === 0 && (
                          <text x={Math.min(right - 1.22 * rem, x(i))} y={height - 4} textAnchor="middle">
                            {label(iso)}
                          </text>
                        )}
                      </g>
                    );
                  })}
                </svg>
              )}
            </div>
          )}
        </div>
        {children}
      </div>
      <div className="u-share">
        <div className="u-heading">
          <h2>Team share</h2>
          {filtered ? (
            <button type="button" onClick={() => setHidden([])}>
              Show all
            </button>
          ) : (
            <span className="u-caption">{focus ?? rangeInfo(board.range).label}</span>
          )}
        </div>
        {!people.length && <p className="u-empty">No active developers.</p>}
        <ul>
          {people.map((p) => {
            const amount = active === null ? p.tokens.total : value(p.id, active);
            const share = teamTotal ? amount / teamTotal : 0;
            const enabled = !hidden.includes(p.id);
            return (
              <li key={p.id} style={personStyle(p.id)}>
                <button
                  type="button"
                  className="u-series"
                  aria-pressed={enabled}
                  onClick={() => toggle(p.id)}
                  aria-label={`${p.name}, ${full(amount)} tokens, ${pct(share)} of team`}
                  title={`${enabled ? "Hide" : "Show"} ${p.name} on the chart`}
                >
                  <i>{enabled && <Icon name="check" />}</i>
                  <span className="u-person-name">{p.name}</span>
                  <span className="u-number">{compact(amount)}</span>
                  <span className="u-number">{pct(share)}</span>
                  <span className="u-share-track">
                    <span style={{ width: `${100 * share}%` }} />
                  </span>
                </button>
                <a href={personHref(p.id)} onClick={go} aria-label={`Open ${p.name}’s report`}>
                  <Icon name="open" />
                </a>
              </li>
            );
          })}
        </ul>
        {peak > 0 && peakAt && (
          <div className="u-peak">
            <span>
              Peak {unit} · {date(peakAt)}
            </span>
            <b title={full(peak)}>{compact(peak)} tokens</b>
          </div>
        )}
      </div>
    </section>
  );
}

export function Heatmap({ board }: { board: Board }) {
  const { active, pick, handlers } = useChartCursor(168, 24);
  const cells = new Map(board.heatmap.map((c) => [c.weekday * 24 + c.hour, c]));
  const peak = board.heatmap.reduce<HeatCell | null>((best, c) => (c.tokens > (best?.tokens ?? 0) ? c : best), null);
  const shown = active ?? (peak && peak.weekday * 24 + peak.hour);
  const cell = shown === null ? null : cells.get(shown);
  const hours = Array.from({ length: 24 }, (_, h) => h);
  return (
    <section className="panel u-heat">
      <div className="u-heading">
        <h2>Activity by hour</h2>
        <span className="u-caption">Last 28 days · {board.timezone}</span>
      </div>
      <div
        className="u-heat-grid"
        role="group"
        aria-label="Activity by weekday and hour. Use the arrow keys to inspect."
        {...handlers}
      >
        {hours.map(
          (h) =>
            h % 3 === 0 && (
              <span key={h} style={{ gridRow: 1, gridColumn: `${h + 2} / span 2` }}>
                {String(h).padStart(2, "0")}
              </span>
            ),
        )}
        {WEEKDAYS.map((day, d) => [
          <span key={day} style={{ gridRow: d + 2, gridColumn: 1 }}>
            {day}
          </span>,
          ...hours.map((hour) => {
            const index = d * 24 + hour;
            const tokens = cells.get(index)?.tokens ?? 0;
            const intensity = peak ? Math.pow(tokens / peak.tokens, 0.7) : 0;
            return (
              <i
                key={index}
                aria-hidden="true"
                className={shown === index ? "is-picked" : undefined}
                style={{
                  gridRow: d + 2,
                  gridColumn: hour + 2,
                  background: tokens
                    ? `color-mix(in oklab,var(--u-heat) ${12 + 88 * intensity}%,var(--card-2))`
                    : undefined,
                }}
                onPointerMove={() => pick(index)}
                onPointerDown={() => pick(index)}
              />
            );
          }),
        ])}
      </div>
      <p className="u-caption" role="status">
        {shown === null ? (
          "No activity in the last 28 days."
        ) : (
          <>
            <strong>
              {active === null && "Peak · "}
              {WEEKDAYS[Math.floor(shown / 24)]} {hourLabel(shown % 24)}
            </strong>{" "}
            · {compact(cell?.tokens ?? 0)} tokens · {full(cell?.requests ?? 0)} requests
          </>
        )}
      </p>
    </section>
  );
}
