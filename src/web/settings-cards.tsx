import { useRef, useState } from "react";
import {
  type AdminCardCharge,
  type AdminCardForecast,
  type AdminPaymentCard,
  type AdminSubscription,
  PAYMENT_CARD_BRANDS,
  type PaymentCardBrand,
} from "../shared/api.ts";
import { adminRequest } from "./admin.ts";
import { Icon } from "./art.tsx";
import { providerLabel } from "./data.ts";
import { dayLabel, monthLabel } from "./format.ts";
import {
  PaymentCard,
  paymentCardBrandLabel,
  paymentCardChipLabel,
  paymentCardOptionLabel,
  paymentCardTitle,
} from "./payment-cards.tsx";
import { field, type Save, submit } from "./settings-controls.tsx";
import "./settings-cards.css";

const PROVIDER_ORDER = ["claude", "codex", "antigravity"];
const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  trailingZeroDisplay: "stripIfInteger",
}).format;

export function compareProviders(a: string, b: string): number {
  const ia = PROVIDER_ORDER.indexOf(a.toLowerCase());
  const ib = PROVIDER_ORDER.indexOf(b.toLowerCase());
  if (ia !== -1 || ib !== -1) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
  return a.localeCompare(b);
}

export function subscriptionStatus({ endsAt, cancelledAt }: AdminSubscription) {
  if (endsAt && Date.parse(endsAt) <= Date.now()) return "Lapsed";
  return cancelledAt || endsAt ? "Cancelling" : "Active";
}

function accountKey(provider: string, source: string) {
  return `${provider.toLowerCase()}\0${source}`;
}

type PanelMode = { kind: "assign"; cardId: string } | { kind: "edit"; cardId: string } | null;

