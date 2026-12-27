import { useEffect, useRef, useState } from "react";
import {
  type AdminState,
  type AdminTargetMap,
  type RotationBudgetEstimate,
  recommendedSlotsForTarget,
} from "../shared/api.ts";
import { adminRequest } from "./admin.ts";
import { Icon } from "./art.tsx";
import { providerLabel } from "./data.ts";
import { field, Provider, type Save, submit } from "./settings-controls.tsx";

const sources = { db: "Database override", env: "Server defaults", none: "No targets set" };

type DraftMap = Record<string, { min: string; max: string; budget: boolean }>;

function draftsFrom(effective: AdminTargetMap, providers: readonly string[]): DraftMap {
  const next: DraftMap = {};
  for (const id of providers) {
    const range = effective[id];
    next[id] = {
      min: range ? String(range.min) : "",
      max: range ? String(range.max) : "",
      budget: !!range?.budget,
    };
  }
  return next;
}

function parseDraftRange(entry: { min: string; max: string } | undefined): { min: number; max: number } | null {
  if (!entry) return null;
  const minText = entry.min.trim();
  const maxText = entry.max.trim();
  if (!minText || !maxText) return null;
  const min = Number(minText);
  const max = Number(maxText);
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min) return null;
  return { min, max };
}

function formatSlotRange(minSlots: number, idealSlots: number): string {
  return minSlots === idealSlots ? `${minSlots}` : `${minSlots}–${idealSlots}`;
}

function slotAdviceFor(
  id: string,
  drafts: DraftMap,
  totalSlots: number,
): { tone: "warn" | "ok" | "muted"; text: string } | null {
  const own = drafts[id];
  const ownBlank = !own?.min.trim() && !own?.max.trim();
  const range = id !== "*" && ownBlank ? parseDraftRange(drafts["*"]) : parseDraftRange(own);
  if (!range) return null;
  const advice = recommendedSlotsForTarget(range.min, range.max);
  if (!advice) return null;

  const slotRange = formatSlotRange(advice.minSlots, advice.idealSlots);
  const overlapHint = advice.needsOverlapBand ? ` · raise max to ${range.min + 1} for overlap` : "";

  if (id === "*") {
    return {
      tone: advice.needsOverlapBand ? "warn" : "muted",
      text: `Needs ${slotRange} total slots per provider for 5-reset rotation${overlapHint}`,
    };
  }

  if (totalSlots < advice.minSlots) {
    const addMin = advice.minSlots - totalSlots;
    const addMax = advice.idealSlots - totalSlots;
    const delta = addMin === addMax ? `+${addMin}` : `+${addMin} to +${addMax}`;
    return {
      tone: "warn",
      text: `Provision ${slotRange} slots (${delta}) for 5-reset rotation${overlapHint}`,
    };
  }

  if (advice.needsOverlapBand) {
    return {
      tone: "warn",
      text: `Raise max to ${range.min + 1} so replacements can overlap before expiry · ${totalSlots} slots covers rotation`,
    };
  }

  if (totalSlots < advice.idealSlots) {
    return {
      tone: "ok",
      text: `${totalSlots} slots covers 5-reset rotation (${advice.idealSlots} ideal)`,
    };
  }

  return {
    tone: "ok",
    text: `${totalSlots} slots — optimal for 5-reset rotation`,
  };
}

