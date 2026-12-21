import { useEffect, useRef, useState } from "react";
import {
  type AdminCancelSubscriptionResult,
  type AdminPaymentCard,
  type AdminSubscription,
  type AdminSyncSubscriptionsResult,
  canUncancel,
} from "../shared/api.ts";
import { adminRequest, errorText } from "./admin.ts";
import { Icon } from "./art.tsx";
import { ClaudeUltraPictogram, UltraWordmark } from "./claude-ultra.tsx";
import { providerLabel } from "./data.ts";
import { dayLabel } from "./format.ts";
import { GoogleUltraBadge } from "./google-ultra.tsx";
import { PaymentCard, paymentCardBrandLabel, paymentCardChipLabel, paymentCardOptionLabel } from "./payment-cards.tsx";
import { compareProviders, PaymentCardsPanel } from "./settings-cards.tsx";
import { field, Provider, type Save, SettingsRow, SettingsSelect, submit } from "./settings-controls.tsx";

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format;

function isLapsed(endsAt: string | null) {
  return endsAt !== null && Date.parse(endsAt) <= Date.now();
}

function statusOf({ endsAt, cancelledAt }: AdminSubscription) {
  if (isLapsed(endsAt)) return "Lapsed";
  return cancelledAt ? "Cancelling" : "Active";
}

function planDisplayName(provider: string, plan: string | null) {
  if (!plan) return "No plan";
  const key = plan.trim().toLowerCase();
  if (provider.toLowerCase() === "claude" && key === "max20") return "Claude Ultra";
  if (provider.toLowerCase() === "antigravity" && key === "ultra") return "Google AI Ultra 20x";
  if (provider.toLowerCase() === "codex") {
    if (key === "promax") return "Pro 500";
    if (key === "prolite") return "Pro 100";
  }
  return plan;
}

function PlanLabel({ name }: { name: string }) {
  if (name === "Google AI Ultra 20x") {
    return (
      <span className="subscription-plan-name google-ai-plan">
        Google AI <GoogleUltraBadge /> 20x
      </span>
    );
  }
  if (name === "Claude Ultra") {
    return (
      <span className="subscription-plan-name claude-ultra-plan">
        <ClaudeUltraPictogram />
        <UltraWordmark />
      </span>
    );
  }
  return <span>{name}</span>;
}

