import { useState } from "react";
import type { Board, BurnSprintAlert } from "../shared/api.ts";
import { Icon } from "./art.tsx";
import { providerLabel } from "./data.ts";
import { clockFor, compact, dayLabel, usd, type Clock } from "./format.ts";

const storageKey = "slopboard.dismissedReminders";
const actions = { cancel: "Cancel", resubscribe: "Resubscribe", uncancel: "Keep active" };

function readDismissed(): Set<string> {
  try {
    const ids = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    if (Array.isArray(ids) && ids.every((id) => typeof id === "string")) return new Set(ids);
  } catch {
    // Storage can be blocked or contain an invalid preference.
  }
  return new Set();
}

export function useQuotaPlan(board: Board | null) {
  const [dismissed, setDismissed] = useState(readDismissed);
  const reminders = board?.reminders ?? [];
  const visible = reminders.filter((r) => !dismissed.has(r.id));
  const urgent = visible.some((r) => r.urgency === "now") || !!board?.burnSprints.some((s) => s.activeNow);

  function save(next: Set<string>) {
    setDismissed(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify([...next]));
    } catch {
      // Dismissals still work in memory.
    }
  }

  return {
    urgent,
    visible,
    hidden: reminders.length - visible.length,
    dismiss: (id: string) => save(new Set(dismissed).add(id)),
    restore() {
      const next = new Set(dismissed);
      for (const r of reminders) next.delete(r.id);
      save(next);
    },
  };
}

export type QuotaPlanState = ReturnType<typeof useQuotaPlan>;

function Sprint({ sprint: s, clock }: { sprint: BurnSprintAlert; clock: Clock }) {
  const start = clock.date(s.startAt);
  const end = clock.date(s.endAt);
  const rate = `${s.requiredPctPerHour}%/h`;
  const { requiredTokens } = s;
  const tokens = requiredTokens !== null;
  return (
    <li className="u-plan-row">
      <div className="u-plan-line">
        <span className="u-plan-tag" data-urgent={s.activeNow}>{s.activeNow ? "Active now" : "Upcoming"}</span>
        <span className="u-caption">{s.severity === "high" ? "High" : "Medium"} risk · {s.kind === "expiry-cliff" ? "Expiry" : "Reset"}</span>
      </div>
      <div className="u-plan-line">
        <strong>{s.account}</strong>
        <span className="u-caption">{providerLabel(s.provider)}</span>
      </div>
      <p className="u-caption">
        {start} {clock.time(s.startAt)} – {start !== end && end + " "}{clock.time(s.endAt)}
      </p>
      <div className="u-plan-line u-plan-target">
        <b>{tokens ? compact(requiredTokens) + " tokens" : rate}</b>
        {tokens && s.requiredTokensPerHour !== null && <strong>{compact(s.requiredTokensPerHour)}/h</strong>}
        {tokens && s.backlogTokens !== null && <span>+{compact(s.backlogTokens)} backlog</span>}
      </div>
      <p className="u-caption">
        {tokens && rate + " · "}{s.paceMultiplier}× normal · +{s.backlogPct}% backlog · <strong>{usd(s.atRiskUsd)} at risk</strong>
      </p>
      {s.cutoffHint && <p className="u-caption">{s.cutoffHint}</p>}
    </li>
  );
}

export function QuotaPlan({ board, plan }: { board: Board; plan: QuotaPlanState }) {
  if (!board.reminders.length && !board.burnSprints.length) return null;
  const clock = clockFor(board.timezone);
  return (
    <div className="u-plan">
      {board.reminders.length > 0 && (
        <section className="panel">
          <div className="u-heading">
            <h2>Reminders</h2>
            {plan.hidden > 0 && <button className="u-caption" onClick={plan.restore}>Restore dismissed ({plan.hidden})</button>}
          </div>
          <ul>
            {plan.visible.map((r) => (
              <li className="u-plan-row u-reminder" key={r.id}>
                <div className="u-plan-line">
                  <span className="u-plan-tag" data-urgent={r.urgency === "now"}>{actions[r.action]}</span>
                  <time dateTime={r.dueDate}>{r.urgency === "now" ? "Today" : dayLabel(r.dueDate)}</time>
                  {r.timingHint && <span className="u-caption">{r.timingHint}</span>}
                </div>
                <div className="u-plan-line">
                  <strong>{r.account}</strong>
                  <span className="u-caption">{providerLabel(r.provider)}</span>
                </div>
                <p className="u-caption">{r.endsDate ? r.detail.replace(r.endsDate, dayLabel(r.endsDate, false)) : r.detail}</p>
                <button className="u-dismiss" title="Dismiss reminder" aria-label={`Dismiss reminder: ${r.title}, ${r.dueDate}`} onClick={() => plan.dismiss(r.id)}>
                  <Icon name="check" />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {board.burnSprints.length > 0 && (
        <section className="panel">
          <div className="u-heading">
            <h2>Required token burn</h2>
            <span className="u-caption">{clock.timezone}</span>
          </div>
          <ul>
            {board.burnSprints.map((s) => (
              <Sprint key={`${s.provider}:${s.account}:${s.kind}:${s.endAt}`} sprint={s} clock={clock} />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
