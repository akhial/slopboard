import { useState } from "react";
import type { Board, BurnSprintAlert, SubscriptionReminder } from "../shared/api.ts";
import { Icon } from "./art.tsx";
import { providerLabel } from "./data.ts";
import { clockFor, compact, dayLabel, duration, usd, type Clock } from "./format.ts";

const storageKey = "slopboard.dismissedReminders";
const actions = { cancel: "Cancel renewal", resubscribe: "Resubscribe", uncancel: "Keep active" };
type Filter = "all" | "reminders" | "burn";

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
  const [filter, setFilter] = useState<Filter>("all");
  const reminders = board?.reminders ?? [];
  const sprints = board?.burnSprints ?? [];
  const visible = reminders.filter((r) => !dismissed.has(r.id));
  const due = visible.filter((r) => r.urgency === "now").length + sprints.filter((s) => s.activeNow).length;
  const canFilter = visible.length > 0 && sprints.length > 0;

  function save(next: Set<string>) {
    setDismissed(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify([...next]));
    } catch {
      // Dismissals still work in memory.
    }
  }

  return {
    urgent: due > 0,
    due,
    total: visible.length + sprints.length,
    canFilter,
    filter: canFilter ? filter : "all",
    setFilter,
    visible,
    hidden: reminders.length - visible.length,
    dismiss: (id: string) => save(new Set(dismissed).add(id)),
    restore() {
      const next = new Set(dismissed);
      for (const r of reminders) next.delete(r.id);
      save(next);
      setFilter("all");
    },
  };
}

export type QuotaPlanState = ReturnType<typeof useQuotaPlan>;

export function ScheduleLink({ plan }: { plan: QuotaPlanState }) {
  if (!plan.total && !plan.hidden) return null;
  return (
    <a className="u-schedule-link" href="#quota-schedule" onClick={() => plan.setFilter("all")}>
      {plan.urgent && <i className="quota-dot" />}
      {plan.urgent ? `${plan.due} due now` : "View schedule"}
      <Icon name="down" />
    </a>
  );
}

function Account({ provider, account }: { provider: string; account: string }) {
  return (
    <span className="u-plan-account u-caption" data-provider={provider}>
      <i className="provider-dot" />
      {providerLabel(provider)} · <bdi>{account}</bdi>
    </span>
  );
}

function Reminder({ reminder: r, plan }: { reminder: SubscriptionReminder; plan: QuotaPlanState }) {
  const today = r.urgency === "now";
  // A hold can extend past the current cycle, so its date may differ from endsDate.
  const [instruction, ...context] = r.detail
    .replaceAll(/\b\d{4}-\d{2}-\d{2}\b/g, (date) => dayLabel(date, false))
    .replace("Resubscribe & cancel for", "Turn off renewal · Ends")
    .replace("uncancel now → hold to", "Keep until")
    .replace("uncancel now → keep active", "Undo cancellation")
    .replace("2-mo bridge ->", "Two-month bridge to")
    .split(" · ");
  return (
    <li className="u-plan-row" data-now={today}>
      <time className="u-plan-date" dateTime={r.dueDate} title={`${dayLabel(r.dueDate)} UTC`}>
        <span>{today ? "Today" : clockFor("UTC").weekday(r.dueDate)}</span>
        {dayLabel(r.dueDate, false)}
      </time>
      <span className="u-plan-marker">
        <Icon name="bell" />
      </span>
      <div className="u-plan-task">
        <h3>{actions[r.action]}</h3>
        <Account {...r} />
        {r.timingHint && <span className="u-plan-hint">{r.timingHint}</span>}
      </div>
      <div className="u-plan-instruction">
        <strong>{instruction}</strong>
        {context.length > 0 && <span className="u-caption">{context.join(" · ")}</span>}
      </div>
      <button
        className="u-dismiss"
        aria-label={`Dismiss reminder: ${r.title}, ${r.dueDate}`}
        title="Dismiss this reminder on this device"
        onClick={() => plan.dismiss(r.id)}
      >
        <Icon name="check" /> Dismiss
      </button>
    </li>
  );
}

function BurnTarget({ sprint: s }: { sprint: BurnSprintAlert }) {
  // Only compare like units. A partial token estimate still has a quota breakdown.
  const { requiredTokens, backlogTokens } = s;
  const tokens = requiredTokens !== null && backlogTokens !== null;
  const total = tokens ? requiredTokens : s.quotaPct;
  const backlog = tokens ? backlogTokens : s.backlogPct;
  const normal = Math.max(0, total - backlog);
  const format = (n: number) => (tokens ? compact(n) : `${n}%`);
  return (
    <span className="u-burn-target" data-risk={s.severity}>
      <span>
        <strong>{requiredTokens !== null ? `${compact(requiredTokens)} tokens` : `${s.quotaPct}% of quota`}</strong>
        <span className="u-burn-risk">{usd(s.atRiskUsd)} at risk</span>
      </span>
      <span className="u-burn-track" aria-hidden="true">
        <i style={{ flexGrow: normal }} />
        <i style={{ flexGrow: backlog }} />
      </span>
      <span className="u-caption">
        <span>{format(normal)} normal</span>
        <b>+{format(backlog)} backlog</b>
      </span>
    </span>
  );
}

