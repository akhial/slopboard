import { useState } from "react";
import type { Board, CodexSpeed } from "../shared/api.ts";
import { codexSpeed } from "../shared/codex.ts";
import { Icon } from "./art.tsx";
import { RequestSpeed, SPEED_LABELS } from "./codex-speed.tsx";
import { go, personHref, providerLabel, rangeInfo } from "./data.ts";
import { clockFor, compact, count, full, pct, usd } from "./format.ts";
import { castOf, SplitBar, SplitLegend, Who } from "./ui.tsx";

const PAGE_SIZE = 10;
function usePage<T>(rows: T[]) {
  const [page, setPage] = useState(0);
  const pages = Math.ceil(rows.length / PAGE_SIZE);
  const index = Math.max(0, Math.min(page, pages - 1));
  const start = index * PAGE_SIZE;
  const pager = pages > 1 && (
    <div className="u-pager">
      <span role="status">
        {start + 1}–{Math.min(start + PAGE_SIZE, rows.length)} of {rows.length}
      </span>
      <button type="button" disabled={!index} onClick={() => setPage(index - 1)} aria-label="Previous page">
        <Icon name="back" />
      </button>
      <button type="button" disabled={index === pages - 1} onClick={() => setPage(index + 1)} aria-label="Next page">
        <Icon name="back" />
      </button>
    </div>
  );
  return { visible: rows.slice(start, start + PAGE_SIZE), pager, reset: () => setPage(0) };
}

export function Models({ board }: { board: Board }) {
  const [sort, setSort] = useState("tokens");
  const [query, setQuery] = useState("");
  const cast = castOf(board);
  const isSub = board.costMode === "subscription";
  const costLabel = isSub ? "Spend" : "API value";
  const models = board.models.filter((m) =>
    [m.provider, m.model, m.displayName].some((v) => v.toLowerCase().includes(query.trim().toLowerCase())),
  );
  if (sort === "cost") models.sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1));
  if (sort === "requests") models.sort((a, b) => b.requests - a.requests);
  const { visible, pager, reset } = usePage(models);
  const total = board.totals.tokens.total;

  return (
    <section className="panel u-list u-models">
      <header className="u-heading">
        <div>
          <h2>Model usage</h2>
          <p className="u-caption">
            {models.length} {models.length === 1 ? "model" : "models"} · {rangeInfo(board.range).label}
          </p>
        </div>
        <div className="u-controls">
          <input
            type="search"
            aria-label="Find a model"
            placeholder="Find a model"
            value={query}
            onChange={(event) => {
              reset();
              setQuery(event.target.value);
            }}
          />
          <select
            aria-label="Sort models"
            value={sort}
            onChange={(event) => {
              reset();
              setSort(event.target.value);
            }}
          >
            <option value="tokens">Most tokens</option>
            <option value="requests">Most requests</option>
            <option value="cost">{isSub ? "Highest spend" : "Highest API value"}</option>
          </select>
        </div>
      </header>
      {models.length ? (
        <>
          <div className="u-model-grid u-columns">
            <span>Model</span>
            <span>Team share</span>
            <span>Tokens</span>
            <span>Requests</span>
            <span>{costLabel}</span>
          </div>
          {visible.map((m) => {
            const fraction = total ? m.tokens.total / total : 0;
            const priced = m.priced && m.costUsd !== null;
            return (
              <details key={m.model} data-provider={m.provider}>
                <summary className="u-model-grid">
                  <span className="u-model">
                    <b>{m.displayName}</b>
                    <small>
                      <i className="provider-dot" />
                      {providerLabel(m.provider)}
                    </small>
                  </span>
                  <span className="u-model-share">
                    <span>
                      <span style={{ width: `${fraction * 100}%` }} />
                    </span>
                    {pct(fraction)}
                  </span>
                  <b title={full(m.tokens.total)}>
                    {compact(m.tokens.total)}
                    <span className="sr-only"> tokens</span>
                  </b>
                  <span className="u-model-requests">{count(m.requests)}</span>
                  <span className={priced ? undefined : "u-caption"}>
                    <span className="sr-only">{costLabel} </span>
                    {priced ? usd(m.costUsd!) : "Unpriced"}
                  </span>
                  <Icon name="chevron" />
                </summary>
                <div className="u-model-detail">
                  <div>
                    <code>{m.model}</code>
                    <p>
                      {full(m.requests)} requests · {pct(fraction)} of team tokens
                    </p>
                    {m.topPersonId && (
                      <p>
                        Top user{" "}
                        <a href={personHref(m.topPersonId)} onClick={go}>
                          <Who id={m.topPersonId} cast={cast} />
                        </a>
                      </p>
                    )}
                    {isSub && m.listCostUsd !== null && (
                      <p>
                        {usd(m.listCostUsd)} at API rates{" "}
                        {m.subsidyMultiplier !== null && `· ${m.subsidyMultiplier.toFixed(1)}× subsidy`}
                      </p>
                    )}
                  </div>
                  <div>
                    <SplitBar tokens={m.tokens} />
                    <SplitLegend tokens={m.tokens} />
                  </div>
                </div>
              </details>
            );
          })}
          {pager}
        </>
      ) : (
        <p className="u-empty">{board.models.length ? "No matching models." : "No model usage in this range."}</p>
      )}
    </section>
  );
}

