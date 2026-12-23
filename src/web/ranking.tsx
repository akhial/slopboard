import { useEffect, useRef, useState } from "react";
import type { Board, PersonRow } from "../shared/api.ts";
import { Icon } from "./art.tsx";
import { go, personHref, rangeInfo } from "./data.ts";
import { clockFor, compact as short, count, full, hourLabel, pct, usd } from "./format.ts";
import { atHourlyPace } from "./pace.ts";
import {
  Avatar,
  contenders,
  Move,
  movementOf,
  Num,
  personStyle,
  Spark,
  SplitBar,
  SplitLegend,
  useSize,
} from "./ui.tsx";
import "./ranking.css";

const columns = {
  tokens: "Tokens",
  costUsd: "Spend",
  requests: "Requests",
  threads: "Threads",
  subagents: "Subagents",
  cacheHitRate: "Cache hit",
  streakDays: "Streak",
};
type SortKey = keyof typeof columns;
type Sort = { key: SortKey; ascending: boolean };
const keys = Object.keys(columns) as SortKey[];

function label(key: SortKey, board: Board) {
  return key === "costUsd" && board.costMode === "list" ? "API value" : columns[key];
}

export function standingsRows(board: Board, sort: Sort) {
  // A new sort changes only display order. The rank, movement and leader always refer to tokens.
  const ranked = contenders(board).map((person, i) => ({ person, place: i + 1 }));
  const value = (p: PersonRow) => (sort.key === "tokens" ? p.tokens.total : p[sort.key]);
  ranked.sort((a, b) => {
    const x = value(a.person);
    const y = value(b.person);
    if (x === null || y === null) return Number(x === null) - Number(y === null);
    return sort.ascending ? x - y : y - x;
  });
  const unranked = board.people
    .filter((p) => p.requests > 0 && (p.unassigned || !p.tokens.total))
    .sort((a, b) => Number(a.unassigned) - Number(b.unassigned))
    .map((person) => ({ person, place: null }));
  return [...ranked, ...unranked];
}

function Details({ person: p, board }: { person: PersonRow; board: Board }) {
  const clock = clockFor(board.timezone);
  const teamTokens = board.totals.tokens.total;
  return (
    <div className="row-detail">
      <div className="detail-heading">
        <strong>
          {p.name}
          {p.topModel && <small> · {p.topModel}</small>}
        </strong>
        <a href={personHref(p.id)} onClick={go}>
          Full report <Icon name="open" />
        </a>
      </div>
      <div className="detail-tokens">
        <span>
          {full(p.tokens.total)} tokens{teamTokens > 0 && ` · ${pct(p.tokens.total / teamTokens)} of team`}
        </span>
        <Spark values={atHourlyPace(p.costSpark, board)} id={p.id} />
      </div>
      <SplitBar tokens={p.tokens} />
      <SplitLegend tokens={p.tokens} />
      <dl className="detail-stats">
        <div>
          <dt>Requests</dt>
          <dd>{full(p.requests)}</dd>
        </div>
        <div>
          <dt>Failed</dt>
          <dd>{full(p.failedRequests)}</dd>
        </div>
        <div>
          <dt>Threads</dt>
          <dd>{full(p.threads)}</dd>
        </div>
        <div>
          <dt>Subagents</dt>
          <dd>{full(p.subagents)}</dd>
        </div>
        <div>
          <dt>Subagent share</dt>
          <dd>{pct(p.subagentTokenShare)}</dd>
        </div>
        <div>
          <dt>Cache hit</dt>
          <dd>{pct(p.cacheHitRate)}</dd>
        </div>
        <div>
          <dt>Active days</dt>
          <dd>{full(p.activeDays)}</dd>
        </div>
        <div>
          <dt>Streak</dt>
          <dd>{p.streakDays}d</dd>
        </div>
      </dl>
      <div className="detail-footer">
        <span>
          {label("costUsd", board)} {p.costUsd === null ? "unpriced" : usd(p.costUsd)}
        </span>
        {board.costMode === "subscription" && p.listCostUsd !== null && <span>{usd(p.listCostUsd)} at API rates</span>}
        {p.peakHour !== null && <span>Peak {hourLabel(p.peakHour)}</span>}
        {p.lastSeenAt && <span>Last seen {clock.stamp(p.lastSeenAt)}</span>}
      </div>
    </div>
  );
}