export function Subscriptions({
  subscriptions,
  providers,
  paymentCards,
  save,
}: {
  subscriptions: AdminSubscription[];
  providers: string[];
  paymentCards: AdminPaymentCard[];
  save: Save;
}) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [adding, setAdding] = useState(false);
  const [cardFilter, setCardFilter] = useState("");
  const cardsById = new Map(paymentCards.map((c) => [c.id, c]));
  const effectiveCardFilter = cardFilter === "none" || cardsById.has(cardFilter) ? cardFilter : "";
  const search = query.trim().toLowerCase();

  const matches = subscriptions.filter((sub) => {
    const card = sub.paymentCardId ? (cardsById.get(sub.paymentCardId) ?? null) : null;
    if (status && statusOf(sub) !== status) return false;
    if (effectiveCardFilter === "none" && card !== null) return false;
    if (effectiveCardFilter && effectiveCardFilter !== "none" && card?.id !== effectiveCardFilter) return false;
    if (!search) return true;
    return [
      sub.source,
      providerLabel(sub.provider),
      sub.plan,
      planDisplayName(sub.provider, sub.plan),
      card ? paymentCardBrandLabel(card.brand) : null,
      card?.label ?? null,
      card?.last4 ?? null,
    ].some((value) => value?.toLowerCase().includes(search));
  });

  const groups = [...Map.groupBy(matches, (sub) => sub.provider).entries()].sort(([a], [b]) => compareProviders(a, b));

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
            <button type="button" aria-haspopup="dialog" onClick={() => setAdding(true)}>
              <Icon name="plus" /> Add subscription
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
      </div>
      {adding && (
        <AddSubscriptionDialog
          providers={providers}
          subscriptions={subscriptions}
          save={save}
          onClose={() => setAdding(false)}
          onAdded={() => {
            setQuery("");
            setStatus("");
            setCardFilter("");
            setAdding(false);
          }}
        />
      )}
      <PaymentCardsPanel
        cards={paymentCards}
        subscriptions={subscriptions}
        selectedCard={effectiveCardFilter}
        onSelectCard={setCardFilter}
        save={save}
      />
      {subscriptions.length > 0 && (
        <div className="subscription-filter" data-has-cards={paymentCards.length > 0 || undefined}>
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
            {["Active", "Cancelling", "Lapsed"].map((name) => (
              <option key={name}>{name}</option>
            ))}
          </SettingsSelect>
          {paymentCards.length > 0 && (
            <SettingsSelect
              name="cardFilter"
              aria-label="Payment card filter"
              value={effectiveCardFilter}
              onChange={(event) => setCardFilter(event.currentTarget.value)}
            >
              <option value="">All cards</option>
              {paymentCards.map((card) => (
                <option key={card.id} value={card.id}>
                  {paymentCardOptionLabel(card)}
                </option>
              ))}
              <option value="none">No card</option>
            </SettingsSelect>
          )}
        </div>
      )}
      {!groups.length && (
        <p className="panel" role="status">
          {subscriptions.length ? "No accounts match these filters." : "No subscription accounts found."}
        </p>
      )}
      {groups.map(([provider, accounts]) => (
        <section className="panel settings-list" key={provider}>
          <h3>
            <Provider id={provider} />
            <span className="settings-count">{accounts.length}</span>
          </h3>
          <ul>
            {accounts.map((sub) => (
              <Account
                key={sub.source}
                sub={sub}
                card={sub.paymentCardId ? (cardsById.get(sub.paymentCardId) ?? null) : null}
                paymentCards={paymentCards}
                save={save}
              />
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

function AddSubscriptionDialog({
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
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const providerOptions = providers.length ? providers : ["claude", "codex", "antigravity"];

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    }
    dialog.querySelector<HTMLInputElement>('input[name="source"]')?.focus();
  }, []);

  const close = () => {
    if (submitting) return;
    if (dialogRef.current?.open) dialogRef.current.close();
    onClose();
  };

  const add = submit(async (data) => {
    const provider = field(data, "provider").toLowerCase();
    const source = field(data, "source");
    if (!provider || !source) {
      setError("Choose a provider and enter an account identifier.");
      return;
    }
    if (subscriptions.some((sub) => sub.provider.toLowerCase() === provider && sub.source === source)) {
      setError(`${source} already exists for ${providerLabel(provider)}. Edit it in the list below.`);
      return;
    }
    const payload: Record<string, string | number> = { provider, source };
    const costRaw = field(data, "monthlyCostUsd");
    if (costRaw) {
      const cost = Number(costRaw);
      if (!Number.isFinite(cost) || cost < 0) {
        setError("Monthly cost must be a non-negative number.");
        return;
      }
      payload.monthlyCostUsd = cost;
    }
    const dayRaw = field(data, "billingDay");
    if (dayRaw) {
      const day = Number(dayRaw);
      if (!Number.isInteger(day) || day < 1 || day > 31) {
        setError("Billing day must be a whole number between 1 and 31.");
        return;
      }
      payload.billingDay = day;
    }
    const plan = field(data, "plan");
    if (plan) payload.plan = plan;
    const startsOn = field(data, "startsOn");
    if (startsOn) payload.startsOn = startsOn;
    const note = field(data, "note");
    if (note) payload.note = note;

    setSubmitting(true);
    setError(null);
    try {
      const result = await adminRequest<{ proxyError?: string | null }>("/subscriptions", "PUT", payload);
      await save(async () => {
        const message = `Added ${source} (${providerLabel(provider)}).`;
        return result.proxyError ? `${message} Proxy sync failed. ${result.proxyError}` : message;
      });
      if (dialogRef.current?.open) dialogRef.current.close();
      onAdded();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSubmitting(false);
    }
  });

  return (
    <dialog
      ref={dialogRef}
      className="settings-dialog"
      aria-labelledby="add-subscription-title"
      onCancel={(event) => {
        if (submitting) event.preventDefault();
      }}
      onClose={onClose}
      onClick={(event) => {
        if (event.target === dialogRef.current) close();
      }}
    >
      <form className="subscription-add" onSubmit={add} aria-label="Add subscription">
        <div className="settings-line">
          <h2 id="add-subscription-title">
            <Icon name="plus" /> Add subscription
          </h2>
          <button
            type="button"
            className="settings-dialog-close"
            aria-label="Close dialog"
            disabled={submitting}
            onClick={close}
          >
            <Icon name="close" />
          </button>
        </div>
        <fieldset className="settings-fields" disabled={submitting}>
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
              onInput={() => setError(null)}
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
            <input name="plan" placeholder="max20, ultra, pro, promax" />
          </label>
          <label className="subscription-start">
            Paid from (UTC)
            <input type="date" name="startsOn" max={new Date().toISOString().slice(0, 10)} />
          </label>
          <label className="subscription-note">
            Note (optional)
            <input name="note" placeholder="Optional note" />
          </label>
        </fieldset>
        {error && (
          <p className="settings-dialog-error" role="alert">
            {error}
          </p>
        )}
        <div className="settings-actions">
          <button type="submit" className="btn" disabled={submitting}>
            <Icon name="plus" /> {submitting ? "Adding…" : "Add subscription"}
          </button>
          <button type="button" disabled={submitting} onClick={close}>
            Cancel
          </button>
          <small>
            Leave cost blank to use the plan default price. Planner scheduling starts after the first quota sync.
          </small>
        </div>
      </form>
    </dialog>
  );
}

function localTime(iso: string) {
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function Account({
  sub,
  card,
  paymentCards,
  save,
}: {
  sub: AdminSubscription;
  card: AdminPaymentCard | null;
  paymentCards: AdminPaymentCard[];
  save: Save;
}) {
  const [editing, setEditing] = useState(false);
  const { provider, source, currentCycle, cancelledAt, endsAt, billingDay, monthlyCostUsd } = sub;
  const account = { provider, source };
  const lapsed = isLapsed(endsAt);
  const status = statusOf(sub);
  const planName = planDisplayName(provider, sub.plan);
  // Antigravity cannot undo a pending cancellation, so it has no undo action.
  const locked = cancelledAt !== null && !lapsed && !canUncancel(provider);
  const billing = billingDay
    ? `Bills on day ${billingDay}${sub.billingDayInferred ? " (inferred)" : ""}`
    : "Billing day unknown";

  const cancel = (cancelled: boolean, timestamp?: string, resumedOn?: string) =>
    save(async () => {
      const result = await adminRequest<AdminCancelSubscriptionResult>("/subscriptions/cancel", "POST", {
        ...account,
        cancelled,
        cancelledAt: timestamp ? new Date(timestamp).toISOString() : undefined,
        resumedOn,
      });
      setEditing(false);
      const message = cancelled
        ? `Marked ${source} cancelled.`
        : lapsed
          ? `Marked ${source} resubscribed.`
          : `Undid cancellation for ${source}.`;
      return result.proxyError ? `${message} Proxy sync failed. ${result.proxyError}` : message;
    });

  const assignCard = (nextCardId: string) =>
    save(async () => {
      const paymentCardId = nextCardId || null;
      await adminRequest("/subscriptions/card", "POST", { ...account, paymentCardId });
      const chosen = paymentCardId ? paymentCards.find((c) => c.id === paymentCardId) : null;
      return chosen ? `Set ${source} to ${paymentCardOptionLabel(chosen)}.` : `Cleared payment card for ${source}.`;
    });

  const edit = submit((data) =>
    save(async () => {
      // The API exposes effective values, including inferred prices and days.
      // Only send changes so editing a note doesn't permanently pin those values.
      const changes: Record<string, number | string> = {};
      for (const key of ["plan", "note", "monthlyCostUsd", "billingDay", "startsOn"] as const) {
        const value = field(data, key);
        if (!value || value === String(sub[key] ?? "")) continue;
        changes[key] = key === "monthlyCostUsd" || key === "billingDay" ? Number(value) : value;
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
          <span className="subscription-identity">
            <bdi>{source}</bdi>
            <span className="subscription-status" data-status={status.toLowerCase()}>
              {status}
            </span>
          </span>
          <span className="subscription-aside">
            {card ? (
              <span className="subscription-card-chip" title={paymentCardOptionLabel(card)}>
                <span className="payment-card-thumb">
                  <PaymentCard brand={card.brand} compact />
                </span>
                <span>{paymentCardChipLabel(card)}</span>
              </span>
            ) : (
              paymentCards.length > 0 && (
                <span className="subscription-card-chip" data-empty="">
                  No card
                </span>
              )
            )}
            <span className="subscription-cost">
              {lapsed ? (
                "No charge"
              ) : monthlyCostUsd === null ? (
                "Unpriced"
              ) : (
                <>
                  {dollars(monthlyCostUsd)}
                  <small>/mo</small>
                </>
              )}
            </span>
          </span>
          <span className="subscription-meta">
            <PlanLabel name={planName} />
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
        {sub.pastPeriods?.map((period) => (
          <span key={period.endsOn}>
            Paid from {period.startsOn} · Ended {period.endsOn} UTC
          </span>
        ))}
        {sub.startsOn === null && monthlyCostUsd !== null && <span>Paid start unknown</span>}
        {sub.startsOn && (
          <span>
            Paid from {sub.startsOn} UTC{sub.startInferred && " (inferred)"}
          </span>
        )}
        {endsAt && (
          <span>
            {lapsed ? "Ended" : "Ends"} {endsAt.slice(0, 10)} UTC{!lapsed && ` · ${billing}`}
          </span>
        )}
        {!lapsed && currentCycle && (
          <span>
            {dayLabel(currentCycle.startDate, false)} – {dayLabel(currentCycle.endDate, false)} · {currentCycle.resets}{" "}
            {currentCycle.resets === 1 ? "reset" : "resets"}
            {currentCycle.costPerReset !== null && ` · ${dollars(currentCycle.costPerReset)}/reset`}
          </span>
        )}
        {sub.note && <p>{sub.note}</p>}
      </div>
      {paymentCards.length > 0 && (
        <div className="subscription-card-picker">
          <span className="subscription-card-picker-label">
            {card ? (
              <span className="payment-card-thumb">
                <PaymentCard brand={card.brand} compact />
              </span>
            ) : (
              <Icon name="card" />
            )}
            Payment card
          </span>
          <SettingsSelect
            name="paymentCardId"
            aria-label={`Payment card for ${source}`}
            value={card?.id ?? ""}
            onChange={(event) => void assignCard(event.currentTarget.value)}
          >
            <option value="">No card</option>
            {paymentCards.map((option) => (
              <option key={option.id} value={option.id}>
                {paymentCardOptionLabel(option)}
              </option>
            ))}
          </SettingsSelect>
        </div>
      )}
      {lapsed && (
        <form
          className="settings-fields"
          onSubmit={submit((data) => cancel(false, undefined, field(data, "resumedOn")))}
        >
          <label>
            Restart date (UTC)
            <input
              name="resumedOn"
              type="date"
              required
              min={endsAt!.slice(0, 10)}
              max={new Date().toISOString().slice(0, 10)}
              defaultValue={new Date().toISOString().slice(0, 10)}
            />
          </label>
          <button type="submit">Mark resubscribed</button>
        </form>
      )}
      <div className="settings-actions">
        {!locked && !lapsed && (
          <button type="button" onClick={() => cancel(!cancelledAt)}>
            {!cancelledAt ? "Mark cancelled" : "Undo cancellation"}
          </button>
        )}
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
                Paid from (UTC)
                <input
                  type="date"
                  name="startsOn"
                  defaultValue={sub.startsOn ?? ""}
                  min={sub.pastPeriods?.at(-1)?.endsOn}
                  max={(cancelledAt ?? new Date().toISOString()).slice(0, 10)}
                />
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
