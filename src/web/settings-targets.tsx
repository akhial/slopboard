import { useRef } from "react";
import type { AdminState, AdminTargetMap } from "../shared/api.ts";
import { adminRequest } from "./admin.ts";
import { Icon } from "./art.tsx";
import { providerLabel } from "./data.ts";
import { field, Provider, type Save, submit } from "./settings-controls.tsx";

const sources = { db: "Database override", env: "Server defaults", none: "No targets set" };

function Limit({ id, limit, value }: { id: string; limit: "min" | "max"; value?: number }) {
  const input = useRef<HTMLInputElement>(null);
  const label = `${id === "*" ? "Default" : providerLabel(id)} ${limit}`;
  return (
    <div className="settings-limit">
      <button type="button" aria-label={`Decrease ${label}`} onClick={() => input.current?.stepDown()}>
        <Icon name="minus" />
      </button>
      <input
        ref={input}
        type="number"
        inputMode="numeric"
        min={1}
        max={500}
        name={`${id}.${limit}`}
        aria-label={label}
        defaultValue={value}
        placeholder="–"
      />
      <button type="button" aria-label={`Increase ${label}`} onClick={() => input.current?.stepUp()}>
        <Icon name="plus" />
      </button>
    </div>
  );
}

export function Targets({ state, save }: { state: AdminState; save: Save }) {
  const { targets, subscriptions } = state;
  const active = new Map<string, number>();
  // Cancelling accounts still count until their paid period ends.
  const now = Date.now();
  for (const sub of subscriptions) {
    if (sub.ignored || (sub.endsAt && Date.parse(sub.endsAt) <= now)) continue;
    const provider = sub.provider.trim().toLowerCase();
    active.set(provider, (active.get(provider) ?? 0) + 1);
  }
  const providers = [...targets.providers, "*"];
  const update = async (ranges: AdminTargetMap | null) => {
    await adminRequest("/targets", "PUT", { targets: ranges });
    return ranges ? "Planner targets saved." : "Planner targets reset to the server default.";
  };
  const apply = submit((data) =>
    save(async () => {
      const ranges: AdminTargetMap = {};
      for (const provider of providers) {
        const min = Number(field(data, `${provider}.min`));
        const max = Number(field(data, `${provider}.max`));
        if (!min && !max) continue;
        if (!min || !max || min > max) {
          throw new Error(
            `Enter both limits for ${provider === "*" ? "the default" : providerLabel(provider)} with the minimum no higher than the maximum.`,
          );
        }
        ranges[provider] = { min, max };
      }
      return update(ranges);
    }),
  );
  return (
    <form className="panel settings-plan" onSubmit={apply}>
      <div className="settings-line">
        <h2>Active accounts</h2>
        <span className="settings-source">
          <Icon name="database" /> {sources[targets.source]}
        </span>
      </div>
      <p>Set the active range for each provider.</p>
      <div className="settings-targets">
        <div className="target-columns">
          <span>Provider</span>
          <span>Min</span>
          <span>Max</span>
        </div>
        {providers.map((id) => (
          <div key={id}>
            <Provider id={id} detail={id === "*" ? "Fallback" : `${active.get(id) ?? 0} active now`} />
            <Limit id={id} limit="min" value={targets.effective[id]?.min} />
            <Limit id={id} limit="max" value={targets.effective[id]?.max} />
          </div>
        ))}
      </div>
      <p>Leave both limits blank to use the default. A blank default means no target.</p>
      <div className="settings-actions">
        <button type="submit" className="btn">
          <Icon name="check" /> Save targets
        </button>
        <button type="button" onClick={() => save(() => update(null))}>
          <Icon name="undo" /> Reset to defaults
        </button>
      </div>
      <div className="settings-defaults">
        <span title="SUBSCRIPTION_TARGET">Server defaults</span>
        {targets.envFallback
          ? Object.entries(targets.envFallback).map(([id, range]) => (
              <span key={id} data-provider={id}>
                <i className="provider-dot" />
                {id === "*" ? "Default" : providerLabel(id)}{" "}
                <b>
                  {range.min}–{range.max}
                </b>
              </span>
            ))
          : "Not set"}
      </div>
    </form>
  );
}
