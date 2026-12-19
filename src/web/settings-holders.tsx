import { useEffect, useState } from "react";
import type { AdminHoldersState, HolderSummary } from "../shared/api.ts";
import { adminRequest } from "./admin.ts";
import { Icon } from "./art.tsx";
import { providerLabel } from "./data.ts";
import { dayLabel } from "./format.ts";
import { HolderIcon, MonthlyBilling, PoolOverview } from "./holders.tsx";
import { field, Provider, Rename, type Save, SettingsRow, SettingsSelect, submit } from "./settings-controls.tsx";

type Props = { holders: AdminHoldersState; save: Save };
type AllocationPrefill = { provider: string; date: string; seq: number };

export function HolderSettings({ holders, save }: Props) {
  const { overview, monthlyBilling, history } = holders;
  const [prefill, setPrefill] = useState<AllocationPrefill | null>(null);
  const add = submit((data, form) =>
    save(async () => {
      const name = field(data, "name");
      await adminRequest("/holders", "POST", {
        name,
        isRemainder: data.has("remainder"),
        note: field(data, "note") || null,
      });
      form.reset();
      return `Added ${name}.`;
    }),
  );

  return (
    <>
      {overview && <Allocation holders={holders} save={save} prefill={prefill} />}
      {overview && (
        <section className="panel settings-pools" aria-label="Pool balance">
          <div className="sp-holders">
            <PoolOverview
              overview={overview}
              daysInMonth={monthlyBilling[0]?.days}
              onBackdate={(provider, date) => setPrefill((prev) => ({ provider, date, seq: (prev?.seq ?? 0) + 1 }))}
            />
          </div>
        </section>
      )}
      {monthlyBilling.length > 0 && (
        <section className="panel settings-pools" aria-label="Monthly billing">
          <div className="sp-holders">
            <MonthlyBilling months={monthlyBilling} />
          </div>
        </section>
      )}
      <section className="panel settings-list">
        <h2>
          Holders <span className="settings-count">{overview?.holders.length ?? 0}</span>
        </h2>
        <p>The remainder holder gets any unallocated seats. Choosing a new one replaces the current holder.</p>
        {overview && (
          <ul>
            {overview.holders.map((holder) => (
              <Holder key={holder.id} holder={holder} save={save} />
            ))}
          </ul>
        )}
        <details className="settings-add" open={!overview?.holders.length}>
          <summary>
            <Icon name="plus" /> Add holder
          </summary>
          <form onSubmit={add}>
            <div className="settings-fields">
              <label>
                Holder name
                <input name="name" required pattern=".*\S.*" />
              </label>
              <label>
                Note (optional)
                <input name="note" />
              </label>
              <label className="settings-check">
                <input name="remainder" type="checkbox" /> Remainder holder
              </label>
              <button className="btn" type="submit">
                Add holder
              </button>
            </div>
          </form>
        </details>
      </section>
      <section className="panel">
        <h2>
          <Icon name="time" /> Recent allocations
        </h2>
        {!history.length ? (
          <p>No allocation changes yet.</p>
        ) : (
          <ul className="settings-history">
            {history.map((change) => (
              <li key={`${change.date}:${change.holderId}:${change.provider}`}>
                <Provider id={change.provider} />
                <span className="settings-summary">
                  <b>{change.holderName}</b>
                  {change.note && <small>{change.note}</small>}
                </span>
                <span>
                  <span>
                    {change.previousSeats} → <b>{change.seats}</b> {change.seats === 1 ? "seat" : "seats"}
                  </span>
                  <time dateTime={change.date} title={change.date}>
                    {dayLabel(change.date, false)} {change.date.slice(0, 4)}
                  </time>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

function Holder({ holder, save }: { holder: HolderSummary; save: Save }) {
  const path = `/holders/${encodeURIComponent(holder.id)}`;
  const remainder = holder.isRemainder;
  return (
    <SettingsRow
      summary={
        <>
          <HolderIcon holder={holder} />
          <span className="settings-summary">
            <b>
              {holder.name} {remainder && <span className="settings-pill">Remainder</span>}
            </b>
            <small>
              {holder.providers.map((a) => `${providerLabel(a.provider)} ${a.seats}`).join(" · ") || "No allocations"}
            </small>
          </span>
          <span className="holder-seats">
            {holder.totalSeats} {holder.totalSeats === 1 ? "seat" : "seats"}
          </span>
        </>
      }
    >
      {holder.note && <p>{holder.note}</p>}
      <div className="settings-actions">
        <Rename path={path} name={holder.name} save={save} />
        <button
          type="button"
          onClick={() =>
            save(async () => {
              await adminRequest("/holders/remainder", "POST", { holderId: remainder ? null : holder.id });
              return remainder ? "Cleared the remainder holder." : `${holder.name} now receives unallocated seats.`;
            })
          }
        >
          {remainder ? "Clear remainder" : "Set as remainder"}
        </button>
        <button
          type="button"
          className="danger"
          onClick={() => {
            if (window.confirm(`Delete ${holder.name} and their allocation history?`)) {
              void save(async () => {
                await adminRequest(path, "DELETE");
                return `Deleted ${holder.name}.`;
              });
            }
          }}
        >
          Delete
        </button>
      </div>
    </SettingsRow>
  );
}

function Allocation({ holders, save, prefill }: Props & { prefill: AllocationPrefill | null }) {
  const [transfer, setTransfer] = useState(false);
  useEffect(() => {
    if (!prefill) return;
    setTransfer(false);
    document.getElementById("seat-holder")?.focus();
  }, [prefill]);
  const all = holders.overview?.holders ?? [];
  const eligible = transfer ? all : all.filter((h) => !h.isRemainder);
  const options = eligible.map((h) => (
    <option key={h.id} value={h.id}>
      {h.name}
    </option>
  ));
  const apply = submit((data, form) =>
    save(async () => {
      const payload = {
        provider: field(data, "provider"),
        effectiveFrom: field(data, "effectiveFrom"),
        seats: Number(field(data, "seats")),
        note: field(data, "note") || null,
      };
      const holderId = field(data, "holderId");
      if (transfer) {
        const toHolderId = field(data, "toHolderId");
        if (holderId === toHolderId) throw new Error("Choose two different holders for a transfer.");
        await adminRequest("/holders/transfer", "POST", { ...payload, fromHolderId: holderId, toHolderId });
      } else {
        await adminRequest("/holders/allocations", "POST", { ...payload, holderId });
      }
      form.reset();
      return `${transfer ? "Transfer" : "Allocation"} saved for ${payload.effectiveFrom}.`;
    }),
  );
  return (
    <section className="panel settings-allocation">
      <div className="settings-line">
        <h2>Seat allocations</h2>
        <div className="settings-switch" role="group" aria-label="Allocation type">
          <button type="button" aria-pressed={!transfer} onClick={() => setTransfer(false)}>
            <Icon name="layers" /> Set seats
          </button>
          <button type="button" aria-pressed={transfer} onClick={() => setTransfer(true)}>
            <Icon name="requests" /> Transfer seats
          </button>
        </div>
      </div>
      {eligible.length < (transfer ? 2 : 1) ? (
        <p>{transfer ? "Add a second holder to transfer seats." : "Add a non-remainder holder to set seats."}</p>
      ) : (
        <form key={`${transfer}:${prefill?.seq ?? 0}`} onSubmit={apply}>
          <div className="settings-fields" data-transfer={transfer}>
            <label className="allocation-holder" htmlFor="seat-holder">
              {transfer ? "From" : "Holder"}
              <SettingsSelect id="seat-holder" name="holderId" required defaultValue="">
                <option value="" disabled>
                  Choose holder
                </option>
                {options}
              </SettingsSelect>
            </label>
            {transfer && (
              <label htmlFor="seat-recipient">
                To
                <SettingsSelect id="seat-recipient" name="toHolderId" required defaultValue="">
                  <option value="" disabled>
                    Choose holder
                  </option>
                  {options}
                </SettingsSelect>
              </label>
            )}
            <label className="allocation-provider" htmlFor="seat-provider">
              Provider
              <SettingsSelect
                id="seat-provider"
                name="provider"
                required
                defaultValue={prefill?.provider ?? holders.providers[0]}
              >
                {holders.providers.map((id) => (
                  <option key={id} value={id}>
                    {providerLabel(id)}
                  </option>
                ))}
              </SettingsSelect>
            </label>
            <label>
              Seats
              <input
                type="number"
                required
                step="any"
                min={transfer ? 0.0001 : 0}
                inputMode="decimal"
                name="seats"
                placeholder="0.25"
              />
            </label>
            <label>
              Effective from
              <input type="date" name="effectiveFrom" required defaultValue={prefill?.date ?? holders.today} />
            </label>
            <label className="allocation-note">
              Note (optional)
              <input name="note" placeholder="Reason for this change" />
            </label>
          </div>
          <div className="settings-actions">
            <button type="submit" className="btn">
              <Icon name={transfer ? "requests" : "check"} /> {transfer ? "Transfer seats" : "Set seats"}
            </button>
            <small>
              {transfer
                ? "Move seats between holders from the selected date."
                : "Use decimals for partial seats or 0 to clear."}
            </small>
          </div>
        </form>
      )}
    </section>
  );
}
