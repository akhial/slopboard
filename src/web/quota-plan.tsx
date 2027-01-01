import { useState } from "react";
import {
  type AdminCancelSubscriptionResult,
  type Board,
  type BurnSprintAlert,
  formatUsageMultiplier,
  type SubscriptionReminder,
} from "../shared/api.ts";
import { adminRequest, errorText } from "./admin.ts";
import { Icon } from "./art.tsx";
import { providerLabel } from "./data.ts";
import { type Clock, clockFor, compact, dayLabel, duration, usd } from "./format.ts";

const actions = { cancel: "Cancel renewal", resubscribe: "Resubscribe", uncancel: "Keep active" };
type Filter = "all" | "reminders" | "burn";

export function useQuotaPlan(board: Board | null) {
  const [filter, setFilter] = useState<Filter>("all");
  const reminders = board?.reminders ?? [];
  const sprints = board?.burnSprints ?? [];
  const due = reminders.filter((r) => r.urgency === "now").length + sprints.filter((s) => s.activeNow).length;
  const canFilter = reminders.length > 0 && sprints.length > 0;

  return {
    urgent: due > 0,
    due,
    total: reminders.length + sprints.length,
    canFilter,
    filter: canFilter ? filter : "all",
    setFilter,
    reminders,
  };
}

export type QuotaPlanState = ReturnType<typeof useQuotaPlan>;

export function ScheduleLink({ plan }: { plan: QuotaPlanState }) {
  if (!plan.total) return null;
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

export interface QuotaPlanProps {
  board: Board;
  plan: QuotaPlanState;
  isAdmin?: boolean;
  onRefresh?: () => void;
}

interface ReminderProps {
  reminder: SubscriptionReminder;
  onSaved?: (warning: string | null) => void;
}

function ReminderAction({ reminder, onSaved }: Required<ReminderProps>) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelled = reminder.action === "cancel";

  async function save() {
    setPending(true);
    setError(null);
    try {
      const result = await adminRequest<AdminCancelSubscriptionResult>("/subscriptions/cancel", "POST", {
        provider: reminder.provider,
        source: reminder.account,
        cancelled,
        expectedEndsDate: cancelled && reminder.endsDate ? reminder.endsDate : undefined,
      });
      onSaved(result.proxyError ? `Saved ${reminder.account}. Proxy sync failed. ${result.proxyError}` : null);
    } catch (error) {
      setError(errorText(error));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="u-plan-action">
      <button type="button" disabled={pending} onClick={save}>
        <Icon name={cancelled ? "check" : "back"} />
        {pending ? "Saving…" : cancelled ? "Mark cancelled" : "Undo cancellation"}
      </button>
      {error && <span role="alert">{error}</span>}
    </div>
  );
}

function Reminder({ reminder: r, onSaved }: ReminderProps) {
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
        {today && onSaved && (r.action === "cancel" || r.action === "uncancel") && (
          <ReminderAction reminder={r} onSaved={onSaved} />
        )}
      </div>
    </li>
  );
}

function BurnTarget({ sprint: s }: { sprint: BurnSprintAlert }) {
  // Only compare like units. A partial token estimate still has a quota breakdown.
  const { requiredTokens, backlogTokens, lostTokens } = s;
  const tokens = requiredTokens !== null && backlogTokens !== null && (s.lostPct === 0 || lostTokens !== null);
  const total = tokens ? requiredTokens : s.quotaPct;
  const backlog = tokens ? backlogTokens : s.backlogPct;
  const lost = tokens ? (lostTokens ?? 0) : s.lostPct;
  const burnable = Math.max(0, total - lost);
  const normal = Math.min(Math.max(0, total - backlog), burnable);
  const atRisk = Math.max(0, burnable - normal);
  const format = (n: number) => (tokens ? compact(n) : `${n}%`);
  const onPace = s.kind === "promo-end" && s.atRiskUsd === 0 && s.lostUsd === 0;
  return (
    <span className="u-burn-target">
      <span>
        <strong>
          {requiredTokens !== null ? (
            <>
              {compact(requiredTokens)} tokens
              {s.kind === "promo-end" && <small> ({s.quotaPct}%)</small>}
            </>
          ) : (
            `${s.quotaPct}% of ${s.kind === "promo-end" ? "pool" : "quota"}`
          )}
        </strong>
        <span className="u-burn-amounts">
          {onPace ? (
            <span className="u-burn-ok">On pace</span>
          ) : (
            (s.lostUsd === 0 || s.atRiskUsd > 0) && <span className="u-burn-risk">{usd(s.atRiskUsd)} at risk</span>
          )}
          {s.lostUsd > 0 && <span className="u-burn-lost">{usd(s.lostUsd)} lost</span>}
        </span>
      </span>
      <span className="u-burn-track" aria-hidden="true">
        {normal > 0 && <i className="u-burn-seg-normal" style={{ flexGrow: normal }} />}
        {atRisk > 0 && <i className="u-burn-seg-risk" style={{ flexGrow: atRisk }} />}
        {lost > 0 && <i className="u-burn-seg-lost" style={{ flexGrow: lost }} />}
      </span>
      <span className="u-caption">
        <span>{format(normal)} normal</span>
        <span className="u-burn-amounts">
          {atRisk > 0 && <b className="u-burn-risk">+{format(atRisk)} at risk</b>}
          {lost > 0 && <b className="u-burn-lost">{format(lost)} lost</b>}
        </span>
      </span>
    </span>
  );
}

