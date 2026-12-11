import { useState } from "react";
import type { Board, PersonRow } from "../shared/api.ts";
import { Icon } from "./art.tsx";
import { dealOut } from "./colors.ts";
import { go, personHref, rangeInfo } from "./data.ts";
import { clockFor, count, full, hourLabel, pct, usd } from "./format.ts";
import { Avatar, contenders, Move, movementOf, Num, personStyle, Spark, SplitBar, SplitLegend } from "./ui.tsx";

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
const keys = Object.keys(columns) as SortKey[];

function Details({ person: p, board }: { person: PersonRow; board: Board }) {
  const clock = clockFor(board.timezone);
  return (
    <div className="row-detail">
      <div>
        <SplitBar tokens={p.tokens} />
        <SplitLegend tokens={p.tokens} />
      </div>
      <div>
        <p>
          {p.topModel && <b>{p.topModel} · </b>}
          {full(p.requests)} requests · {full(p.failedRequests)} failed · {full(p.threads)} threads · {full(p.subagents)} subagents (
          {pct(p.subagentTokenShare)} of tokens)
        </p>
        <p>
          {pct(p.cacheHitRate)} cache hit rate · {p.activeDays}d active · {p.streakDays}d streak
          {p.peakHour !== null && ` · Peak ${hourLabel(p.peakHour)}`}
          {p.lastSeenAt && ` · Last seen ${clock.stamp(p.lastSeenAt)}`}
        </p>
        <p>
          {board.costMode === "subscription" && p.listCostUsd !== null && `${usd(p.listCostUsd)} at API rates · `}
          <a href={personHref(p.id)} onClick={go}>
            View full report <Icon name="open" />
          </a>
        </p>
      </div>
    </div>
  );
}

function Row({ person: p, place, board, max }: { person: PersonRow; place: number | null; board: Board; max: number }) {
  const [open, setOpen] = useState(false);
  const cost = p.costUsd === null && !p.tokens.total ? 0 : p.costUsd;
  const isSub = board.costMode === "subscription";
  const costTitle = isSub && p.listCostUsd !== null ? `${usd(p.listCostUsd)} at API list rates` : undefined;
  const share = board.totals.tokens.total ? pct(p.tokens.total / board.totals.tokens.total) : "0%";
  return (
    <tbody style={personStyle(p.id)} className={p.unassigned ? "is-ghost" : undefined}>
      <tr className="driver">
        <td>
          <div className="rank">
            <span className="place" data-place={place}>
              {place ?? "–"}
            </span>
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
        <td className="col-tokens">
          <div className="token-value" title={`${full(p.tokens.total)} tokens · ${share} of the team`}>
            <Num value={p.tokens.total} />
            <span className="pace" aria-hidden="true">
              <i style={{ width: `${(100 * p.tokens.total) / max}%` }} />
            </span>
          </div>
        </td>
        <td className="col-costUsd" title={costTitle}>
          {cost === null ? <span className="unpriced">Unpriced</span> : <Num value={cost} format={usd} />}
        </td>
        <td className="col-requests">
          <Num value={p.requests} format={count} />
        </td>
        <td className="col-threads">
          <Num value={p.threads} />
        </td>
        <td className="col-subagents">
          <Num value={p.subagents} />
        </td>
        <td className="col-cacheHitRate">{pct(p.cacheHitRate)}</td>
        <td className="col-streakDays">
          <span className="streak">
            {p.streakDays > 0 && <Icon name="flame" />}
            {p.streakDays}d
          </span>
        </td>
        <td className="col-trend">
          <Spark values={p.spark} id={p.id} />
        </td>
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
          <td colSpan={keys.length + 4}>
            <Details person={p} board={board} />
          </td>
        </tr>
      )}
    </tbody>
  );
}

type Sort = { key: SortKey; ascending: boolean };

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

