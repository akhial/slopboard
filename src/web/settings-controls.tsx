import { type SubmitEvent, useState } from "react";
import { adminRequest } from "./admin.ts";
import { providerLabel } from "./data.ts";

export type Save = (action: () => Promise<string>) => Promise<void>;

export function submit(handler: (data: FormData, form: HTMLFormElement) => void) {
  return (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    handler(new FormData(event.currentTarget), event.currentTarget);
  };
}

export function field(data: FormData, key: string) {
  return String(data.get(key) ?? "").trim();
}

export function Provider({ id }: { id: string }) {
  return (
    <span className="settings-provider" data-provider={id}>
      <i className="provider-dot" />
      {providerLabel(id)}
    </span>
  );
}

export function Rename({ name, path, save }: { name: string; path: string; save: Save }) {
  const [editing, setEditing] = useState(false);
  if (!editing)
    return (
      <button type="button" onClick={() => setEditing(true)}>
        Rename
      </button>
    );
  return (
    <form
      className="settings-actions"
      onSubmit={submit((data) =>
        save(async () => {
          const next = field(data, "name");
          await adminRequest(path, "PATCH", { name: next });
          setEditing(false);
          return `Renamed ${name} to ${next}.`;
        }),
      )}
    >
      <input aria-label={`New name for ${name}`} name="name" required pattern=".*\S.*" defaultValue={name} />
      <button className="btn" type="submit">
        Save
      </button>
      <button type="button" onClick={() => setEditing(false)}>
        Cancel
      </button>
    </form>
  );
}