function sprintHeading(s: BurnSprintAlert): string {
  if (s.kind === "expiry-cliff") return "Burn before expiry";
  if (s.kind === "promo-end") {
    return s.promoMultiplier !== null
      ? `Burn before ${formatUsageMultiplier(s.promoMultiplier)} promo ends`
      : "Burn before promo ends";
  }
  return "Burn before reset";
}

function Sprint({ sprint: s, clock }: { sprint: BurnSprintAlert; clock: Clock }) {
  const start = clock.date(s.startAt);
  const end = clock.date(s.endAt);
  const times = `${clock.time(s.startAt)} – ${start !== end ? end + " " : ""}${clock.time(s.endAt)}`;
  const seconds = (Date.parse(s.endAt) - Date.parse(s.startAt)) / 1000;
  return (
    <li className="u-burn" data-now={s.activeNow} data-kind={s.kind}>
      <div className="u-plan-row">
        <time className="u-plan-date" dateTime={s.startAt} title={start}>
          <span>{s.activeNow ? "Active now" : clock.weekday(s.startAt)}</span>
          {clock.dayOfMonth(s.startAt)} {clock.month(s.startAt)}
        </time>
        <span className="u-plan-marker">
          <Icon name="flame" />
        </span>
        <span className="u-plan-task">
          <strong>
            {!s.activeNow && <span className="sr-only">Upcoming · </span>}
            {sprintHeading(s)}
          </strong>
          <Account {...s} />
          <span className="u-caption u-burn-time">
            <Icon name="time" /> {times} · {duration(seconds)}
            {s.activeNow && " left"}
          </span>
        </span>
        <BurnTarget sprint={s} />
        <span className="u-burn-rate">
          <span className="sr-only">Target pace</span>
          <b>{s.requiredPctPerHour}%/h</b>
          <span className="u-caption">
            {s.normalPctPerHour > 0 ? `${s.paceMultiplier}× normal` : "No burn last hour"}
          </span>
          {s.sessionCapPctPerHour !== null && (
            <span className={s.lostPct > 0 ? "u-caption u-burn-lost" : "u-caption"}>
              5h cap {s.sessionCapPctPerHour}%/h
            </span>
          )}
        </span>
      </div>
      {s.cutoffHint && <p className="u-plan-hint">{s.cutoffHint}</p>}
    </li>
  );
}

function scheduledAt(event: SubscriptionReminder | BurnSprintAlert) {
  // Reminders are UTC calendar dates. Burn windows have an exact start time.
  return Date.parse("dueDate" in event ? event.dueDate : event.startAt);
}

export function QuotaPlan({ board, plan, isAdmin, onRefresh }: QuotaPlanProps) {
  // A successful change can remove the reminder, including the last one.
  const [warning, setWarning] = useState<string | null>(null);
  const onSaved = (message: string | null) => {
    setWarning(message);
    onRefresh?.();
  };
  const notice =
    isAdmin && warning ? (
      <div role="alert" className="alert">
        <p>{warning}</p>
        <button type="button" className="round-btn" onClick={() => setWarning(null)} aria-label="Dismiss warning">
          <Icon name="close" />
        </button>
      </div>
    ) : null;
  if (!plan.total) return notice;
  const clock = clockFor(board.timezone);
  const events = [
    ...(plan.filter === "burn" ? [] : plan.reminders),
    ...(plan.filter === "reminders" ? [] : board.burnSprints),
  ].sort((a, b) => scheduledAt(a) - scheduledAt(b));

  return (
    <section className="u-plan" id="quota-schedule" tabIndex={-1} aria-label="Quota schedule">
      <div className="u-heading">
        <h2>Quota schedule</h2>
        <span className="u-caption">Next 30 days · {clock.timezone}</span>
        {plan.canFilter && (
          <div className="u-mode" role="group" aria-label="Filter schedule">
            <button type="button" aria-pressed={plan.filter === "all"} onClick={() => plan.setFilter("all")}>
              All <span>{plan.total}</span>
            </button>
            <button
              type="button"
              aria-pressed={plan.filter === "reminders"}
              onClick={() => plan.setFilter("reminders")}
            >
              Reminders <span>{plan.reminders.length}</span>
            </button>
            <button type="button" aria-pressed={plan.filter === "burn"} onClick={() => plan.setFilter("burn")}>
              Token burn <span>{board.burnSprints.length}</span>
            </button>
          </div>
        )}
      </div>
      {notice}
      <ol className="panel">
        {events.map((event) =>
          "dueDate" in event ? (
            <Reminder key={event.id} reminder={event} onSaved={isAdmin ? onSaved : undefined} />
          ) : (
            <Sprint
              key={`${event.provider}:${event.account}:${event.kind}:${event.endAt}`}
              sprint={event}
              clock={clock}
            />
          ),
        )}
      </ol>
    </section>
  );
}
