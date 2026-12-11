import type { CSSProperties } from "react";
import type { Board } from "../shared/api.ts";
import { Icon } from "./art.tsx";
import { colourOf } from "./colors.ts";
import { go, hrefFor, personHref, rangeInfo } from "./data.ts";
import { compact, count, full, pct, usd } from "./format.ts";
import race from "./race.webp";
import { Avatar, contenders, Num, personStyle, SplitBar, SplitLegend } from "./ui.tsx";

export function Leader({ board }: { board: Board }) {
  const [leader] = contenders(board);
  if (!leader) return null;
  const share = leader.tokens.total / board.totals.tokens.total;
  return (
    <a className="leader" href={personHref(leader.id)} onClick={go} title={`Open ${leader.name}’s usage report`}>
      <img src={race} alt="" fetchPriority="high" />
      <div className="leader-content">
        <div className="leader-label">
          <span>
            <Icon name="trophy" />
            Race leader
          </span>
          <i className="checks" aria-hidden="true" />
        </div>
        <p className="leader-name" style={{ "--letters": Math.max(1, Array.from(leader.name).length) } as CSSProperties}>
          <span>{leader.name}</span>
          <Icon name="open" />
        </p>
        <p className="leader-stats">
          <span>
            <b>
              <Num value={leader.tokens.total} />
            </b>{" "}
            tokens
          </span>
          <span>
            <b>{pct(share)}</b> of team
          </span>
          <span>
            <Icon name="flame" />
            <b>{leader.streakDays}d</b> streak
          </span>
        </p>
      </div>
    </a>
  );
}

export function TeamStats({ board }: { board: Board }) {
  const t = board.totals;
  const isSub = board.costMode === "subscription";
  const unpriced = board.models.filter((m) => !m.priced);
  const cost = t.costUsd === null && t.tokens.total === 0 ? 0 : t.costUsd;
  const priceNote = isSub
    ? `Subscription spend · ${t.listCostUsd !== null ? usd(t.listCostUsd) + " at API rates" : "API value unknown"}`
    : "Estimated API list value. No charge.";
  const metrics = [
    {
      icon: "layers",
      label: "Total tokens",
      value: <Num value={t.tokens.total} />,
      hint: `${full(t.tokens.total)} tokens across ${t.people} active people`,
    },
    {
      icon: "gauge",
      label: "Burn rate",
      value: (
        <>
          <Num value={t.tokensPerMinuteNow} />
          <small>tok/min</small>
        </>
      ),
      hint: "Tokens per minute over the last 10 minutes",
    },
    {
      icon: "coin",
      label: isSub ? "Spend" : "API value",
      value: cost === null ? <span className="unpriced">Unpriced</span> : <Num value={cost} format={usd} />,
      hint: priceNote + (unpriced.length ? ` · Unpriced: ${unpriced.map((m) => m.displayName).join(", ")}` : ""),
      view: "spending",
    },
    {
      icon: "requests",
      label: "Requests",
      value: <Num value={t.requests} format={count} />,
      hint: `${full(t.failedRequests)} failed (${pct(t.requests ? t.failedRequests / t.requests : 0)})`,
    },
    { icon: "thread", label: "Threads", value: <Num value={t.threads} />, hint: "Top-level conversations" },
    {
      icon: "robot",
      label: "Subagents",
      value: <Num value={t.subagents} />,
      hint: t.threads ? `${(t.subagents / t.threads).toFixed(1)} subagents per thread` : "Helper sessions",
    },
  ] as const;

  return (
    <ul className="metrics" aria-label={`Team totals ${rangeInfo(board.range).phrase}`}>
      {metrics.map((metric) => (
        <li key={metric.icon}>
          <a href={hrefFor({ view: "view" in metric ? metric.view : "usage" })} onClick={go} title={metric.hint}>
            <span>
              <Icon name={metric.icon} />
              {metric.label}
              {metric.icon === "coin" && cost !== null && unpriced.length > 0 && (
                <small className="partial" role="img" aria-label="Excludes unpriced models">
                  ⓘ
                </small>
              )}
            </span>
            <b>{metric.value}</b>
          </a>
        </li>
      ))}
    </ul>
  );
}

export function TokenBreakdown({ board }: { board: Board }) {
  const { tokens, requests, failedRequests, people, threads, subagents, tokensPerMinuteNow } = board.totals;
  return (
    <section className="panel token-breakdown" aria-label="Team token breakdown">
      <div>
        <h2>
          <Num value={tokens.total} /> tokens
        </h2>
        <p className="section-note">
          {people} active · {full(requests)} requests · {full(failedRequests)} failed
        </p>
        <p className="section-note">
          {compact(threads)} threads · {compact(subagents)} subagents · {compact(tokensPerMinuteNow)} tok/min
        </p>
      </div>
      <div>
        <SplitBar tokens={tokens} />
        <SplitLegend tokens={tokens} />
        {tokens.reasoning > 0 && <p className="section-note">{compact(tokens.reasoning)} reasoning tokens included in output</p>}
      </div>
    </section>
  );
}

export function TokenShares({ board }: { board: Board }) {
  const sum = board.people.reduce((s, p) => s + p.tokens.total, 0);
  const shares = board.people.filter((p) => p.tokens.total > 0).map((p) => ({ p, share: sum > 0 ? p.tokens.total / sum : 0 }));
  const r = 40;
  const circumference = 2 * Math.PI * r;
  let offset = 0;
  const members = shares.filter((s) => !s.p.unassigned).length;
  return (
    <section className="panel shares" aria-labelledby="share-title">
      <h2 className="share-title" id="share-title">
        Token share
      </h2>
      <div className="donut" role="img" aria-label={`Share of tokens: ${shares.map((s) => `${s.p.name} ${pct(s.share)}`).join(", ")}`}>
        <svg viewBox="0 0 100 100" aria-hidden="true">
          <circle cx="50" cy="50" r={r} className="donut-track" />
          {shares.map(({ p, share }) => {
            const length = share * circumference;
            const seg = (
              <circle
                key={p.id}
                cx="50"
                cy="50"
                r={r}
                className={p.unassigned ? "donut-seg is-ghost" : "donut-seg"}
                stroke={colourOf(p.id)}
                strokeDasharray={`${length} ${circumference - length}`}
                strokeDashoffset={-offset}
              />
            );
            offset += length;
            return seg;
          })}
        </svg>
        <div className="donut-centre">
          <span>Total</span>
          <b>
            <Num value={sum} />
          </b>
          <small>
            {members} {members === 1 ? "member" : "members"}
          </small>
        </div>
      </div>
      <ul className="share-list">
        {shares.map(({ p, share }) => (
          <li key={p.id} style={personStyle(p.id)} className={p.unassigned ? "is-ghost" : ""}>
            <a href={personHref(p.id)} onClick={go} className="share-link" title={`Open ${p.name}'s monthly spend & usage`}>
              <Avatar id={p.id} ghost={p.unassigned} />
              <span className="share-name">{p.name}</span>
              <b>{compact(p.tokens.total)}</b>
              <small>{pct(share)}</small>
              <Icon name="chevron" />
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