export function PaymentCardsPanel({
  cards,
  forecast,
  subscriptions,
  selectedCard,
  onSelectCard,
  save,
}: {
  cards: AdminPaymentCard[];
  forecast: AdminCardForecast | null;
  subscriptions: AdminSubscription[];
  selectedCard: string;
  onSelectCard: (next: string) => void;
  save: Save;
}) {
  const [mode, setMode] = useState<PanelMode>(null);
  const addRef = useRef<HTMLDetailsElement>(null);
  const cardsById = new Map(cards.map((c) => [c.id, c]));

  const statsByCard = new Map<
    string,
    {
      renewingCount: number;
      cancellingCount: number;
      inactiveCount: number;
      monthlyUsd: number;
      byProvider: Map<string, number>;
    }
  >();
  let unassignedRenewingCount = 0;

  for (const sub of subscriptions) {
    const status = subscriptionStatus(sub);
    if (!sub.paymentCardId || !cardsById.has(sub.paymentCardId)) {
      if (status === "Active") unassignedRenewingCount += 1;
      continue;
    }
    let entry = statsByCard.get(sub.paymentCardId);
    if (!entry) {
      entry = { renewingCount: 0, cancellingCount: 0, inactiveCount: 0, monthlyUsd: 0, byProvider: new Map() };
      statsByCard.set(sub.paymentCardId, entry);
    }
    if (status === "Active") {
      entry.renewingCount += 1;
      entry.monthlyUsd += sub.monthlyCostUsd ?? 0;
      const p = sub.provider.toLowerCase();
      entry.byProvider.set(p, (entry.byProvider.get(p) ?? 0) + 1);
    } else if (status === "Cancelling") {
      entry.cancellingCount += 1;
    } else {
      entry.inactiveCount += 1;
    }
  }

  const activeMode = mode && cardsById.has(mode.cardId) ? mode : null;
  const activeModeCard = activeMode ? cardsById.get(activeMode.cardId)! : null;

  return (
    <section className="panel payment-cards-panel" aria-label="Payment cards">
      <div className="settings-line">
        <h3>
          <Icon name="card" /> Payment cards <span className="settings-count">{cards.length}</span>
        </h3>
        <div className="payment-cards-status">
          {cards.length > 0 && unassignedRenewingCount > 0 && (
            <button
              type="button"
              className="payment-card-filter-pill"
              data-tone="warn"
              aria-pressed={selectedCard === "none"}
              onClick={() => onSelectCard(selectedCard === "none" ? "" : "none")}
            >
              {unassignedRenewingCount} without a card
            </button>
          )}
          {selectedCard && (
            <button type="button" className="payment-card-filter-pill" onClick={() => onSelectCard("")}>
              Show all
            </button>
          )}
        </div>
      </div>

      {cards.length > 0 ? (
        <div className="payment-card-grid">
          {cards.map((card) => {
            const stats = statsByCard.get(card.id);
            const monthlyUsd = stats?.monthlyUsd ?? 0;
            const providers = stats ? [...stats.byProvider.entries()].sort(([a], [b]) => compareProviders(a, b)) : [];
            const selected = selectedCard === card.id;
            const title = paymentCardTitle(card);
            const brandLabel = paymentCardBrandLabel(card.brand);
            const subtitle = card.label
              ? `${brandLabel}${card.last4 ? ` · •••• ${card.last4}` : ""}`
              : card.last4
                ? `•••• ${card.last4}`
                : "";
            const isAssigning = activeMode?.kind === "assign" && activeMode.cardId === card.id;
            const isEditing = activeMode?.kind === "edit" && activeMode.cardId === card.id;

            return (
              <div key={card.id} className="payment-card-tile" data-selected={selected || undefined}>
                <button
                  type="button"
                  className="payment-card-face"
                  aria-pressed={selected}
                  aria-label={
                    selected
                      ? `Clear ${paymentCardOptionLabel(card)} filter`
                      : `Filter by ${paymentCardOptionLabel(card)}`
                  }
                  onClick={() => onSelectCard(selected ? "" : card.id)}
                >
                  <PaymentCard brand={card.brand} last4={card.last4 ?? undefined} />
                </button>
                <div className="payment-card-meta">
                  <div className="payment-card-title-row">
                    <span>
                      <b>{title}</b>
                      {subtitle && <small>{subtitle}</small>}
                    </span>
                    <strong
                      className="payment-card-total"
                      title="Current renewing subscriptions before planner changes"
                    >
                      {dollars(monthlyUsd)}
                      <small>/mo</small>
                    </strong>
                  </div>
                  <div className="payment-card-breakdown">
                    {stats ? (
                      <>
                        {stats.renewingCount > 0 && <span>{stats.renewingCount} renewing</span>}
                        {providers.map(([provider, count]) => (
                          <span key={provider} className="payment-card-prov" data-provider={provider}>
                            <i className="provider-dot" aria-hidden="true" />
                            {count} {providerLabel(provider)}
                          </span>
                        ))}
                        {stats.cancellingCount > 0 && <span>{stats.cancellingCount} cancelling</span>}
                        {stats.inactiveCount > 0 && <span>{stats.inactiveCount} inactive</span>}
                      </>
                    ) : (
                      <span>No accounts assigned</span>
                    )}
                  </div>
                  <div className="payment-card-tile-actions">
                    <button
                      type="button"
                      disabled={!subscriptions.length}
                      aria-expanded={isAssigning}
                      onClick={() => setMode(isAssigning ? null : { kind: "assign", cardId: card.id })}
                    >
                      <Icon name={isAssigning ? "close" : "check"} /> Assign accounts
                    </button>
                    <button
                      type="button"
                      aria-expanded={isEditing}
                      onClick={() => setMode(isEditing ? null : { kind: "edit", cardId: card.id })}
                    >
                      <Icon name={isEditing ? "close" : "edit"} /> Edit
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <p>Add your Grey or Wise cards to track which payment method each subscription uses.</p>
      )}

      {forecast && cards.length > 0 && <CardForecast forecast={forecast} cards={cards} subscriptions={subscriptions} />}

      {activeMode?.kind === "assign" && activeModeCard && (
        <AssignAccountsEditor
          key={activeModeCard.id}
          card={activeModeCard}
          cardsById={cardsById}
          subscriptions={subscriptions}
          save={save}
          onClose={() => setMode(null)}
        />
      )}

      {activeMode?.kind === "edit" && activeModeCard && (
        <div className="settings-editor">
          <CardForm
            key={activeModeCard.id}
            card={activeModeCard}
            assignedCount={subscriptions.filter((sub) => sub.paymentCardId === activeModeCard.id).length}
            save={save}
            onDone={(deleted) => {
              setMode(null);
              if (deleted && selectedCard === activeModeCard.id) onSelectCard("");
            }}
          />
        </div>
      )}

      <details ref={addRef} className="settings-add">
        <summary>
          <Icon name="plus" /> Add card
        </summary>
        <CardForm
          save={save}
          onDone={() => {
            if (addRef.current) addRef.current.open = false;
          }}
        />
      </details>
    </section>
  );
}

function chargeTotal(charges: AdminCardCharge[]) {
  return dollars(charges.reduce((sum, c) => sum + Math.round(c.amountUsd * 100), 0) / 100);
}

function CardForecast({
  forecast,
  cards,
  subscriptions,
}: {
  forecast: AdminCardForecast;
  cards: AdminPaymentCard[];
  subscriptions: AdminSubscription[];
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const { months, shortfalls } = forecast;
  const labels = new Map<string | null, string>(cards.map((card) => [card.id, paymentCardChipLabel(card)]));
  if (months.some((m) => m.charges.some((c) => !c.paymentCardId))) labels.set(null, "No card");
  const renewing = subscriptions.filter((s) => subscriptionStatus(s) === "Active");
  const unpriced = renewing.filter((s) => s.monthlyCostUsd === null).length;

  return (
    <section className="card-forecast" aria-label="Top-up forecast">
      <h3>Top-up forecast</h3>
      <p>
        Estimated USD charges under your planner targets. Budgeted providers only restart on eligible five-reset dates.
        Cancelling accounts don’t renew. Providers without targets keep their current renewals.
      </p>
      <div className="card-forecast-scroll">
        <table aria-label="Projected charges by card and month">
          <thead>
            <tr>
              <th scope="col">Month · UTC</th>
              {[...labels].map(([id, label]) => (
                <th key={id ?? "none"} scope="col">
                  {label}
                </th>
              ))}
              <th scope="col">Total</th>
            </tr>
          </thead>
          {months.map(({ month, charges }, index) => {
            const open = expanded === month;
            const label = index === 0 ? `Rest of ${monthLabel(month)}` : monthLabel(month);
            const byCard = Map.groupBy(charges, (c) => c.paymentCardId);
            return (
              <tbody key={month}>
                <tr>
                  <th scope="row">
                    <button type="button" aria-expanded={open} onClick={() => setExpanded(open ? null : month)}>
                      <Icon name="chevron" /> {label}
                    </button>
                  </th>
                  {[...labels.keys()].map((id) => (
                    <td key={id ?? "none"}>{chargeTotal(byCard.get(id) ?? [])}</td>
                  ))}
                  <td>{chargeTotal(charges)}</td>
                </tr>
                {open && (
                  <tr>
                    <td colSpan={labels.size + 2}>
                      {charges.length === 0 && <p>No charges planned.</p>}
                      {charges.map((c) => (
                        <div className="card-forecast-charge" key={accountKey(c.provider, c.source) + c.date}>
                          <time dateTime={c.date}>{dayLabel(c.date, false)}</time>
                          <span>
                            <bdi>{c.source}</bdi>
                            <small>
                              {providerLabel(c.provider)} · {c.kind === "renewal" ? "Renewal" : "Resubscribe"} ·{" "}
                              {labels.get(c.paymentCardId)}
                            </small>
                          </span>
                          <b>{dollars(c.amountUsd)}</b>
                        </div>
                      ))}
                    </td>
                  </tr>
                )}
              </tbody>
            );
          })}
        </table>
      </div>
      <small>Renewals due today are treated as paid. Expand a month to see charge dates and accounts.</small>
      {shortfalls.map(({ provider, min, projected }) => (
        <small key={provider} className="card-forecast-warning">
          {providerLabel(provider)} may fall to {projected} active (target minimum {min}).{" "}
          {forecast.budgets?.[provider]?.firstBreach
            ? `The gap exceeds the saved limit on ${forecast.budgets[provider].firstBreach}.`
            : "Additional subscriptions are excluded."}
        </small>
      ))}
      {unpriced > 0 && (
        <small className="card-forecast-warning">
          {unpriced} unpriced {unpriced === 1 ? "account" : "accounts"} excluded.
        </small>
      )}
      {renewing.some((s) => s.billingDay === null && s.monthlyCostUsd) && (
        <small>Unknown billing days are estimated on the 1st of each month.</small>
      )}
    </section>
  );
}

function CardForm({
  card,
  assignedCount = 0,
  save,
  onDone,
}: {
  card?: AdminPaymentCard;
  assignedCount?: number;
  save: Save;
  onDone?: (deleted?: boolean) => void;
}) {
  const [brand, setBrand] = useState<PaymentCardBrand>(card?.brand ?? "grey");
  const [last4, setLast4] = useState(card?.last4 ?? "");
  const [label, setLabel] = useState(card?.label ?? "");
  const previewLast4 = /^\d{4}$/.test(last4.trim()) ? last4.trim() : undefined;

  const onSubmit = submit((data) =>
    save(async () => {
      const nextLast4 = field(data, "last4") || null;
      const nextLabel = field(data, "label") || null;
      if (nextLast4 && !/^\d{4}$/.test(nextLast4)) {
        throw new Error("Enter exactly 4 digits for the card number, or leave it blank.");
      }
      if (card) {
        await adminRequest(`/payment-cards/${encodeURIComponent(card.id)}`, "PATCH", {
          brand,
          last4: nextLast4,
          label: nextLabel,
        });
        onDone?.(false);
        return `Saved ${paymentCardOptionLabel({ brand, last4: nextLast4, label: nextLabel })}.`;
      }
      await adminRequest("/payment-cards", "POST", {
        brand,
        last4: nextLast4,
        label: nextLabel,
      });
      setLast4("");
      setLabel("");
      onDone?.(false);
      return `Added ${paymentCardOptionLabel({ brand, last4: nextLast4, label: nextLabel })}.`;
    }),
  );

  return (
    <form className="payment-card-form" onSubmit={onSubmit}>
      <div className="payment-card-preview">
        <PaymentCard brand={brand} last4={previewLast4} />
      </div>
      <div className="payment-card-form-body">
        <div className="payment-card-brand-row">
          <span className="payment-card-brand-label">Card design</span>
          <div className="settings-switch" role="group" aria-label="Card design">
            {PAYMENT_CARD_BRANDS.map((option) => (
              <button key={option} type="button" aria-pressed={brand === option} onClick={() => setBrand(option)}>
                {paymentCardBrandLabel(option)}
              </button>
            ))}
          </div>
        </div>
        <div className="settings-fields">
          <label>
            Last 4 digits (optional)
            <input
              name="last4"
              inputMode="numeric"
              maxLength={4}
              pattern="\d{4}"
              placeholder="4242"
              value={last4}
              onChange={(event) => setLast4(event.currentTarget.value.replace(/\D/g, "").slice(0, 4))}
            />
          </label>
          <label>
            Label (optional)
            <input
              name="label"
              maxLength={64}
              placeholder="Personal, Business…"
              value={label}
              onChange={(event) => setLabel(event.currentTarget.value)}
            />
          </label>
        </div>
        <div className="settings-actions">
          <button type="submit" className="btn">
            <Icon name={card ? "check" : "plus"} /> {card ? "Save card" : "Add card"}
          </button>
          {card && (
            <>
              <button type="button" onClick={() => onDone?.(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="danger"
                onClick={() => {
                  const detail =
                    assignedCount > 0
                      ? ` ${assignedCount} ${assignedCount === 1 ? "account" : "accounts"} will be unassigned.`
                      : "";
                  if (window.confirm(`Delete ${paymentCardOptionLabel(card)}?${detail}`)) {
                    void save(async () => {
                      await adminRequest(`/payment-cards/${encodeURIComponent(card.id)}`, "DELETE");
                      onDone?.(true);
                      return `Deleted ${paymentCardOptionLabel(card)}.`;
                    });
                  }
                }}
              >
                Delete card
              </button>
            </>
          )}
        </div>
      </div>
    </form>
  );
}

function AssignAccountsEditor({
  card,
  cardsById,
  subscriptions,
  save,
  onClose,
}: {
  card: AdminPaymentCard;
  cardsById: ReadonlyMap<string, AdminPaymentCard>;
  subscriptions: AdminSubscription[];
  save: Save;
  onClose: () => void;
}) {
  const initialKeys = new Set(
    subscriptions.filter((sub) => sub.paymentCardId === card.id).map((sub) => accountKey(sub.provider, sub.source)),
  );
  const [selected, setSelected] = useState<Set<string>>(() => new Set(initialKeys));

  const grouped = [...Map.groupBy(subscriptions, (sub) => sub.provider.toLowerCase()).entries()].sort(([a], [b]) =>
    compareProviders(a, b),
  );

  const toggle = (key: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const setGroup = (accounts: AdminSubscription[], checked: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const sub of accounts) {
        const key = accountKey(sub.provider, sub.source);
        if (checked) next.add(key);
        else next.delete(key);
      }
      return next;
    });

  let selectedRenewingUsd = 0;
  let addedCount = 0;
  let removedCount = 0;
  let movedCount = 0;

  for (const sub of subscriptions) {
    const key = accountKey(sub.provider, sub.source);
    const isNow = selected.has(key);
    const wasBefore = initialKeys.has(key);
    if (isNow && subscriptionStatus(sub) === "Active") selectedRenewingUsd += sub.monthlyCostUsd ?? 0;
    if (isNow && !wasBefore) {
      addedCount += 1;
      if (sub.paymentCardId && sub.paymentCardId !== card.id && cardsById.has(sub.paymentCardId)) movedCount += 1;
    } else if (!isNow && wasBefore) {
      removedCount += 1;
    }
  }

  const deltaParts: string[] = [];
  if (addedCount > 0) deltaParts.push(`+${addedCount} added`);
  if (movedCount > 0) deltaParts.push(`${movedCount} moved from another card`);
  if (removedCount > 0) deltaParts.push(`${removedCount} removed`);

  const apply = submit(() =>
    save(async () => {
      const accounts = subscriptions
        .filter((sub) => selected.has(accountKey(sub.provider, sub.source)))
        .map(({ provider, source }) => ({ provider, source }));
      await adminRequest(`/payment-cards/${encodeURIComponent(card.id)}/accounts`, "PUT", { accounts });
      onClose();
      return `Assigned ${accounts.length} ${accounts.length === 1 ? "account" : "accounts"} to ${paymentCardOptionLabel(card)}.`;
    }),
  );

  return (
    <form className="payment-card-assign" onSubmit={apply}>
      <div className="payment-card-assign-head">
        <span className="payment-card-assign-title">
          <span className="payment-card-thumb">
            <PaymentCard brand={card.brand} compact />
          </span>
          <span>Assign accounts · {paymentCardOptionLabel(card)}</span>
        </span>
        <span className="payment-card-assign-summary">
          <b>
            {selected.size} {selected.size === 1 ? "account" : "accounts"}
          </b>
          <span>·</span>
          <b>{dollars(selectedRenewingUsd)}/mo</b>
        </span>
      </div>
      <div className="card-assign-groups">
        {grouped.map(([provider, accounts]) => {
          const groupSelected = accounts.filter((sub) => selected.has(accountKey(sub.provider, sub.source))).length;
          const allSelected = groupSelected === accounts.length;
          return (
            <div key={provider} className="card-assign-group">
              <div className="card-assign-group-head">
                <span className="card-assign-group-label" data-provider={provider}>
                  <i className="provider-dot" aria-hidden="true" />
                  <span>{providerLabel(provider)}</span>
                  <span className="card-assign-group-count">
                    {groupSelected}/{accounts.length}
                  </span>
                </span>
                <button type="button" className="card-assign-toggle" onClick={() => setGroup(accounts, !allSelected)}>
                  {allSelected ? "Clear" : "Select all"}
                </button>
              </div>
              <div className="card-assign-list">
                {accounts.map((sub) => {
                  const key = accountKey(sub.provider, sub.source);
                  const checked = selected.has(key);
                  const otherCard =
                    sub.paymentCardId && sub.paymentCardId !== card.id ? cardsById.get(sub.paymentCardId) : null;
                  const status = subscriptionStatus(sub);
                  return (
                    <label key={key} className="card-assign-item">
                      <input type="checkbox" checked={checked} onChange={() => toggle(key)} />
                      <span className="card-assign-check" aria-hidden="true">
                        <Icon name="check" />
                      </span>
                      <span className="card-assign-account">
                        <bdi>{sub.source}</bdi>
                        {(status !== "Active" || (checked && otherCard)) && (
                          <span
                            className="card-assign-sub"
                            data-status={status !== "Active" ? status.toLowerCase() : undefined}
                          >
                            {status !== "Active" && <span>{status}</span>}
                            {checked && otherCard && <span>Moves from {paymentCardTitle(otherCard)}</span>}
                          </span>
                        )}
                      </span>
                      {otherCard && !checked && (
                        <span className="card-assign-other" title={`Currently on ${paymentCardOptionLabel(otherCard)}`}>
                          <span className="payment-card-thumb">
                            <PaymentCard brand={otherCard.brand} compact />
                          </span>
                          <span>{paymentCardTitle(otherCard)}</span>
                        </span>
                      )}
                    </label>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
      <div className="card-assign-footer">
        <div className="settings-actions">
          <button type="submit" className="btn">
            <Icon name="check" /> Save assignments
          </button>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
        </div>
        {deltaParts.length > 0 && <span className="card-assign-delta">{deltaParts.join(" · ")}</span>}
      </div>
    </form>
  );
}
