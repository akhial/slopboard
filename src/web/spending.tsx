import { useState } from "react";
import type { Board, MonthlySpendMonth } from "../shared/api.ts";
import { Icon } from "./art.tsx";
import { go, hrefFor, personHref, providerLabel, rangeInfo } from "./data.ts";
import { multiplier, outputPerDollar, PriceNotes, providerSpend, ServiceDetails, SpendSummary } from "./economics.tsx";
import type { Service } from "./economics.tsx";
import { compact, count, full, monthLabel, pct, usd } from "./format.ts";
import { HoldersLedger } from "./holders.tsx";
import { allMonths, change, MonthChart, MonthPicker } from "./monthly.tsx";
import { Avatar, castOf, personStyle } from "./ui.tsx";
import "./spending.css";

type Line = {
  id: string;
  name: string;
  cost: number | null;
  list: number | null;
  tokens: number;
  requests: number;
  service?: Service;
};

function linesFor(
  board: Board,
  section: string | null,
  month?: MonthlySpendMonth,
  previous?: MonthlySpendMonth,
): Line[] {
  if (section === "providers" || section === "models") {
    const rows = section === "providers" ? board.providerEconomics : board.models;
    return rows.map((row) => ({
      id: "model" in row ? row.model : row.provider,
      name: "model" in row ? row.displayName : providerLabel(row.provider),
      cost: "model" in row ? row.costUsd : providerSpend(row, board.costMode === "subscription"),
      list: row.listCostUsd,
      tokens: row.tokens.total,
      requests: row.requests,
      service: row,
    }));
  }
  if (!month)
    return board.people
      .filter((p) => p.requests > 0)
      .map((p) => ({
        id: p.id,
        name: p.name,
        cost: p.costUsd,
        list: p.listCostUsd,
        tokens: p.tokens.total,
        requests: p.requests,
      }));
  const cast = castOf(board);
  const people = [...month.people];
  if (previous) {
    // A developer going quiet accounts for part of the change in the team total.
    const active = new Set(month.people.map((p) => p.personId));
    for (const { personId } of previous.people) {
      if (!active.has(personId)) people.push({ personId, costUsd: 0, listCostUsd: 0, tokens: 0, requests: 0 });
    }
  }
  return people.map((p) => ({
    id: p.personId,
    name: cast.name(p.personId),
    cost: p.costUsd,
    list: p.listCostUsd,
    tokens: p.tokens,
    requests: p.requests,
  }));
}

// At smaller widths the second line under the name shows the selected sort metric.
function caption(row: Line, sort: string, last: number | null, previous?: string) {
  const service = row.service;
  const output = service ? outputPerDollar(service) : null;

  switch (sort) {
    case "output":
      return `${output === null ? "–" : compact(output)} out / $1`;
    case "ratio":
      return service?.baseSubsidyMultiplier !== null && service?.baseSubsidyMultiplier !== undefined
        ? `${multiplier(service.subsidyMultiplier)} (${multiplier(service.baseSubsidyMultiplier)} base)`
        : `${multiplier(service?.subsidyMultiplier ?? null)} API value`;
    case "requests":
      return `${count(row.requests)} requests`;
    case "list":
      return row.list === null ? "Unpriced" : `${usd(row.list)} API list`;
    case "tokens":
      return `${compact(row.tokens)} tokens`;
  }
  if (previous) return `${change(row.cost, last)} vs ${monthLabel(previous).slice(0, 3)}`;
  if (service) return "model" in service ? providerLabel(service.provider) : `${count(service.threads)} threads`;
  return `${compact(row.tokens)} tokens`;
}