function Limit({
  id,
  limit,
  value,
  onDraft,
}: {
  id: string;
  limit: "min" | "max";
  value?: number;
  onDraft: (next: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const label = `${id === "*" ? "Default" : providerLabel(id)} ${limit}`;
  const step = (dir: "down" | "up") => {
    const el = input.current;
    if (!el) return;
    if (dir === "down") el.stepDown();
    else el.stepUp();
    onDraft(el.value);
  };
  return (
    <div className="settings-limit">
      <button type="button" aria-label={`Decrease ${label}`} onClick={() => step("down")}>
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
        onChange={(event) => onDraft(event.currentTarget.value)}
        placeholder="–"
      />
      <button type="button" aria-label={`Increase ${label}`} onClick={() => step("up")}>
        <Icon name="plus" />
      </button>
    </div>
  );
}

function BudgetSummary({ estimate }: { estimate: RotationBudgetEstimate }) {
  const { availableUsd, plannedUsd, days, overlapDays, shortfallDays, longestGapDays, firstBreach } = estimate;
  return (
    <div className="target-advice" data-tone={firstBreach || availableUsd < 0 ? "warn" : "muted"}>
      <b>Saved plan</b> · ${availableUsd.toFixed(2)} available now · ${plannedUsd.toFixed(2)} planned over {days} days
      <br />
      {days - overlapDays - shortfallDays} days at target · {overlapDays} above · {shortfallDays} below · longest gap{" "}
      {longestGapDays}d{firstBreach && <strong> · Gap limit exceeded on {firstBreach}</strong>}
    </div>
  );
}

export function Targets({ state, save }: { state: AdminState; save: Save }) {
  const { targets, subscriptions } = state;
  const active = new Map<string, number>();
  const total = new Map<string, number>();
  // Cancelling accounts still count as active until their paid period ends; lapsed accounts remain rotation slots.
  const now = Date.now();
  for (const sub of subscriptions) {
    const provider = sub.provider.trim().toLowerCase();
    total.set(provider, (total.get(provider) ?? 0) + 1);
    if (sub.endsAt && Date.parse(sub.endsAt) <= now) continue;
    active.set(provider, (active.get(provider) ?? 0) + 1);
  }
  const providers = [...targets.providers, "*"];
  const effectiveKey = JSON.stringify(targets.effective);
  const [drafts, setDrafts] = useState<DraftMap>(() => draftsFrom(targets.effective, providers));
  useEffect(() => {
    setDrafts(draftsFrom(targets.effective, [...targets.providers, "*"]));
  }, [targets.effective, targets.providers]);

  const setDraft = (id: string, patch: Partial<DraftMap[string]>) =>
    setDrafts((prev) => ({ ...prev, [id]: { ...prev[id]!, ...patch } }));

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
        const withBudget = data.has(`${provider}.monthlyUsd`);
        if (!min && !max && !withBudget) continue;
        if (!min || !max || min > max) {
          throw new Error(
            `Enter both limits for ${provider === "*" ? "the default" : providerLabel(provider)} with the minimum no higher than the maximum.`,
          );
        }
        const range = { min, max };
        if (withBudget) {
          const monthlyUsd = Number(field(data, `${provider}.monthlyUsd`));
          const maxGapDays = Number(field(data, `${provider}.maxGapDays`));
          ranges[provider] = { ...range, budget: { monthlyUsd, maxGapDays } };
        } else ranges[provider] = range;
      }
      return update(ranges);
    }),
  );
  return (
    <form key={effectiveKey} className="panel settings-plan" onSubmit={apply}>
      <div className="settings-line">
        <h2>Active accounts</h2>
        <span className="settings-source">
          <Icon name="database" /> {sources[targets.source]}
        </span>
      </div>
      <p>
        Set the active range for each provider. With a budget, Min is the desired count and Max limits overlap and extra
        capacity.
      </p>
      <div className="settings-targets">
        <div className="target-columns">
          <span>Provider</span>
          <span>Min</span>
          <span>Max</span>
        </div>
        {providers.map((id) => {
          const activeCount = active.get(id) ?? 0;
          const totalCount = total.get(id) ?? 0;
          const enabled = drafts[id]?.budget;
          const budget = targets.effective[id]?.budget;
          const estimate = state.cardForecast?.budgets?.[id];
          const advice = enabled ? null : slotAdviceFor(id, drafts, totalCount);
          const detail =
            id === "*"
              ? "Fallback"
              : `${activeCount} active now · ${totalCount} ${totalCount === 1 ? "slot" : "slots"}`;
          return (
            <div key={id}>
              <Provider id={id} detail={detail} />
              <Limit
                id={id}
                limit="min"
                value={targets.effective[id]?.min}
                onDraft={(next) => setDraft(id, { min: next })}
              />
              <Limit
                id={id}
                limit="max"
                value={targets.effective[id]?.max}
                onDraft={(next) => setDraft(id, { max: next })}
              />
              {id !== "*" && (
                <div className="target-budget">
                  <label className="settings-check">
                    <input
                      type="checkbox"
                      aria-label={`${providerLabel(id)} five-reset budget`}
                      checked={!!enabled}
                      onChange={(event) => setDraft(id, { budget: event.currentTarget.checked })}
                    />
                    Budget for five-reset terms only
                  </label>
                  {enabled && (
                    <>
                      <label>
                        Monthly budget (USD)
                        <input
                          type="number"
                          name={`${id}.monthlyUsd`}
                          inputMode="decimal"
                          required
                          min="0.01"
                          max="1000000"
                          step="any"
                          defaultValue={budget?.monthlyUsd}
                        />
                      </label>
                      <label>
                        Max gap (days)
                        <input
                          type="number"
                          name={`${id}.maxGapDays`}
                          inputMode="numeric"
                          required
                          min="0"
                          max="31"
                          defaultValue={budget?.maxGapDays ?? 1}
                        />
                      </label>
                      <p className="target-advice">
                        Unused funds carry forward over 12 UTC months. Only one-month terms with five usable resets
                        qualify. The planner allows up to the selected number of consecutive days below Min.
                      </p>
                      {estimate ? (
                        <BudgetSummary estimate={estimate} />
                      ) : (
                        budget && (
                          <p className="target-advice" data-tone="warn">
                            No priced accounts to plan for this provider.
                          </p>
                        )
                      )}
                    </>
                  )}
                </div>
              )}
              {advice && (
                <p className="target-advice" data-tone={advice.tone}>
                  {advice.text}
                </p>
              )}
            </div>
          );
        })}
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
