import { type ComponentProps, type ReactNode, type SubmitEvent, useState } from "react";
import { adminRequest } from "./admin.ts";
import { Icon } from "./art.tsx";
import { providerLabel } from "./data.ts";
import { ProviderMark } from "./holders.tsx";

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

export function SettingsSelect(props: ComponentProps<"select">) {
  return (
    <span className="settings-select">
      <select {...props} />
      <Icon name="chevron" />
    </span>
  );
}

export function Provider({ id, detail }: { id: string; detail?: string }) {
  return (
    <span className="settings-provider" data-provider={id}>
      <span className="provider-mark">{id === "*" ? <Icon name="layers" /> : <ProviderMark provider={id} />}</span>
      <span>
        {id === "*" ? "Default" : providerLabel(id)}
        {detail && <small>{detail}</small>}
      </span>
    </span>
  );
}

export function SettingsRow({ summary, children }: { summary: ReactNode; children: ReactNode }) {
  return (
    <li className="settings-row">
      <details>
        <summary>
          {summary}
          <Icon name="chevron" />
        </summary>
        <div className="settings-detail">{children}</div>
      </details>
    </li>
  );
}

export function Rename({ name, path, save }: { name: string; path: string; save: Save }) {
  const [editing, setEditing] = useState(false);
  if (!editing)
    return (
      <button type="button" onClick={() => setEditing(true)}>
        <Icon name="edit" /> Rename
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
