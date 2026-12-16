import { useState } from "react";
import type { AdminAddKeyResult, AdminKey, AdminState } from "../shared/api.ts";
import { adminRequest } from "./admin.ts";
import { clockFor, full } from "./format.ts";
import { field, Rename, type Save, submit } from "./settings-controls.tsx";

function onProxy(key: AdminKey) {
  return key.status === "active" || key.status === "unassigned";
}

type Props = { state: AdminState; save: Save };

export function PeopleSettings({ state, save }: Props) {
  const { people, keys, proxyConfigured, proxyError } = state;
  const available = proxyConfigured && !proxyError;
  const clock = clockFor(state.timezone);
  const activity = ({ events, lastSeenAt }: { events: number; lastSeenAt: string | null }) => (
    <small>
      {full(events)} events · {lastSeenAt ? `Last seen ${clock.stamp(lastSeenAt)}` : "Never seen"}
    </small>
  );
  return (
    <>
      {!available && (
        <p className="settings-warning" role="status">
          {proxyError ? `Proxy unavailable. ${proxyError}` : "The proxy is not configured."} Key management is disabled.
          You can still rename people.
        </p>
      )}
      <CreateKey state={state} save={save} available={available} />
      <section className="panel">
        <h2>
          People <small>({people.length})</small>
        </h2>
        {!people.length && <p>No people yet.</p>}
        <ul>
          {people.map((person) => (
            <li className="settings-line settings-row" key={person.id}>
              <div className="settings-summary">
                <h3>{person.name}</h3>
                <span>
                  {person.keyCount} keys · {available ? `${person.activeKeyCount} active` : "Active count unavailable"}
                </span>
                {activity(person)}
              </div>
              <div className="settings-actions">
                <Rename path={"/people/" + encodeURIComponent(person.id)} name={person.name} save={save} />
                <button
                  type="button"
                  className="danger"
                  disabled={!available || !person.activeKeyCount}
                  onClick={() => {
                    if (
                      window.confirm(
                        `Revoke all active keys for ${person.name}? Clients using these keys will lose access.`,
                      )
                    ) {
                      void save(async () => {
                        await adminRequest("/keys/revoke", "POST", { personId: person.id });
                        return `Revoked all keys for ${person.name}.`;
                      });
                    }
                  }}
                >
                  Revoke all
                </button>
              </div>
            </li>
          ))}
        </ul>
      </section>
      <section className="panel">
        <h2>
          API keys <small>({keys.length})</small>
        </h2>
        {!keys.length && <p>No API keys found.</p>}
        <ul>
          {keys.map((key) => {
            const prefix = key.keyHash.slice(0, 12) + "…";
            return (
              <li key={key.keyHash} className="settings-line settings-row">
                <div className="settings-summary">
                  <div className="settings-actions">
                    <code>{prefix}</code>
                    <span className="settings-pill" data-status={key.status}>
                      {key.status}
                    </span>
                  </div>
                  <span>
                    {key.personName ?? "Unassigned"} · {key.label || "No label"}
                  </span>
                  {activity(key)}
                </div>
                <button
                  type="button"
                  className="danger"
                  disabled={!available || !onProxy(key)}
                  onClick={() => {
                    if (
                      window.confirm(
                        `Drop key ${prefix} (${key.personName ?? "unassigned"})? Clients using it will lose access.`,
                      )
                    ) {
                      void save(async () => {
                        await adminRequest("/keys/drop", "POST", { keyHash: key.keyHash });
                        return `Dropped key ${prefix}.`;
                      });
                    }
                  }}
                >
                  Drop key
                </button>
              </li>
            );
          })}
        </ul>
      </section>
    </>
  );
}

function CreateKey({ state, save, available }: Props & { available: boolean }) {
  const [newPerson, setNewPerson] = useState(!state.people.length);
  const [created, setCreated] = useState<AdminAddKeyResult | null>(null);
  const [copyStatus, setCopyStatus] = useState("");
  const first = available && !state.keys.some(onProxy);
  const create = submit((data) =>
    save(async () => {
      const owner = field(data, newPerson ? "name" : "owner");
      if (!owner) throw new Error("Choose a person or enter a new name.");
      const result = await adminRequest<AdminAddKeyResult>("/keys", "POST", {
        ...(newPerson ? { personName: owner } : { personId: owner }),
        label: field(data, "label") || undefined,
        allowFirstKey: data.has("allowFirstKey") || undefined,
      });
      setCopyStatus("");
      setCreated(result);
      return `Created an API key for ${result.person.name}.`;
    }),
  );

  if (created)
    return (
      <section className="panel settings-secret">
        <h2>API key for {created.person.name}</h2>
        <p>This key is shown only once. Copy it now and store it somewhere safe before leaving this section.</p>
        <code>{created.key}</code>
        <div className="settings-actions">
          <button
            type="button"
            className="btn"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(created.key);
                setCopyStatus("Copied");
              } catch {
                setCopyStatus("Clipboard unavailable. Select the key and copy it manually.");
              }
            }}
          >
            Copy
          </button>
          <button type="button" onClick={() => setCreated(null)}>
            Dismiss key
          </button>
          <span role="status">{copyStatus}</span>
        </div>
      </section>
    );

  return (
    <form className="panel" onSubmit={create}>
      <h2>Create API key</h2>
      <fieldset className="settings-fields" disabled={!available}>
        {state.people.length > 0 && (
          <label>
            Person
            <select
              name="owner"
              defaultValue={newPerson ? "+" : ""}
              onChange={(event) => setNewPerson(event.target.value === "+")}
              required
            >
              <option value="" disabled>
                Choose person
              </option>
              {state.people.map((person) => (
                <option key={person.id} value={person.id}>
                  {person.name}
                </option>
              ))}
              <option value="+">New person</option>
            </select>
          </label>
        )}
        {newPerson && (
          <label>
            New person’s name
            <input name="name" required pattern=".*\S.*" />
          </label>
        )}
        <label>
          Label (optional)
          <input name="label" placeholder="e.g. Work laptop" />
        </label>
        {first && (
          <label className="settings-check">
            <input type="checkbox" name="allowFirstKey" required />
            Create the first key and require authentication for every proxy client.
          </label>
        )}
        <button type="submit" className="btn">
          Create key
        </button>
      </fieldset>
    </form>
  );
}