function Metric({ person: p, metric, board }: { person: PersonRow; metric: SortKey; board: Board }) {
  switch (metric) {
    case "tokens": {
      const share = board.totals.tokens.total ? pct(p.tokens.total / board.totals.tokens.total) : "0%";
      return (
        <div className="token-value" title={`${full(p.tokens.total)} tokens · ${share} of team`}>
          <Num value={p.tokens.total} />
          <small>{share}</small>
        </div>
      );
    }
    case "costUsd":
      return p.costUsd === null && p.tokens.total ? (
        <span className="unpriced">Unpriced</span>
      ) : (
        <span
          title={
            board.costMode === "subscription" && p.listCostUsd !== null
              ? `${usd(p.listCostUsd)} at API list rates`
              : undefined
          }
        >
          <Num value={p.costUsd ?? 0} format={usd} />
        </span>
      );
    case "streakDays":
      return (
        <span className="streak">
          {p.streakDays > 0 && <Icon name="flame" />}
          {p.streakDays}d
        </span>
      );
    case "cacheHitRate":
      return pct(p.cacheHitRate);
    default:
      return <Num value={p[metric]} format={count} />;
  }
}

function Position({ place }: { place: number | null }) {
  return (
    <span className="place" data-place={place}>
      {place === null ? "–" : String(place).padStart(2, "0")}
    </span>
  );
}

function Row({
  person: p,
  place,
  board,
  metrics,
  trend,
}: {
  person: PersonRow;
  place: number | null;
  board: Board;
  metrics: SortKey[];
  trend: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <tbody style={personStyle(p.id)} className={p.unassigned ? "is-ghost" : undefined}>
      <tr className="driver">
        <td>
          <div className="rank">
            <Position place={place} />
            <Move movement={movementOf(p, board.range)} previous={rangeInfo(board.range).previous} />
          </div>
        </td>
        <th scope="row">
          <a href={personHref(p.id)} onClick={go} className="driver-link" title={`View ${p.name}’s usage report`}>
            <Avatar id={p.id} ghost={p.unassigned} />
            <span>
              <b>{p.name}</b>
              <small>{p.topModel ?? (p.unassigned ? "Unclaimed" : "No tokens")}</small>
            </span>
          </a>
        </th>
        {metrics.map((metric) => (
          <td className={`col-${metric}`} key={metric}>
            <Metric person={p} board={board} metric={metric} />
          </td>
        ))}
        {trend && (
          <td className="col-trend">
            <Spark values={atHourlyPace(p.costSpark, board)} id={p.id} />
          </td>
        )}
        <td className="col-more">
          <button
            type="button"
            aria-expanded={open}
            aria-label={`${open ? "Hide" : "Show"} details for ${p.name}`}
            onClick={() => setOpen(!open)}
          >
            <Icon name="chevron" />
          </button>
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={metrics.length + (trend ? 4 : 3)}>
            <Details person={p} board={board} />
          </td>
        </tr>
      )}
    </tbody>
  );
}

