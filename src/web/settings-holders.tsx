import { useState } from "react";
import type { AdminHoldersState, HolderSummary } from "../shared/api.ts";
import { adminRequest } from "./admin.ts";
import { providerLabel } from "./data.ts";
import { HolderIcon, PoolOverview } from "./holders.tsx";
import { field, Provider, Rename, type Save, submit } from "./settings-controls.tsx";

type Props = { holders: AdminHoldersState; save: Save };

export function HolderSettings({ holders, save }: Props) {
  const { overview, history } = holders;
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
      {overview && (
        <section className="panel settings-pools" aria-label="Pool balance">
          <div className="sp-holders">
            <PoolOverview overview={overview} />
          </div>
        </section>
      )}
      <section className="panel">
        <h2>Holders</h2>
        <p>
          The remainder holder automatically receives all unallocated seats. Choosing a new one replaces the current
          holder.
        </p>
        {overview && (
          <ul>
            {overview.holders.map((holder) => (
              <Holder key={holder.id} holder={holder} save={save} />
            ))}
          </ul>
        )}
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
      </section>
      {overview && <Allocation holders={holders} save={save} />}
      <section className="panel">
        <h2>Recent allocations</h2>
        {!history.length ? (
          <p>No allocation changes yet.</p>
        ) : (
          <ul className="settings-history">
            {history.map((change) => (
              <li key={`${change.date}:${change.holderId}:${change.provider}`}>
                <time dateTime={change.date}>{change.date}</time>
                <b>{change.holderName}</b>
                <Provider id={change.provider} />
                <span>
                  {change.previousSeats} → {change.seats} seats
                </span>
                {change.note && <small>{change.note}</small>}
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

function Holder({ holder, save }: { holder: HolderSummary; save: Save }) {
  const path = "/holders/" + encodeURIComponent(holder.id);
  const remainder = holder.isRemainder;
  return (
    <li className="settings-row settings-line">
      <div className="holder-name">
        <HolderIcon holder={holder} />
        <div className="settings-summary">
          <h3>
            {holder.name} {remainder && <span className="settings-pill">Remainder</span>}
          </h3>
          <span>
            {holder.totalSeats} seats {holder.providers.map((a) => ` · ${providerLabel(a.provider)} ${a.seats}`)}
          </span>
          {holder.note && <small>{holder.note}</small>}
        </div>
      </div>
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
    </li>
  );
}

function Allocation({ holders, save }: Props) {
  const [transfer, setTransfer] = useState(false);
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
    <section className="panel">
      <div className="settings-line">
        <h2>Seat allocations</h2>
        <div className="settings-switch" role="group" aria-label="Allocation type">
          <button type="button" aria-pressed={!transfer} onClick={() => setTransfer(false)}>
            Set seats
          </button>
          <button type="button" aria-pressed={transfer} onClick={() => setTransfer(true)}>
            Transfer seats
          </button>
        </div>
      </div>
      {eligible.length < (transfer ? 2 : 1) ? (
        <p>{transfer ? "Add a second holder to transfer seats." : "Add a non-remainder holder to set seats."}</p>
      ) : (
        <form key={String(transfer)} onSubmit={apply}>
          <div className="settings-fields">
            <label>
              {transfer ? "From" : "Holder"}
              <select name="holderId" required defaultValue="">
                <option value="" disabled>
                  Choose holder
                </option>
                {options}
              </select>
            </label>
            {transfer && (
              <label>
                To
                <select name="toHolderId" required defaultValue="">
                  <option value="" disabled>
                    Choose holder
                  </option>
                  {options}
                </select>
              </label>
            )}
            <label>
              Provider
              <select name="provider" required>
                {holders.providers.map((id) => (
                  <option key={id} value={id}>
                    {providerLabel(id)}
                  </option>
                ))}
              </select>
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
              <input type="date" name="effectiveFrom" required defaultValue={holders.today} />
            </label>
            <label>
              Note (optional)
              <input name="note" />
            </label>
          </div>
          <div className="settings-actions">
            <button type="submit" className="btn">
              {transfer ? "Transfer seats" : "Set seats"}
            </button>
            {!transfer && <small>Enter the new total, including fractional seats. Set 0 to clear.</small>}
          </div>
        </form>
      )}
    </section>
  );
}
