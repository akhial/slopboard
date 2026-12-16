import { useState } from "react";
import type { AdminCancelSubscriptionResult, AdminSubscription, AdminSyncSubscriptionsResult } from "../shared/api.ts";
import { adminRequest } from "./admin.ts";
import { Icon } from "./art.tsx";
import { dayLabel } from "./format.ts";
import { field, Provider, type Save, submit } from "./settings-controls.tsx";

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format;

export function Subscriptions({ subscriptions, save }: { subscriptions: AdminSubscription[]; save: Save }) {
  const groups = Map.groupBy(subscriptions, (sub) => sub.provider);
  const sync = () =>
    save(async () => {
      const result = await adminRequest<AdminSyncSubscriptionsResult>("/subscriptions/sync", "POST");
      return [
        result.synced ? "Quota synced" : "Costs recomputed without a quota sync",
        `${result.accounts} accounts`,
        `${result.samplesStored} samples stored`,
        `${result.eventsUpdated} events updated`,
        `${result.endDatesUpdated} end dates updated`,
        ...result.errors,
      ].join(" · ");
    });
  return (
    <>
      <div className="settings-line">
        <h2>
          Subscriptions <small>({subscriptions.length})</small>
        </h2>
        <button type="button" className="btn" onClick={sync}>
          <Icon name="refresh" /> Sync quota &amp; recompute
        </button>
      </div>
      <p>Mark renewal changes here after making them with the provider.</p>
      {!groups.size && <p className="panel">No subscription accounts found.</p>}
      {Array.from(groups, ([provider, accounts]) => (
        <section className="panel" key={provider}>
          <h2>
            <Provider id={provider} />
          </h2>
          <ul>
            {accounts.map((sub) => (
              <Account key={sub.source} sub={sub} save={save} />
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

function localTime(iso: string) {
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function Account({ sub, save }: { sub: AdminSubscription; save: Save }) {
  const [editing, setEditing] = useState(false);
  const { provider, source, currentCycle, cancelledAt, endsAt, ignored, billingDay, monthlyCostUsd } = sub;
  const account = { provider, source };
  const lapsed = endsAt && Date.parse(endsAt) <= Date.now();
  const status = ignored ? "Ignored" : lapsed ? "Lapsed" : cancelledAt ? "Cancelling" : "Active";

  const cancel = (cancelled: boolean, timestamp?: string) =>
    save(async () => {
      const result = await adminRequest<AdminCancelSubscriptionResult>("/subscriptions/cancel", "POST", {
        ...account,
        cancelled,
        cancelledAt: timestamp ? new Date(timestamp).toISOString() : undefined,
      });
      setEditing(false);
      const message = cancelled ? `Marked ${source} cancelled.` : `Undid cancellation for ${source}.`;
      return result.proxyError ? message + " Proxy sync failed. " + result.proxyError : message;
    });

  const edit = submit((data) =>
    save(async () => {
      // The API exposes effective values, including inferred prices and days.
      // Only send changes so editing a note doesn't permanently pin those values.
      const changes: Record<string, number | string> = {};
      for (const key of ["plan", "note", "monthlyCostUsd", "billingDay"] as const) {
        const value = field(data, key);
        if (!value || value === String(sub[key] ?? "")) continue;
        changes[key] = key === "plan" || key === "note" ? value : Number(value);
      }
      if (!Object.keys(changes).length) throw new Error("Enter a new value, or reset the account to defaults.");
      await adminRequest("/subscriptions", "PUT", { ...account, ...changes });
      setEditing(false);
      return `Saved ${source}.`;
    }),
  );

  return (
    <li className="settings-row">
      <div className="settings-line">
        <div className="settings-summary">
          <div className="settings-actions">
            <h3>
              <bdi>{source}</bdi>
            </h3>
            <span className="settings-pill" data-status={status.toLowerCase()}>
              {status}
            </span>
            {endsAt && (
              <small>
                {lapsed ? "Ended" : "Ends"} {endsAt.slice(0, 10)} UTC
              </small>
            )}
          </div>
          <span>
            {sub.plan || "No plan"} · {monthlyCostUsd === null ? "Unpriced" : dollars(monthlyCostUsd) + "/mo"}
            {" · "}
            {billingDay
              ? `Bills on day ${billingDay}${sub.billingDayInferred ? " (inferred)" : ""}`
              : "Billing day unknown"}
          </span>
          {currentCycle && (
            <small>
              {dayLabel(currentCycle.startDate, false)} – {dayLabel(currentCycle.endDate, false)} ·{" "}
              {currentCycle.resets} resets
              {currentCycle.costPerReset !== null && ` · ${dollars(currentCycle.costPerReset)}/reset`}
            </small>
          )}
          {sub.note && <p>{sub.note}</p>}
        </div>
        <div className="settings-actions">
          <button type="button" onClick={() => cancel(!cancelledAt)}>
            {cancelledAt ? "Uncancel" : "Cancel"}
          </button>
          <button
            type="button"
            onClick={() =>
              save(async () => {
                await adminRequest("/subscriptions/ignore", "POST", { ...account, ignored: !ignored });
                return ignored ? `Included ${source}.` : `Ignored ${source}.`;
              })
            }
          >
            {ignored ? "Unignore" : "Ignore"}
          </button>
          <button type="button" aria-expanded={editing} onClick={() => setEditing(!editing)}>
            {editing ? "Close" : "Edit"}
          </button>
        </div>
      </div>
      {editing && (
        <div className="settings-editor">
          <form onSubmit={edit}>
            <div className="settings-fields">
              <label>
                Monthly cost (USD)
                <input
                  type="number"
                  name="monthlyCostUsd"
                  min="0"
                  step="any"
                  inputMode="decimal"
                  defaultValue={monthlyCostUsd ?? ""}
                />
              </label>
              <label>
                Billing day
                <input
                  type="number"
                  name="billingDay"
                  min="1"
                  max="31"
                  inputMode="numeric"
                  defaultValue={billingDay ?? ""}
                />
              </label>
              <label>
                Plan
                <input name="plan" defaultValue={sub.plan ?? ""} />
              </label>
              <label>
                Note
                <input name="note" defaultValue={sub.note ?? ""} />
              </label>
            </div>
            <small>Blank fields keep their previous values.</small>
            <div className="settings-actions">
              <button type="submit" className="btn">
                Save changes
              </button>
              {sub.configured && (
                <button
                  type="button"
                  className="danger"
                  onClick={() => {
                    if (
                      window.confirm(
                        `Reset ${source} to defaults? This removes its overrides, note and cancellation record.`,
                      )
                    ) {
                      void save(async () => {
                        await adminRequest("/subscriptions", "DELETE", account);
                        setEditing(false);
                        return `Reset ${source} to defaults.`;
                      });
                    }
                  }}
                >
                  Reset to defaults
                </button>
              )}
            </div>
          </form>
          <form
            className="settings-fields"
            onSubmit={submit((data) => {
              const time = field(data, "time");
              if (time) void cancel(true, time);
            })}
          >
            <label>
              Cancellation time (local)
              <input
                type="datetime-local"
                name="time"
                required
                defaultValue={cancelledAt ? localTime(cancelledAt) : ""}
              />
            </label>
            <button type="submit">{cancelledAt ? "Update cancellation time" : "Mark cancelled at this time"}</button>
          </form>
        </div>
      )}
    </li>
  );
}
