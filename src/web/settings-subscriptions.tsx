import { useState } from "react";
import {
  type AdminCancelSubscriptionResult,
  type AdminSubscription,
  type AdminSyncSubscriptionsResult,
  canUncancel,
} from "../shared/api.ts";
import { adminRequest } from "./admin.ts";
import { Icon } from "./art.tsx";
import { providerLabel } from "./data.ts";
import { dayLabel } from "./format.ts";
import { field, Provider, type Save, SettingsRow, SettingsSelect, submit } from "./settings-controls.tsx";

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format;

function isLapsed(endsAt: string | null) {
  return endsAt !== null && Date.parse(endsAt) <= Date.now();
}

function statusOf({ ignored, endsAt, cancelledAt }: AdminSubscription) {
  if (ignored) return "Ignored";
  if (isLapsed(endsAt)) return "Lapsed";
  return cancelledAt ? "Cancelling" : "Active";
}

export function Subscriptions({
  subscriptions,
  providers,
  save,
}: {
  subscriptions: AdminSubscription[];
  providers: string[];
  save: Save;
}) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [adding, setAdding] = useState(false);
  const search = query.trim().toLowerCase();
  const matches = subscriptions.filter(
    (sub) =>
      (!status || statusOf(sub) === status) &&
      (!search ||
        [sub.source, providerLabel(sub.provider), sub.plan].some((value) => value?.toLowerCase().includes(search))),
  );
  const groups = Map.groupBy(matches, (sub) => sub.provider);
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
      <div className="settings-section">
        <div className="settings-line">
          <h2>
            Subscriptions <span className="settings-count">{subscriptions.length}</span>
          </h2>
          <div className="settings-actions">
            <button type="button" aria-expanded={adding} onClick={() => setAdding(!adding)}>
              <Icon name={adding ? "close" : "plus"} /> {adding ? "Close" : "Add subscription"}
            </button>
            <button type="button" className="btn" onClick={sync} aria-label="Sync quota & recompute">
              <Icon name="refresh" />{" "}
              <span>
                Sync quota<span className="sync-label"> &amp; recompute</span>
              </span>
            </button>
          </div>
        </div>
        <p>Change renewals with your provider first.</p>
        {subscriptions.length > 0 && (
          <div className="subscription-filter">
            <label>
              <Icon name="search" />
              <input
                type="search"
                name="search"
                placeholder="Search"
                aria-label="Find an account"
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
              />
            </label>
            <SettingsSelect
              name="status"
              aria-label="Subscription status"
              value={status}
              onChange={(event) => setStatus(event.currentTarget.value)}
            >
              <option value="">All statuses</option>
              {["Active", "Cancelling", "Lapsed", "Ignored"].map((name) => (
                <option key={name}>{name}</option>
              ))}
            </SettingsSelect>
          </div>
        )}
      </div>
      {adding && (
        <AddSubscription
          providers={providers}
          subscriptions={subscriptions}
          save={save}
          onClose={() => setAdding(false)}
          onAdded={() => {
            setQuery("");
            setStatus("");
            setAdding(false);
          }}
        />
      )}
      {!groups.size && (
        <p className="panel" role="status">
          {subscriptions.length ? "No accounts match these filters." : "No subscription accounts found."}
        </p>
      )}
      {Array.from(groups, ([provider, accounts]) => (
        <section className="panel settings-list" key={provider}>
          <h3>
            <Provider id={provider} />
            <span className="settings-count">{accounts.length}</span>
          </h3>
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

function AddSubscription({
  providers,
  subscriptions,
  save,
  onClose,
  onAdded,
}: {
  providers: string[];
  subscriptions: AdminSubscription[];
  save: Save;
  onClose: () => void;
  onAdded: () => void;
}) {
  const providerOptions = providers.length ? providers : ["claude", "codex", "antigravity"];
  const add = submit((data, form) =>
    save(async () => {
      const provider = field(data, "provider").toLowerCase();
      const source = field(data, "source");
      if (!provider || !source) throw new Error("Choose a provider and enter an account identifier.");
      if (subscriptions.some((sub) => sub.provider.toLowerCase() === provider && sub.source === source)) {
        throw new Error(`${source} already exists for ${providerLabel(provider)}. Edit it in the list below.`);
      }
      const payload: Record<string, string | number> = { provider, source };
      const costRaw = field(data, "monthlyCostUsd");
      if (costRaw) {
        const cost = Number(costRaw);
        if (!Number.isFinite(cost) || cost < 0) throw new Error("Monthly cost must be a non-negative number.");
        payload.monthlyCostUsd = cost;
      }
      const dayRaw = field(data, "billingDay");
      if (dayRaw) {
        const day = Number(dayRaw);
        if (!Number.isInteger(day) || day < 1 || day > 31) {
          throw new Error("Billing day must be a whole number between 1 and 31.");
        }
        payload.billingDay = day;
      }
      const plan = field(data, "plan");
      if (plan) payload.plan = plan;
      const note = field(data, "note");
      if (note) payload.note = note;
      const result = await adminRequest<{ proxyError?: string | null }>("/subscriptions", "PUT", payload);
      form.reset();
      onAdded();
      const message = `Added ${source} (${providerLabel(provider)}).`;
      return result.proxyError ? `${message} Proxy sync failed. ${result.proxyError}` : message;
    }),
  );

  return (
    <form className="panel subscription-add" onSubmit={add} aria-label="Add subscription">
      <h2>
        <Icon name="plus" /> Add subscription
      </h2>
      <div className="settings-fields">
        <label className="subscription-provider" htmlFor="sub-provider">
          Provider
          <SettingsSelect id="sub-provider" name="provider" required>
            {providerOptions.map((id) => (
              <option key={id} value={id}>
                {providerLabel(id)}
              </option>
            ))}
          </SettingsSelect>
        </label>
        <label className="subscription-account">
          Account
          <input
            name="source"
            required
            pattern=".*\S.*"
            placeholder="account@example.com"
            autoCapitalize="none"
            spellCheck={false}
          />
        </label>
        <label>
          Monthly cost (USD)
          <input type="number" name="monthlyCostUsd" min="0" step="any" inputMode="decimal" placeholder="200" />
        </label>
        <label>
          Billing day
          <input type="number" name="billingDay" min="1" max="31" inputMode="numeric" placeholder="1–31" />
        </label>
        <label className="subscription-plan">
          Plan (optional)
          <input name="plan" placeholder="max20, ultra, pro" />
        </label>
        <label className="subscription-note">
          Note (optional)
          <input name="note" placeholder="Optional note" />
        </label>
      </div>
      <div className="settings-actions">
        <button type="submit" className="btn">
          <Icon name="plus" /> Add subscription
        </button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
        <small>
          Leave cost blank to use the plan default price. Planner scheduling starts after the first quota sync.
        </small>
      </div>
    </form>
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
  const lapsed = isLapsed(endsAt);
  const status = statusOf(sub);
  // Antigravity cannot undo a pending cancellation, so it has no undo action.
  const locked = cancelledAt !== null && !lapsed && !canUncancel(provider);
  const billing = billingDay
    ? `Bills on day ${billingDay}${sub.billingDayInferred ? " (inferred)" : ""}`
    : "Billing day unknown";

  const cancel = (cancelled: boolean, timestamp?: string) =>
    save(async () => {
      const result = await adminRequest<AdminCancelSubscriptionResult>("/subscriptions/cancel", "POST", {
        ...account,
        cancelled,
        cancelledAt: timestamp ? new Date(timestamp).toISOString() : undefined,
      });
      setEditing(false);
      const message = cancelled
        ? `Marked ${source} cancelled.`
        : lapsed
          ? `Marked ${source} resubscribed.`
          : `Undid cancellation for ${source}.`;
      return result.proxyError ? `${message} Proxy sync failed. ${result.proxyError}` : message;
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
    <SettingsRow
      summary={
        <span className="subscription-overview">
          <bdi>{source}</bdi>
          <span className="subscription-cost">
            {monthlyCostUsd === null ? (
              "Unpriced"
            ) : (
              <>
                {dollars(monthlyCostUsd)}
                <small>/mo</small>
              </>
            )}
          </span>
          <span className="subscription-meta">
            <span className="settings-pill" data-status={status.toLowerCase()}>
              {status}
            </span>
            <span>{sub.plan || "No plan"}</span>
            <span>
              {endsAt ? (
                <>
                  {lapsed ? "Ended" : "Ends"}{" "}
                  <time dateTime={endsAt} title={`${endsAt.slice(0, 10)} UTC`}>
                    {dayLabel(endsAt.slice(0, 10), false)}
                  </time>
                </>
              ) : (
                billing
              )}
            </span>
          </span>
        </span>
      }
    >
      <div className="settings-summary">
        {endsAt && (
          <span>
            {lapsed ? "Ended" : "Ends"} {endsAt.slice(0, 10)} UTC · {billing}
          </span>
        )}
        {currentCycle && (
          <span>
            {dayLabel(currentCycle.startDate, false)} – {dayLabel(currentCycle.endDate, false)} · {currentCycle.resets}{" "}
            {currentCycle.resets === 1 ? "reset" : "resets"}
            {currentCycle.costPerReset !== null && ` · ${dollars(currentCycle.costPerReset)}/reset`}
          </span>
        )}
        {sub.note && <p>{sub.note}</p>}
      </div>
      <div className="settings-actions">
        {!locked && (
          <button type="button" onClick={() => cancel(!cancelledAt)}>
            {!cancelledAt ? "Mark cancelled" : lapsed ? "Mark resubscribed" : "Undo cancellation"}
          </button>
        )}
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
          <Icon name={editing ? "close" : "edit"} /> {editing ? "Close" : "Edit"}
        </button>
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
              {sub.configured && !locked && (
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
    </SettingsRow>
  );
}