export function Feed({ board }: { board: Board }) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [speed, setSpeed] = useState("");
  const modes = Object.keys(SPEED_LABELS) as CodexSpeed[];
  const speeds = modes.filter((s) => board.recent.some((e) => e.codex?.speed === s));
  const requested = modes.filter((s) => board.recent.some((e) => e.codex && codexSpeed(e.codex.requested) === s));
  const selected = speeds.find((s) => s === speed);
  const choice = requested.find((s) => `requested-${s}` === speed);
  const hasSpeeds = speeds.length > 0;
  const cast = castOf(board);
  const clock = clockFor(board.timezone);
  const costLabel = board.costMode === "subscription" ? "Spend" : "API value";
  const matches = board.recent.filter((e) => {
    if (filter === "failed" && !e.failed) return false;
    if (filter === "subagents" && !e.subagent) return false;
    if (selected && e.codex?.speed !== selected) return false;
    if (choice && (!e.codex || codexSpeed(e.codex.requested) !== choice)) return false;
    return [cast.name(e.personId), e.model, e.modelName].some((v) =>
      v.toLowerCase().includes(query.trim().toLowerCase()),
    );
  });
  const { visible, pager, reset } = usePage(matches);

  return (
    <section className={`panel u-list u-requests${hasSpeeds ? " has-speeds" : ""}`}>
      <header className="u-heading">
        <div>
          <h2>Recent requests</h2>
          <p className="u-caption">
            Latest {board.recent.length} across all dates · {board.timezone}
          </p>
        </div>
        <div className="u-controls">
          <input
            type="search"
            placeholder="Developer or model"
            aria-label="Filter by developer or model"
            value={query}
            onChange={(event) => {
              reset();
              setQuery(event.target.value);
            }}
          />
          {hasSpeeds && (
            <select
              aria-label="Filter by Codex speed"
              value={choice ? `requested-${choice}` : (selected ?? "")}
              onChange={(event) => {
                reset();
                setSpeed(event.target.value);
              }}
            >
              <option value="">All speeds</option>
              <optgroup label="Requested">
                {requested.map((s) => (
                  <option key={s} value={`requested-${s}`}>
                    {SPEED_LABELS[s]} requested
                  </option>
                ))}
              </optgroup>
              <optgroup label="Request badge">
                {speeds.map((s) => (
                  <option key={s} value={s}>
                    {SPEED_LABELS[s]}
                  </option>
                ))}
              </optgroup>
            </select>
          )}
          <select
            aria-label="Request type"
            value={filter}
            onChange={(event) => {
              reset();
              setFilter(event.target.value);
            }}
          >
            <option value="all">All requests</option>
            <option value="subagents">Subagents</option>
            <option value="failed">Failed</option>
          </select>
        </div>
      </header>
      {matches.length ? (
        <>
          <div className="u-request-grid u-columns">
            <span>Time</span>
            <span>Developer</span>
            <span>Model</span>
            {hasSpeeds && <span>Speed</span>}
            <span>Status</span>
            <span>Tokens</span>
            <span>{costLabel}</span>
          </div>
          <ol>
            {visible.map((e, i) => {
              const today = clock.date(e.at) === clock.date(board.generatedAt);
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: recent requests have no unique id and can share timestamps
                <li key={`${e.at}-${i}`} className="u-request-grid">
                  <time dateTime={e.at} title={clock.stamp(e.at)}>
                    {today ? clock.timeSec(e.at) : `${clock.date(e.at).slice(4)} ${clock.time(e.at)}`}
                  </time>
                  <a href={personHref(e.personId)} onClick={go}>
                    <Who id={e.personId} cast={cast} />
                  </a>
                  <span className="u-request-model" title={e.model}>
                    {e.modelName || e.model}
                    {e.subagent && <small>Subagent</small>}
                  </span>
                  {hasSpeeds && (e.codex ? <RequestSpeed codex={e.codex} /> : <span className="no-speed">—</span>)}
                  <span className={`u-state${e.failed ? " u-alert" : ""}`}>{e.failed ? "Failed" : "OK"}</span>
                  <b title={full(e.totalTokens)}>
                    {compact(e.totalTokens)}
                    <span className="u-token-unit"> tokens</span>
                  </b>
                  <span className={e.costUsd === null ? "u-caption" : undefined}>
                    <span className="sr-only">{costLabel} </span>
                    {e.failed && !e.totalTokens ? "–" : e.costUsd === null ? "Unpriced" : usd(e.costUsd)}
                  </span>
                </li>
              );
            })}
          </ol>
          {pager}
        </>
      ) : (
        <p className="u-empty">
          {board.recent.length ? "No matching requests in this sample." : "No requests recorded yet."}
        </p>
      )}
    </section>
  );
}