function Ledger({
  board,
  section,
  month,
  previous,
  highlight,
  isAdmin,
}: {
  board: Board;
  section: string | null;
  month?: MonthlySpendMonth;
  previous?: MonthlySpendMonth;
  highlight: (id: string | null) => void;
  isAdmin?: boolean;
}) {
  const isSub = board.costMode === "subscription";
  const isHolders = section === "holders" && board.holders !== null;
  const holdersAlert = Boolean(isAdmin) && (board.holders?.pools.some((p) => p.overAllocatedSeats > 0) ?? false);
  const services = section === "models" || section === "providers";
  const valueLabel = isSub ? "Spend" : "API value";
  const total = month ? month.costUsd : board.totals.costUsd;
  const cast = castOf(board);
  const prev = new Map(previous?.people.map((p) => [p.personId, p.costUsd]));
  const rows = linesFor(board, section, month, previous);
  const prior = (id: string) => {
    const before = prev.get(id);
    return before === undefined ? 0 : before;
  };
  const [sort, setSort] = useState("cost");
  const criteria = [
    { id: "cost", label: valueLabel, value: (r: Line) => r.cost },
    { id: "tokens", label: "Tokens", value: (r: Line) => r.tokens },
    { id: "requests", label: "Requests", value: (r: Line) => r.requests },
  ];
  if (previous)
    criteria.push({
      id: "change",
      label: "Change",
      value: (r) => {
        const last = prior(r.id);
        return last === null || r.cost === null ? null : r.cost - last;
      },
    });
  if (isSub) criteria.push({ id: "list", label: "API value", value: (r) => r.list });
  if (isSub && services)
    criteria.push(
      { id: "ratio", label: "API value / $1", value: (r) => r.service?.subsidyMultiplier ?? null },
      { id: "output", label: "Output / $1", value: (r) => (r.service ? outputPerDollar(r.service) : null) },
    );
  const by = criteria.find((c) => c.id === sort) ?? criteria[0]!;
  rows.sort((a, b) => (by.value(b) ?? -Infinity) - (by.value(a) ?? -Infinity) || b.tokens - a.tokens);
  const title = section === "models" ? "Model" : section === "providers" ? "Provider" : "Developer";
  const comparison = previous ? `vs ${monthLabel(previous.month)}` : services && isSub ? "API / $1" : "Requests";

  return (
    <section className="sp-ledger" aria-label="Cost breakdown">
      <div className="sp-controls">
        <nav aria-label="Spend by">
          <a
            href={hrefFor({ spending: null })}
            onClick={go}
            aria-current={!services && !month && !isHolders ? "page" : undefined}
          >
            Developers
          </a>
          <a
            href={hrefFor({ spending: "models" })}
            onClick={go}
            aria-current={section === "models" ? "page" : undefined}
          >
            Models
          </a>
          <a
            href={hrefFor({ spending: "providers" })}
            onClick={go}
            aria-current={section === "providers" ? "page" : undefined}
          >
            Providers
          </a>
          {board.monthlySpend[0] && (
            <a
              href={hrefFor({ spending: month?.month ?? board.monthlySpend[0].month })}
              onClick={go}
              aria-current={month ? "page" : undefined}
            >
              Months
            </a>
          )}
          {board.holders && (
            <a
              href={hrefFor({ spending: "holders" })}
              onClick={go}
              aria-current={isHolders ? "page" : undefined}
              aria-label={holdersAlert ? "Holders, billing over-allocated" : undefined}
              title={holdersAlert ? "Holders · Billing over-allocated" : undefined}
            >
              Holders
              {holdersAlert && <i className="quota-dot billing-dot" aria-hidden="true" />}
            </a>
          )}
        </nav>
        {!isHolders && (
          <label className="sp-select">
            <span>Sort by</span>
            <select aria-label="Sort by" value={by.id} onChange={(e) => setSort(e.currentTarget.value)}>
              {criteria.map((c) => (
                <option value={c.id} key={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
            <Icon name="chevron" />
          </label>
        )}
      </div>
      {isHolders && board.holders ? (
        <HoldersLedger overview={board.holders} isAdmin={isAdmin} />
      ) : (
        <>
          {month && <MonthPicker board={board} month={month} previous={previous} />}
          {!rows.length ? (
            <p className="sp-empty">
              No {title.toLowerCase()} activity {rangeInfo(board.range).phrase}. Try another range or provider.
            </p>
          ) : (
            <div className={isSub ? "sp-rows" : "sp-rows sp-api"}>
              <div className="sp-grid sp-labels" aria-hidden="true">
                <span>{title}</span>
                <span className="sp-share">Share</span>
                <span className="sp-volume">Tokens</span>
                <span className="sp-compare">{comparison}</span>
                {isSub && <span className="sp-list">API value</span>}
                <span>{valueLabel}</span>
              </div>
              <ul>
                {rows.map((row) => {
                  const service = row.service;
                  const share = row.cost !== null && total !== null && total > 0 ? row.cost / total : null;
                  const cells = (
                    <>
                      <span className="sp-name">
                        {service ? <i /> : <Avatar id={row.id} ghost={cast.ghost(row.id)} />}
                        <span>
                          <b>{row.name}</b>
                          <small>{caption(row, by.id, prior(row.id), previous?.month)}</small>
                        </span>
                      </span>
                      <span className="sp-share">
                        <i aria-hidden="true">
                          {share !== null && <i style={{ width: `${Math.min(100, share * 100)}%` }} />}
                        </i>
                        <span>
                          <span className="sr-only">Share </span>
                          {share === null ? "–" : pct(share)}
                        </span>
                      </span>
                      <span className="sp-volume" title={`${full(row.tokens)} tokens`}>
                        {compact(row.tokens)} <span className="sr-only">tokens</span>
                      </span>
                      <span
                        className="sp-compare"
                        title={
                          !previous && service && isSub && service.baseSubsidyMultiplier !== null
                            ? `${multiplier(service.subsidyMultiplier)} with promo · ${multiplier(service.baseSubsidyMultiplier)} without promo (1× baseline)`
                            : undefined
                        }
                      >
                        <span className="sr-only">{comparison} </span>
                        {previous ? (
                          change(row.cost, prior(row.id))
                        ) : service && isSub ? (
                          <>
                            {multiplier(service.subsidyMultiplier)}
                            {service.baseSubsidyMultiplier !== null && (
                              <small className="sp-base">{multiplier(service.baseSubsidyMultiplier)} base</small>
                            )}
                          </>
                        ) : (
                          count(row.requests)
                        )}
                      </span>
                      {isSub && (
                        <span className="sp-list">
                          <span className="sr-only">API value </span>
                          {row.list === null ? "–" : usd(row.list)}
                        </span>
                      )}
                      <strong className={row.cost === null ? "sp-unpriced" : undefined}>
                        <span className="sr-only">{valueLabel} </span>
                        {row.cost === null ? "Unpriced" : usd(row.cost)}
                      </strong>
                      <Icon name={service ? "chevron" : "open"} />
                    </>
                  );
                  return (
                    <li
                      key={row.id}
                      style={service ? undefined : personStyle(row.id)}
                      data-provider={service?.provider.toLowerCase()}
                    >
                      {service ? (
                        <details>
                          <summary className="sp-grid" title={row.name}>
                            {cells}
                          </summary>
                          <ServiceDetails board={board} row={service} />
                        </details>
                      ) : (
                        <a
                          className="sp-grid sp-person"
                          onMouseEnter={() => highlight(row.id)}
                          onMouseLeave={() => highlight(null)}
                          onFocus={() => highlight(row.id)}
                          onBlur={() => highlight(null)}
                          href={personHref(row.id, month?.month ?? (board.range === "all" ? "all" : null))}
                          onClick={go}
                          title={`${row.name} · ${full(row.tokens)} tokens · ${full(row.requests)} requests`}
                        >
                          {cells}
                        </a>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </>
      )}
    </section>
  );
}

export function Spending({ board, section, isAdmin }: { board: Board; section: string | null; isAdmin?: boolean }) {
  const [highlight, setHighlight] = useState<string | null>(null);
  const months = board.monthlySpend;
  const index = months.findIndex((m) => m.month === section);
  const month = section === "all" && months.length ? allMonths(months) : months[index];
  const previous = index >= 0 ? months[index + 1] : undefined;
  return (
    <div className="spending-view">
      <div className="sp-overview">
        <SpendSummary board={board} />
        {!!months.length && <MonthChart board={board} selected={month?.month} highlight={highlight} />}
      </div>
      <Ledger
        board={board}
        section={section}
        month={month}
        previous={previous}
        highlight={setHighlight}
        isAdmin={isAdmin}
      />
      <PriceNotes board={board} />
    </div>
  );
}
