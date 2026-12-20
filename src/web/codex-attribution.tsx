import { useEffect, useRef } from "react";
import type { Board, CodexAttributionReport } from "../shared/api.ts";
import { Icon } from "./art.tsx";
import { go, hrefFor, navigate, rangeInfo } from "./data.ts";
import { multiplier } from "./economics.tsx";
import { clockFor, pct, usd } from "./format.ts";
import "./codex-attribution.css";

function points(n: number) {
  return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function width(value: number, total: number) {
  return `${Math.min(100, (100 * value) / total)}%`;
}

function Gaps({ report, timezone }: { report: CodexAttributionReport; timezone: string }) {
  const clock = clockFor(timezone);
  return (
    <div className="ca-gaps">
      <h3>
        Largest gaps <span>{timezone}</span>
      </h3>
      <ol>
        {report.periods.map((p) => {
          const crossesDay = clock.date(p.start) !== clock.date(p.end);
          return (
            <li key={`${p.start}-${p.end}-${p.idle}-${p.applied}`}>
              <div>
                <b>{clock.date(p.start)}</b> {clock.time(p.start)}–{crossesDay && `${clock.date(p.end)} `}
                {clock.time(p.end)}
                <small>
                  {p.idle ? "No proxy requests" : p.applied ? "Excluded from spend" : "Preview"} · {points(p.gapPoints)}{" "}
                  of {points(p.points)} quota pts
                </small>
              </div>
              <span className="ca-bar" aria-hidden="true">
                <i style={{ width: width(p.gapPoints, p.points) }} />
              </span>
              <strong>{usd(p.gapUsd)}</strong>
            </li>
          );
        })}
      </ol>
      <p>Other apps, delayed reports or missing requests can all cause gaps. The meter can’t identify the app.</p>
    </div>
  );
}

function Impact({ report }: { report: CodexAttributionReport }) {
  const { observedUsd, modeledUsd, unexplainedUsd, apiUsd, appliedUsd } = report;
  const proxy = modeledUsd - unexplainedUsd;
  if (!modeledUsd)
    return <p>No reliable estimate yet. Slopboard keeps the usual charges while it learns from comparable requests.</p>;
  return (
    <>
      <table>
        <thead>
          <tr>
            <th scope="col">{pct(modeledUsd / observedUsd)} checked</th>
            <th scope="col">Meter</th>
            <th scope="col">Proxy estimate</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">Spend</th>
            <td>{usd(modeledUsd)}</td>
            <td>{usd(proxy)}</td>
          </tr>
          <tr>
            <th scope="row">API value / $1</th>
            <td>{multiplier(apiUsd / modeledUsd)}</td>
            <td>{multiplier(proxy > 0 ? apiUsd / proxy : null)}</td>
          </tr>
        </tbody>
      </table>
      <p>
        {unexplainedUsd === 0 ? (
          "No significant gap during checked proxy activity."
        ) : appliedUsd > 0 ? (
          <>
            Developer totals exclude <b>{usd(appliedUsd)}</b> of the <b>{usd(unexplainedUsd)}</b> gap during proxy
            activity.
          </>
        ) : (
          <>
            Preview only. Developer totals still include <b>{usd(unexplainedUsd)}</b> of unexplained usage.
          </>
        )}
      </p>
    </>
  );
}

export function CodexAttribution({ board, expanded = false }: { board: Board; expanded?: boolean }) {
  const report = board.codexAttribution;
  const card = useRef<HTMLDetailsElement>(null);
  const available = !!report && board.costMode === "subscription" && report.observedUsd > 0;
  useEffect(() => {
    if (!expanded || !available) return;
    card.current?.querySelector("summary")?.focus({ preventScroll: true });
    card.current?.scrollIntoView({ block: "start" });
  }, [expanded, available]);
  if (!available) {
    return expanded ? (
      <p className="panel sp-empty">
        No priced Codex quota changes for these filters. Try a longer range or include Codex.
      </p>
    ) : null;
  }
  const { observedUsd, modeledUsd, unexplainedUsd, idleUsd, pendingUsd, checkedPoints, appliedPoints } = report;
  const proxy = modeledUsd - unexplainedUsd;
  const gap = unexplainedUsd + idleUsd;
  const unchecked = Math.max(0, observedUsd - modeledUsd - idleUsd);
  const status = !checkedPoints
    ? idleUsd === observedUsd
      ? "No requests"
      : "Collecting data"
    : !appliedPoints
      ? "Preview"
      : appliedPoints < checkedPoints
        ? "Partly applied"
        : "Applied";
  return (
    <details
      ref={card}
      className="ca"
      data-provider="codex"
      open={expanded}
      onToggle={(event) => {
        if (expanded && !event.currentTarget.open) navigate(hrefFor({ spending: "providers" }));
      }}
    >
      <summary>
        <span className="ca-heading">
          Codex quota <span>{status}</span>
        </span>
        <span className="ca-meter" aria-hidden="true">
          <i style={{ width: width(proxy, observedUsd) }} />
          <i style={{ width: width(gap, observedUsd) }} />
        </span>
        <span className="ca-facts">
          {modeledUsd > 0 && (
            <span className="ca-proxy">
              <i />
              Proxy estimate <b>{usd(proxy)}</b>
            </span>
          )}
          {(modeledUsd > 0 || gap > 0) && (
            <span className="ca-gap">
              <i />
              Unexplained <b>{usd(gap)}</b>
            </span>
          )}
          {unchecked > 0.000001 && (
            <span>
              <i />
              Unchecked <b>{usd(unchecked)}</b>
            </span>
          )}
        </span>
        <Icon name="chevron" />
      </summary>
      <div className="ca-body">
        <div>
          <h3>
            Impact on spend{" "}
            <span>
              {usd(observedUsd)} metered · {rangeInfo(board.range).label}
            </span>
          </h3>
          {observedUsd > idleUsd && <Impact report={report} />}
          {idleUsd > 0 && (
            <p>
              <b>{usd(idleUsd)}</b> had no proxy requests and is already outside developer totals.
            </p>
          )}
          {pendingUsd > 0 && <p>{usd(pendingUsd)} of unchecked spend is waiting for more readings.</p>}
        </div>
        {report.periods.length > 0 && <Gaps report={report} timezone={board.timezone} />}
      </div>
      <div className="ca-note">
        <details className="sp-notes">
          <summary>How Codex estimates work</summary>
          <p>
            One point is 1% of an account’s weekly quota. Slopboard learns from at least 12 comparable changes on the
            same account, plan and model. It uses the speed CLIProxy forwarded and groups at least five points to smooth
            out reporting delays.
          </p>
          <p>
            Only checked requests enter the comparison. Slopboard keeps the original charges when prices or speeds are
            missing, the rate is unstable or a reset cuts a group short. Steady use outside the proxy can blend into the
            learned rate.
          </p>
          <p>
            Applied estimates split charges by speed and leave significant gaps out of developer spend and API value per
            dollar. The account meter and holder bills stay unchanged. This report groups changes by when the meter
            moved.
          </p>
        </details>
        {board.models.some((model) => model.codexSpeeds.length > 0) && (
          <a href={hrefFor({ view: "usage", usage: "models", providers: ["codex"] })} onClick={go}>
            Codex speeds <Icon name="open" />
          </a>
        )}
      </div>
    </details>
  );
}