export function Standings({ board }: { board: Board }) {
  const [sort, setSort] = useState<Sort>({ key: "tokens", ascending: false });
  const max = Math.max(1, ...board.people.map((p) => p.tokens.total));
  return (
    <div className="standings">
      <table>
        <caption className="sr-only">
          Standings by total tokens {rangeInfo(board.range).phrase}. Shared keys and zero-token entries are unranked.
        </caption>
        <thead>
          <tr>
            <th scope="col" title="Rank by tokens">
              Rank
            </th>
            <th scope="col">Developer</th>
            {keys.map((key) => {
              const active = sort.key === key;
              return (
                <th
                  key={key}
                  scope="col"
                  className={`col-${key}`}
                  aria-sort={active ? (sort.ascending ? "ascending" : "descending") : undefined}
                >
                  <button type="button" onClick={() => setSort({ key, ascending: active && !sort.ascending })}>
                    {key === "costUsd" && board.costMode === "list" ? "API value" : columns[key]}
                    {active && <Icon name="down" />}
                  </button>
                </th>
              );
            })}
            <th scope="col" className="col-trend">
              Trend
            </th>
            <th scope="col" className="col-more">
              <span className="sr-only">Details</span>
            </th>
          </tr>
        </thead>
        {standingsRows(board, sort).map(({ person, place }) => (
          <Row key={person.id} person={person} place={place} board={board} max={max} />
        ))}
      </table>
    </div>
  );
}

const NEVER_SEEN = [
  "Issued a key. Chose to remain a person of mystery.",
  "Still crafting the first prompt in a Google Doc.",
  "Believes in artisanal, hand-typed semicolons.",
  "Has an API key and zero curiosity about where it goes.",
  "Waiting for AI to prove it's not just a fad.",
  "Insists they prefer the feel of a real keyboard.",
  "On the roster purely for moral superiority.",
  "Saving their first prompt for a truly worthy bug.",
  "Probably reading the docs from cover to cover. Unsettling.",
  "Has not yet outsourced a single thought.",
  "Key sitting unopened in the original shrink-wrap.",
  "Holds a valid key. Refuses to be perceived.",
];
const TAKING_A_BREAK = [
  "Writing code with their own two hands like a Victorian.",
  "Suspiciously offline. Might be talking to a human.",
  "Zero tokens. Either on holiday or locked out of SSH.",
  "Taking a brief sabbatical from delegation.",
  "Letting the GPU cluster cool down out of politeness.",
  "Temporarily operating on biological RAM.",
  "Quietly judging the rest of the leaderboard.",
  "No prompts sent. Possibly having a normal life.",
  "Currently debugging via the ancient art of thinking.",
  "Clean for now. The relapse is only a stack trace away.",
  "Using Stack Overflow in private like a fugitive.",
  "Out of frame. Alibi unverified.",
];

export function Bench({ board }: { board: Board }) {
  const idle = board.people.filter((p) => p.requests === 0);
  if (!idle.length) return null;
  const clock = clockFor(board.timezone);
  const quips = new Map([
    ...dealOut(
      idle.filter((p) => !p.lastSeenAt).map((p) => p.id),
      NEVER_SEEN,
    ),
    ...dealOut(
      idle.filter((p) => p.lastSeenAt).map((p) => p.id),
      TAKING_A_BREAK,
    ),
  ]);
  return (
    <details className="bench" open={board.totals.requests === 0}>
      <summary>
        <Icon name="chevron" /> In the pits · {idle.length} inactive
      </summary>
      <ul>
        {idle.map((p) => (
          <li key={p.id}>
            <a href={personHref(p.id)} onClick={go}>
              <Avatar id={p.id} ghost={p.unassigned} />
              <span>
                <b>{p.name}</b> · {p.lastSeenAt ? `Last seen ${clock.stamp(p.lastSeenAt)}` : "No activity yet"}
                <small>{p.unassigned ? "Nobody used the shared key." : quips.get(p.id)}</small>
              </span>
            </a>
          </li>
        ))}
      </ul>
    </details>
  );
}
