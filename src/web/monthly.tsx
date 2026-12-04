// Per-user real spend per calendar month on the main board.
// Every suspect row and month cell clicks through to that suspect's dedicated detail page.

import type { Board, MonthlyPersonSpend } from "../shared/api.ts";
import { Cutout, Icon } from "./art.tsx";
import { go, personHref } from "./data.ts";
import { compact, full, monthLabel, usd } from "./format.ts";
import { Avatar, castOf, personStyle, SectionHead } from "./ui.tsx";

function currentMonthInTz(iso: string, timezone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
    }).formatToParts(new Date(iso));
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    if (y && m) return `${y}-${m}`;
  } catch {
    // Fall back to ISO prefix.
  }
  return iso.slice(0, 7);
}

export function MonthlySpend({ board }: { board: Board }) {
  const months = board.monthlySpend;
  if (months.length === 0) return null;

  const isSub = board.costMode === "subscription";
  const cast = castOf(board);
  const thisMonth = currentMonthInTz(board.generatedAt, board.timezone);

  // Build quick lookup: personId -> (month -> MonthlyPersonSpend)
  const byPerson = new Map<
    string,
    {
      byMonth: Map<string, MonthlyPersonSpend>;
      totalCost: number;
      hasCost: boolean;
      totalList: number;
      hasList: boolean;
      totalTokens: number;
      totalRequests: number;
    }
  >();

  // Max primary cost (or tokens fallback) per month for cell share bars.
  const monthMaxCost = new Map<string, number>();
  const monthMaxTokens = new Map<string, number>();

  for (const m of months) {
    let maxC = 0;
    let maxT = 0;
    for (const p of m.people) {
      if (p.costUsd !== null && p.costUsd > maxC) maxC = p.costUsd;
      if (p.tokens > maxT) maxT = p.tokens;
      let acc = byPerson.get(p.personId);
      if (!acc) {
        acc = {
          byMonth: new Map(),
          totalCost: 0,
          hasCost: false,
          totalList: 0,
          hasList: false,
          totalTokens: 0,
          totalRequests: 0,
        };
        byPerson.set(p.personId, acc);
      }
      acc.byMonth.set(m.month, p);
      acc.totalTokens += p.tokens;
      acc.totalRequests += p.requests;
      if (p.costUsd !== null) {
        acc.totalCost += p.costUsd;
        acc.hasCost = true;
      }
      if (p.listCostUsd !== null) {
        acc.totalList += p.listCostUsd;
        acc.hasList = true;
      }
    }
    monthMaxCost.set(m.month, maxC);
    monthMaxTokens.set(m.month, maxT);
  }

  const latestMonth = months[0]?.month ?? "";
  const personIds = [...byPerson.keys()].sort((a, b) => {
    const ga = Number(cast.ghost(a));
    const gb = Number(cast.ghost(b));
    if (ga !== gb) return ga - gb;
    const pa = byPerson.get(a)!;
    const pb = byPerson.get(b)!;
    const la = pa.byMonth.get(latestMonth);
    const lb = pb.byMonth.get(latestMonth);
    const latestDiff = (lb?.costUsd ?? -1) - (la?.costUsd ?? -1);
    if (latestDiff !== 0) return latestDiff;
    const totalDiff = (pb.hasCost ? pb.totalCost : -1) - (pa.hasCost ? pa.totalCost : -1);
    if (totalDiff !== 0) return totalDiff;
    return pb.totalTokens - pa.totalTokens || a.localeCompare(b);
  });

  if (personIds.length === 0) return null;

  const grandTokens = months.reduce((s, m) => s + m.tokens, 0);
  const grandHasCost = months.some((m) => m.costUsd !== null);
  const grandCost = months.reduce((s, m) => s + (m.costUsd ?? 0), 0);
  const grandHasList = months.some((m) => m.listCostUsd !== null);
  const grandList = months.reduce((s, m) => s + (m.listCostUsd ?? 0), 0);
  const showTotalCol = months.length >= 2;

  return (
    <section className="monthly panel has-art" aria-labelledby="monthly-title">
      <Cutout name="receipt" className="panel-art" />
      <SectionHead
        id="monthly-title"
        title="Monthly"
        mark="tab"
        note={
          isSub
            ? "Per-user real subscription spend by calendar month, regardless of the range above. Click any suspect or month cell to open their full usage page."
            : "Per-user public API list value by calendar month, regardless of the range above. Click any suspect or month cell to open their full usage page."
        }
      />

      <div className="monthly-strip" aria-label="Team spend by month">
        {months.slice(0, 6).map((m) => {
          const isCurrent = m.month === thisMonth;
          return (
            <div key={m.month} className={`monthly-pill ${isCurrent ? "is-current" : ""}`}>
              <div className="monthly-pill-head">
                <span className="monthly-pill-name">{monthLabel(m.month)}</span>
                {isCurrent ? <span className="tag tag-subsidy">current</span> : null}
              </div>
              <b className="monthly-pill-cost">
                {m.costUsd !== null ? usd(m.costUsd) : <span className="unpriced">unpriced</span>}
              </b>
              <p className="monthly-pill-meta">
                <span>{compact(m.tokens)} tok</span>
                {isSub && m.listCostUsd !== null && m.listCostUsd > 0 ? (
                  <span title="Equivalent at public API list rates">{usd(m.listCostUsd)} list</span>
                ) : (
                  <span>{compact(m.requests)} reqs</span>
                )}
              </p>
            </div>
          );
        })}
      </div>

      <div className="monthly-table-wrap">
        <table className="monthly-table" aria-label="Per-user monthly spend">
          <thead>
            <tr>
              <th scope="col" className="monthly-col-who">
                Suspect
              </th>
              {months.map((m) => (
                <th key={m.month} scope="col" className="monthly-col-num">
                  <span>{monthLabel(m.month)}</span>
                  {m.month === thisMonth ? <small>in progress</small> : null}
                </th>
              ))}
              {showTotalCol ? (
                <th scope="col" className="monthly-col-num monthly-col-total">
                  All months
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {personIds.map((id) => {
              const acc = byPerson.get(id)!;
              const name = cast.name(id);
              const ghost = cast.ghost(id);
              return (
                <tr key={id} className={ghost ? "is-ghost" : undefined} style={personStyle(id)}>
                  <th scope="row" className="monthly-col-who">
                    <a href={personHref(id)} onClick={go} className="monthly-who-link" title={`Open ${name}'s full usage report`}>
                      <Avatar id={id} name={name} ghost={ghost} className="monthly-avatar" />
                      <span className="monthly-who-text">
                        <b>{name}</b>
                        {ghost ? <small>unclaimed</small> : <small>view details</small>}
                      </span>
                      <Icon name="chevron" className="monthly-who-arrow" />
                    </a>
                  </th>
                  {months.map((m) => {
                    const cell = acc.byMonth.get(m.month);
                    if (!cell || (cell.tokens === 0 && cell.requests === 0 && (cell.costUsd ?? 0) === 0)) {
                      return (
                        <td key={m.month} className="monthly-col-num">
                          <a
                            href={personHref(id, m.month)}
                            onClick={go}
                            className="monthly-cell is-empty"
                            title={`${name} · ${monthLabel(m.month)}: no activity`}
                          >
                            <span className="monthly-dash">–</span>
                          </a>
                        </td>
                      );
                    }
                    const maxC = monthMaxCost.get(m.month) ?? 0;
                    const maxT = monthMaxTokens.get(m.month) ?? 0;
                    const barRatio =
                      cell.costUsd !== null && maxC > 0
                        ? cell.costUsd / maxC
                        : maxT > 0
                          ? cell.tokens / maxT
                          : 0;
                    const tipParts = [
                      `${name} · ${monthLabel(m.month)}`,
                      cell.costUsd !== null
                        ? `${usd(cell.costUsd)} ${isSub ? "real spend" : "API list"}`
                        : "unpriced",
                      isSub && cell.listCostUsd !== null && cell.listCostUsd > 0
                        ? `${usd(cell.listCostUsd)} list`
                        : null,
                      `${full(cell.tokens)} tokens`,
                      `${full(cell.requests)} ${cell.requests === 1 ? "request" : "requests"}`,
                    ].filter(Boolean);
                    return (
                      <td key={m.month} className="monthly-col-num">
                        <a
                          href={personHref(id, m.month)}
                          onClick={go}
                          className="monthly-cell"
                          title={tipParts.join(" · ")}
                        >
                          <b className="monthly-val">
                            {cell.costUsd !== null ? usd(cell.costUsd) : <span className="unpriced">unpriced</span>}
                          </b>
                          <small className="monthly-tok">{compact(cell.tokens)} tok</small>
                          <span className="monthly-bar" aria-hidden="true">
                            <i style={{ width: `${Math.max(4, Math.min(100, barRatio * 100))}%` }} />
                          </span>
                        </a>
                      </td>
                    );
                  })}
                  {showTotalCol ? (
                    <td className="monthly-col-num monthly-col-total">
                      <a
                        href={personHref(id, "all")}
                        onClick={go}
                        className="monthly-cell is-total"
                        title={`${name} · All months: ${acc.hasCost ? usd(acc.totalCost) : "unpriced"}${isSub && acc.hasList ? ` (${usd(acc.totalList)} list)` : ""} · ${full(acc.totalTokens)} tokens`}
                      >
                        <b className="monthly-val">
                          {acc.hasCost ? usd(acc.totalCost) : <span className="unpriced">unpriced</span>}
                        </b>
                        <small className="monthly-tok">{compact(acc.totalTokens)} tok</small>
                      </a>
                    </td>
                  ) : null}
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr className="monthly-foot-row">
              <th scope="row" className="monthly-col-who">
                <span className="monthly-foot-label">Team total</span>
              </th>
              {months.map((m) => (
                <td key={m.month} className="monthly-col-num">
                  <div
                    className="monthly-foot-cell"
                    title={
                      isSub && m.listCostUsd !== null && m.listCostUsd > 0
                        ? `Team total for ${monthLabel(m.month)}: ${m.costUsd !== null ? usd(m.costUsd) : "unpriced"} real spend (${usd(m.listCostUsd)} list)`
                        : undefined
                    }
                  >
                    <b>{m.costUsd !== null ? usd(m.costUsd) : <span className="unpriced">unpriced</span>}</b>
                    <small>{compact(m.tokens)} tok</small>
                  </div>
                </td>
              ))}
              {showTotalCol ? (
                <td className="monthly-col-num monthly-col-total">
                  <div
                    className="monthly-foot-cell"
                    title={
                      isSub && grandHasList
                        ? `All-time team total: ${grandHasCost ? usd(grandCost) : "unpriced"} real spend (${usd(grandList)} list)`
                        : undefined
                    }
                  >
                    <b>{grandHasCost ? usd(grandCost) : <span className="unpriced">unpriced</span>}</b>
                    <small>{compact(grandTokens)} tok</small>
                  </div>
                </td>
              ) : null}
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}