function Sprint({ sprint: s, clock }: { sprint: BurnSprintAlert; clock: Clock }) {
  const start = clock.date(s.startAt);
  const end = clock.date(s.endAt);
  const times = `${clock.time(s.startAt)} – ${start !== end ? end + " " : ""}${clock.time(s.endAt)}`;
  const seconds = (Date.parse(s.endAt) - Date.parse(s.startAt)) / 1000;
  const rate = `${s.requiredPctPerHour}%/h`;
  return (
    <li className="u-burn" data-now={s.activeNow}>
      <details>
        <summary className="u-plan-row">
          <time className="u-plan-date" dateTime={s.startAt}>
            <span>{s.activeNow ? "Active now" : clock.weekday(s.startAt)}</span>
            {clock.dayOfMonth(s.startAt)} {clock.month(s.startAt)}
          </time>
          <span className="u-plan-marker">
            <Icon name="flame" />
          </span>
          <span className="u-plan-task">
            <strong>
              {!s.activeNow && <span className="sr-only">Upcoming · </span>}
              Burn before {s.kind === "expiry-cliff" ? "expiry" : "reset"}
            </strong>
            <Account {...s} />
            <span className="u-caption u-burn-time">
              <Icon name="time" /> {times} · {duration(seconds)}
              {s.activeNow && " left"}
            </span>
          </span>
          <BurnTarget sprint={s} />
          <span className="u-burn-rate">
            <b>{s.requiredTokensPerHour !== null ? compact(s.requiredTokensPerHour) + "/h" : rate}</b>
            <span className="u-caption">{s.paceMultiplier}× normal</span>
          </span>
          <Icon name="chevron" />
        </summary>
        <dl className="u-burn-details u-caption">
          <div>
            <dt>{s.severity === "high" ? "High" : "Medium"} risk · {clock.timezone}</dt>
            <dd>{start} {times}</dd>
          </div>
          <div>
            <dt>Normal pace</dt>
            <dd>{s.normalPctPerHour}%/h</dd>
          </div>
          <div>
            <dt>Target pace</dt>
            <dd>{rate}</dd>
          </div>
          <div>
            <dt>Backlog</dt>
            <dd>+{s.backlogPct}%</dd>
          </div>
        </dl>
      </details>
      {s.cutoffHint && <p className="u-plan-hint">{s.cutoffHint}</p>}
    </li>
  );
}

function scheduledAt(event: SubscriptionReminder | BurnSprintAlert) {
  // Reminders are UTC calendar dates. Burn windows have an exact start time.
  return Date.parse("dueDate" in event ? event.dueDate : event.startAt);
}

export function QuotaPlan({ board, plan }: { board: Board; plan: QuotaPlanState }) {
  if (!plan.total && !plan.hidden) return null;
  const clock = clockFor(board.timezone);
  const events = [
    ...(plan.filter === "burn" ? [] : plan.visible),
    ...(plan.filter === "reminders" ? [] : board.burnSprints),
  ].sort((a, b) => scheduledAt(a) - scheduledAt(b));

  return (
    <section className="u-plan" id="quota-schedule" tabIndex={-1} aria-label="Quota schedule">
      <div className="u-heading">
        <h2>Quota schedule</h2>
        <span className="u-caption">Next 30 days · {clock.timezone}</span>
        {plan.hidden > 0 && (
          <button className="u-restore u-caption" onClick={plan.restore}>
            <Icon name="refresh" /> Restore dismissed ({plan.hidden})
          </button>
        )}
        {plan.canFilter && (
          <div className="u-mode" role="group" aria-label="Filter schedule">
            <button aria-pressed={plan.filter === "all"} onClick={() => plan.setFilter("all")}>
              All <span>{plan.total}</span>
            </button>
            <button aria-pressed={plan.filter === "reminders"} onClick={() => plan.setFilter("reminders")}>
              Reminders <span>{plan.visible.length}</span>
            </button>
            <button aria-pressed={plan.filter === "burn"} onClick={() => plan.setFilter("burn")}>
              Token burn <span>{board.burnSprints.length}</span>
            </button>
          </div>
        )}
      </div>
      {events.length ? (
        <ol className="panel">
          {events.map((event) =>
            "dueDate" in event ? (
              <Reminder key={event.id} reminder={event} plan={plan} />
            ) : (
              <Sprint key={`${event.provider}:${event.account}:${event.kind}:${event.endAt}`} sprint={event} clock={clock} />
            ),
          )}
        </ol>
      ) : (
        <p className="panel u-caption">All reminders dismissed.</p>
      )}
    </section>
  );
}