function Bench({ board }: { board: Board }) {
  const idle = board.people.filter((p) => p.requests === 0);
  if (!idle.length) return null;
  const clock = clockFor(board.timezone);
  return (
    <details className="bench" open={board.totals.requests === 0}>
      <summary>
        <Icon name="chevron" />
        {idle.length} inactive
        <small>{idle.map((p) => p.name).join(", ")}</small>
      </summary>
      <ul>
        {idle.map((p) => (
          <li key={p.id}>
            <a href={personHref(p.id)} onClick={go}>
              <Avatar id={p.id} ghost={p.unassigned} />
              <b>{p.name}</b>
              <small>{p.lastSeenAt ? `Last seen ${clock.stamp(p.lastSeenAt)}` : "No activity yet"}</small>
              <Icon name="open" />
            </a>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function replayRows(board: Board, bucket: number) {
  return contenders(board)
    .map((person) => ({
      person,
      total: person.spark.slice(0, bucket + 1).reduce((sum, value) => sum + value, 0),
    }))
    .sort(
      (a, b) =>
        b.total - a.total || a.person.name.localeCompare(b.person.name) || a.person.id.localeCompare(b.person.id),
    );
}

function PlayIcon({ pause = false }: { pause?: boolean }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="currentColor" width="14" height="14">
      <path d={pause ? "M3 2h4v12H3zM9 2h4v12H9z" : "M3 1.5 15 8 3 14.5z"} />
    </svg>
  );
}

function Replay({ board }: { board: Board }) {
  const { unit, buckets } = board.timeline;
  const [bucket, setBucket] = useState(0);
  const [playing, setPlaying] = useState(true);
  const last = buckets.length - 1;
  const index = Math.min(bucket, last);
  const rows = replayRows(board, index);
  const leader = Math.max(1, contenders(board)[0]?.tokens.total ?? 0);
  const clock = clockFor(board.timezone);
  const time = buckets[index]!;
  const end = Math.min(Date.parse(board.generatedAt), Date.parse(time) + 3_600_000);
  const label = unit === "hour" ? `${clock.time(time)}–${clock.time(end)}` : clock.date(time);

  useEffect(() => {
    if (!playing) return;
    if (bucket >= last) {
      setPlaying(false);
      return;
    }
    // A snapshot uses whole buckets. On long histories jump over intermediate frames
    // during playback, but leave every bucket selectable with the slider.
    const step = Math.ceil(last / 48);
    const delay = Math.min(850, (8400 * step) / last);
    const timer = setTimeout(() => setBucket(Math.min(bucket + step, last)), delay);
    return () => clearTimeout(timer);
  }, [bucket, last, playing]);

  return (
    <div className="race-replay">
      <div className="replay-controls">
        <button
          type="button"
          aria-label={playing ? "Pause replay" : "Play replay"}
          onClick={() => {
            if (index === last) setBucket(0);
            setPlaying(!playing);
          }}
        >
          <PlayIcon pause={playing} />
        </button>
        <input
          type="range"
          aria-label={`Replay by ${unit}`}
          aria-valuetext={label}
          min={0}
          max={last}
          value={index}
          onChange={(event) => {
            setPlaying(false);
            setBucket(event.currentTarget.valueAsNumber);
          }}
        />
        <b>{label}</b>
      </div>
      <ol style={{ height: `calc(${rows.length} * var(--row))` }}>
        {rows.map(({ person, total }, i) => (
          <li key={person.id} style={{ ...personStyle(person.id), transform: `translateY(${i * 100}%)` }}>
            <Position place={total ? i + 1 : null} />
            <a href={personHref(person.id)} onClick={go}>
              {person.name}
            </a>
            <span className="race-lane" aria-hidden="true">
              <i style={{ width: `${(100 * total) / leader}%` }}>
                <Avatar id={person.id} />
              </i>
            </span>
            <b title={full(total)}>{short(total)}</b>
          </li>
        ))}
      </ol>
      <p>Cumulative tokens per developer · {board.timezone}</p>
    </div>
  );
}

// Always include the active sort, even on the smallest phones. Rendering exactly
// these columns keeps the expanded row's colSpan consistent with the header.
function visibleMetrics(width: number, sort: SortKey): SortKey[] {
  const secondary = sort === "tokens" ? "costUsd" : sort;
  if (width < 26) return ["tokens", secondary];
  const workload = secondary === "costUsd" ? "requests" : secondary;
  if (width < 33) return ["tokens", "costUsd", workload];
  return ["tokens", "costUsd", workload === "streakDays" ? "requests" : workload, "streakDays"];
}

export function Standings({ board, compact = false }: { board: Board; compact?: boolean }) {
  const [sort, setSort] = useState<Sort>({ key: "tokens", ascending: false });
  const [replay, setReplay] = useState(false);
  const rows = standingsRows(board, sort);
  const canReplay = board.timeline.buckets.length > 1 && rows.some(({ place }) => place !== null);
  const watching = canReplay && replay;
  const wrap = useRef<HTMLElement>(null);
  const { width, rem } = useSize(wrap);
  const metrics = visibleMetrics(width / rem, sort.key);
  const trend = width >= 39 * rem;
  if (!rows.length)
    return (
      <section className="standings" ref={wrap} hidden={!board.people.length}>
        <Bench board={board} />
      </section>
    );
  return (
    <section ref={wrap} className={`standings${compact ? " is-compact" : ""}`} aria-labelledby="standings-title">
      <header>
        <h2 id="standings-title">{watching ? "Race replay" : "Standings"}</h2>
        {!watching && (
          <label className="standings-sort">
            <svg
              className="sort-icon"
              width="15"
              height="15"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M4.5 13V3L1.7 5.8M4.5 3l2.8 2.8M11.5 3v10l-2.8-2.8m2.8 2.8 2.8-2.8" />
            </svg>
            <span>
              <span className="sort-label">Sort by </span>
              {label(sort.key, board)}
            </span>
            <Icon name="chevron" />
            <select
              aria-label="Sort standings by"
              value={sort.key}
              onChange={(event) => setSort({ key: event.currentTarget.value as SortKey, ascending: false })}
            >
              {keys.map((key) => (
                <option value={key} key={key}>
                  {label(key, board)}
                </option>
              ))}
            </select>
          </label>
        )}
        {canReplay && (
          <button className="toggle-replay" type="button" onClick={() => setReplay(!watching)}>
            {watching ? <Icon name="back" /> : <PlayIcon />}
            {watching ? "Standings" : "Replay"}
          </button>
        )}
      </header>
      {watching ? (
        <Replay key={`${board.range}/${board.providers?.join(",")}`} board={board} />
      ) : (
        <>
          <table>
            <caption className="sr-only">
              Standings by total tokens {rangeInfo(board.range).phrase}. Shared keys and zero-token entries are
              unranked.
            </caption>
            <thead>
              <tr>
                <th scope="col" title="Rank by tokens">
                  Pos
                </th>
                <th scope="col">Developer</th>
                {metrics.map((key) => {
                  const active = sort.key === key;
                  return (
                    <th
                      key={key}
                      scope="col"
                      className={`col-${key}`}
                      aria-sort={active ? (sort.ascending ? "ascending" : "descending") : undefined}
                    >
                      <button type="button" onClick={() => setSort({ key, ascending: active && !sort.ascending })}>
                        {label(key, board)}
                        {active && <Icon name="down" />}
                      </button>
                    </th>
                  );
                })}
                {trend && (
                  <th
                    scope="col"
                    className="col-trend"
                    title={
                      board.timeline.unit === "hour"
                        ? `${label("costUsd", board)} per hour, with the current hour projected at its pace so far`
                        : `${label("costUsd", board)} per day`
                    }
                  >
                    Trend
                  </th>
                )}
                <th scope="col" className="col-more">
                  <span className="sr-only">Details</span>
                </th>
              </tr>
            </thead>
            {rows.map(({ person, place }) => (
              <Row key={person.id} person={person} place={place} board={board} metrics={metrics} trend={trend} />
            ))}
          </table>
          <Bench board={board} />
        </>
      )}
    </section>
  );
}
