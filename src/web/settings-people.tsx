import { useState } from "react";
import type { AdminAddKeyResult, AdminKey, AdminState } from "../shared/api.ts";
import { adminRequest } from "./admin.ts";
import { Icon } from "./art.tsx";
import { clockFor, full } from "./format.ts";
import { field, Rename, type Save, SettingsRow, SettingsSelect, submit } from "./settings-controls.tsx";
import { Avatar } from "./ui.tsx";

function onProxy(key: AdminKey) {
  return key.status === "active" || key.status === "unassigned";
}

type Props = { state: AdminState; save: Save };

export function PeopleSettings({ state, save }: Props) {
  const { people, keys, proxyConfigured, proxyError } = state;
  const available = proxyConfigured && !proxyError;
  const clock = clockFor(state.timezone);
  const seen = (lastSeenAt: string | null) => (lastSeenAt ? `Last seen ${clock.stamp(lastSeenAt)}` : "Never seen");
  return (
    <>
      {!available && (
        <p className="settings-warning" role="status">
          {proxyError ? `Proxy unavailable. ${proxyError}` : "The proxy is not configured."} Key management is disabled.
          You can still rename people.
        </p>
      )}
      <CreateKey state={state} save={save} available={available} />
      <section className="panel settings-list">
        <h2>
          People <span className="settings-count">{people.length}</span>
        </h2>
        {!people.length && <p>No people yet.</p>}
        <ul>
          {people.map((person) => (
            <SettingsRow
              key={person.id}
              summary={
                <>
                  <Avatar id={person.id} />
                  <span className="settings-summary">
                    <b>{person.name}</b>
                    <small>
                      {full(person.events)} events<span className="person-last-seen"> · {seen(person.lastSeenAt)}</span>
                    </small>
                  </span>
                  <span className="person-keys">
                    <Icon name="key" />
                    {person.keyCount} {person.keyCount === 1 ? "key" : "keys"}
                    <small>{available ? `${person.activeKeyCount} active` : "Active count unavailable"}</small>
                  </span>
                </>
              }
            >
              <small className="person-last-detail">{seen(person.lastSeenAt)}</small>
              <div className="settings-actions">
                <Rename path={`/people/${encodeURIComponent(person.id)}`} name={person.name} save={save} />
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
            </SettingsRow>
          ))}
        </ul>
      </section>
      <section className="panel settings-list">
        <h2>
          API keys <span className="settings-count">{keys.length}</span>
        </h2>
        {!keys.length && <p>No API keys found.</p>}
        <ul>
          {keys.map((key) => {
            const prefix = `${key.keyHash.slice(0, 12)}…`;
            return (
              <SettingsRow
                key={key.keyHash}
                summary={
                  <>
                    <span className="key-mark">
                      <Icon name="key" />
                    </span>
                    <span className="settings-summary">
                      <b>
                        {key.personName ?? "Unassigned"} · {key.label || "No label"}
                      </b>
                      <code>{prefix}</code>
                    </span>
                    <span className="settings-pill" data-status={key.status}>
                      {key.status}
                    </span>
                  </>
                }
              >
                <div className="settings-line">
                  <small>
                    {full(key.events)} events · {seen(key.lastSeenAt)}
                  </small>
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
                </div>
              </SettingsRow>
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
    <form className="panel settings-create" onSubmit={create}>
      <h2>
        <Icon name="key" /> Create API key
      </h2>
      <fieldset className="settings-fields" disabled={!available}>
        {state.people.length > 0 && (
          <label htmlFor="key-owner">
            Person
            <SettingsSelect
              id="key-owner"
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
            </SettingsSelect>
          </label>
        )}
        {newPerson && (
          <label>
            New person’s name
            <input name="name" required pattern=".*\S.*" />
          </label>
        )}
        <label className={newPerson && state.people.length ? "wide-field" : undefined}>
          Label (optional)
          <input name="label" placeholder="Work laptop" />
        </label>
        {first && (
          <label className="settings-check">
            <input type="checkbox" name="allowFirstKey" required />
            Create the first key and require authentication for every proxy client.
          </label>
        )}
        <button type="submit" className="btn">
          <Icon name="plus" /> Create key
        </button>
      </fieldset>
    </form>
  );
}
