import { useEffect, useRef, useState } from "react";
import {
  type AdminState,
  type AdminTargetMap,
  type AdminTargetRange,
  type RotationBudgetEstimate,
  recommendedSlotsForTarget,
} from "../shared/api.ts";
import { adminRequest } from "./admin.ts";
import { Icon } from "./art.tsx";
import { providerLabel } from "./data.ts";
import { dayLabel } from "./format.ts";
import { field, Provider, type Save, submit } from "./settings-controls.tsx";

const sources = { db: "Database override", env: "Server defaults", none: "No targets set" };

const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 0,
}).format;

function draftFrom(range?: AdminTargetRange) {
  return {
    min: range ? String(range.min) : "",
    max: range ? String(range.max) : "",
    budget: !!range?.budget,
    monthlyUsd: String(range?.budget?.monthlyUsd ?? ""),
    maxGapDays: String(range?.budget?.maxGapDays ?? 1),
  };
}

type Draft = ReturnType<typeof draftFrom>;
type DraftMap = Record<string, Draft>;

function draftsFrom(effective: AdminTargetMap, providers: readonly string[]): DraftMap {
  return Object.fromEntries(providers.map((id) => [id, draftFrom(effective[id])]));
}

function hasChanges(draft: Draft, saved: Draft) {
  return (
    draft.min !== saved.min ||
    draft.max !== saved.max ||
    draft.budget !== saved.budget ||
    (draft.budget && (draft.monthlyUsd !== saved.monthlyUsd || draft.maxGapDays !== saved.maxGapDays))
  );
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
  range: AdminTargetRange | null,
  totalSlots: number,
): { tone: "warn" | "ok" | "muted"; text: string; warning?: string } | null {
  if (!range) return null;
  const advice = recommendedSlotsForTarget(range.min, range.max);
  if (!advice) return null;

  const slotRange = formatSlotRange(advice.minSlots, advice.idealSlots);
  const overlapHint = advice.needsOverlapBand ? ` · raise max to ${range.min + 1} for overlap` : "";

  if (id === "*") {
    return {
      tone: advice.needsOverlapBand ? "warn" : "muted",
      warning: advice.needsOverlapBand ? "No overlap" : undefined,
      text: `Needs ${slotRange} total slots per provider for 5-reset rotation${overlapHint}`,
    };
  }

  if (totalSlots < advice.minSlots) {
    const addMin = advice.minSlots - totalSlots;
    const addMax = advice.idealSlots - totalSlots;
    const delta = addMin === addMax ? `+${addMin}` : `+${addMin} to +${addMax}`;
    return {
      tone: "warn",
      warning: "Add slots",
      text: `Provision ${slotRange} slots (${delta}) for 5-reset rotation${overlapHint}`,
    };
  }

  if (advice.needsOverlapBand) {
    return {
      tone: "warn",
      warning: "No overlap",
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
  value: string;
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
    <div className="target-field">
      <label htmlFor={`target-${id}-${limit}`}>{limit === "min" ? "Minimum" : "Maximum"}</label>
      <div className="settings-limit">
        <button type="button" aria-label={`Decrease ${label}`} onClick={() => step("down")}>
          <Icon name="minus" />
        </button>
        <input
          ref={input}
          id={`target-${id}-${limit}`}
          type="number"
          inputMode="numeric"
          min={1}
          max={500}
          name={`${id}.${limit}`}
          aria-label={label}
          value={value}
          onChange={(event) => onDraft(event.currentTarget.value)}
          placeholder="–"
        />
        <button type="button" aria-label={`Increase ${label}`} onClick={() => step("up")}>
          <Icon name="plus" />
        </button>
      </div>
    </div>
  );
}

function BudgetSummary({
  estimate,
  changed,
  newRate,
}: {
  estimate?: RotationBudgetEstimate;
  changed: boolean;
  newRate: boolean;
}) {
  if (changed) {
    return (
      <p role="status">
        {newRate && "Saving recalculates up to 12 months of carryover at the new amount. "}
        Save targets to update the forecast.
      </p>
    );
  }
  if (!estimate) return <p className="target-warning">No priced accounts to plan for this provider.</p>;

  const { availableUsd, plannedUsd, days, overlapDays, shortfallDays, longestGapDays, firstBreach } = estimate;
  const atTarget = days - overlapDays - shortfallDays;
  return (
    <section className="target-forecast">
      <div className="settings-line">
        <h3>
          <Icon name="activity" /> {days}-day forecast
        </h3>
        {firstBreach && (
          <span className="target-warning">
            <Icon name="alert" /> Gap limit exceeded on{" "}
            <time dateTime={firstBreach}>
              {dayLabel(firstBreach, false)} {firstBreach.slice(0, 4)}
            </time>
          </span>
        )}
      </div>
      <div className="forecast-body">
        <dl>
          <div>
            <dt>Available now</dt>
            <dd className={availableUsd < 0 ? "target-warning" : undefined}>{dollars(availableUsd)}</dd>
          </div>
          <div>
            <dt>Planned spend</dt>
            <dd>{dollars(plannedUsd)}</dd>
          </div>
          <div>
            <dt>Longest gap</dt>
            <dd>
              {longestGapDays} {longestGapDays === 1 ? "day" : "days"}
            </dd>
          </div>
        </dl>
        <div className="forecast-coverage">
          <div className="coverage-bar" aria-hidden="true">
            <i style={{ flex: atTarget }} />
            <i style={{ flex: overlapDays }} />
            <i style={{ flex: shortfallDays }} />
          </div>
          <div className="coverage-key">
            <span>
              <b>{atTarget}</b> {atTarget === 1 ? "day" : "days"} at target
            </span>
            <span>
              <b>{overlapDays}</b> above
            </span>
            <span>
              <b>{shortfallDays}</b> below
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}

function warning(label: string) {
  return (
    <span className="settings-pill target-warning">
      <Icon name="alert" /> {label}
    </span>
  );
}

function TargetStatus({
  changed,
  draft,
  estimate,
  advice,
}: {
  changed: boolean;
  draft: Draft;
  estimate?: RotationBudgetEstimate;
  advice: ReturnType<typeof slotAdviceFor>;
}) {
  if (changed)
    return (
      <span className="settings-pill">
        <Icon name="edit" /> Unsaved
      </span>
    );
  if (!draft.budget) {
    if (advice?.warning) return warning(advice.warning);
    return <small>{draft.min ? "Range only" : advice ? "Uses default" : "No target"}</small>;
  }
  if (!estimate) return warning("No forecast");
  if (estimate.firstBreach) return warning(`${estimate.longestGapDays}-day gap`);
  if (estimate.availableUsd < 0) return warning("Over budget");
  return (
    <span className="settings-pill target-ok">
      <Icon name="check" /> Within limit
    </span>
  );
}

function BudgetFields({ id, draft, onDraft }: { id: string; draft: Draft; onDraft: (patch: Partial<Draft>) => void }) {
  const name = providerLabel(id);
  return (
    <div className="target-group">
      <label className="settings-check">
        <input
          type="checkbox"
          aria-label={`${name} five-reset budget`}
          checked={draft.budget}
          onChange={(event) => onDraft({ budget: event.currentTarget.checked })}
        />
        Five-reset budget
      </label>
      {draft.budget ? (
        <>
          <label>
            Monthly budget
            <span className="target-amount">
              <span aria-hidden="true">$</span>
              <input
                type="number"
                name={`${id}.monthlyUsd`}
                aria-label={`${name} monthly budget (USD)`}
                inputMode="decimal"
                required
                min="0.01"
                max="1000000"
                step="any"
                value={draft.monthlyUsd}
                onChange={(event) => onDraft({ monthlyUsd: event.currentTarget.value })}
              />
            </span>
          </label>
          <label>
            Max gap (days)
            <input
              type="number"
              name={`${id}.maxGapDays`}
              aria-label={`${name} max gap (days)`}
              inputMode="numeric"
              required
              min="0"
              max="31"
              value={draft.maxGapDays}
              onChange={(event) => onDraft({ maxGapDays: event.currentTarget.value })}
            />
          </label>
        </>
      ) : (
        <p>Enable a budget to limit purchases to one-month terms with five usable weekly resets.</p>
      )}
    </div>
  );
}

function ResetTargets({ defaults, onReset }: { defaults: AdminTargetMap | null; onReset: () => void }) {
  return (
    <div className="settings-line target-reset">
      <div>
        <div className="settings-defaults">
          <b title="SUBSCRIPTION_TARGET">Server defaults</b>
          {defaults
            ? Object.entries(defaults).map(([provider, limits]) => (
                <span key={provider} data-provider={provider}>
                  <i className="provider-dot" />
                  {provider === "*" ? "Default" : providerLabel(provider)}{" "}
                  <b>{formatSlotRange(limits.min, limits.max)}</b>
                </span>
              ))
            : "Not set"}
        </div>
        <small>Resetting immediately replaces all provider targets and budgets.</small>
      </div>
      <button type="button" onClick={onReset}>
        <Icon name="undo" /> Reset to defaults
      </button>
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
  const [drafts, setDrafts] = useState<DraftMap>(() => draftsFrom(targets.effective, providers));
  useEffect(() => {
    setDrafts(draftsFrom(targets.effective, [...targets.providers, "*"]));
  }, [targets.effective, targets.providers]);

  const setDraft = (id: string, patch: Partial<Draft>) =>
    setDrafts((prev) => ({ ...prev, [id]: { ...prev[id]!, ...patch } }));

  const update = async (ranges: AdminTargetMap | null) => {
    await adminRequest("/targets", "PUT", { targets: ranges });
    return ranges ? "Planner targets saved." : "Planner targets reset to the server default.";
  };
  const apply = submit((data, form) =>
    save(async () => {
      const ranges: AdminTargetMap = {};
      for (const provider of providers) {
        const min = Number(field(data, `${provider}.min`));
        const max = Number(field(data, `${provider}.max`));
        const withBudget = data.has(`${provider}.monthlyUsd`);
        if (!min && !max && !withBudget) continue;
        if (!min || !max || min > max) {
          const input = form.elements.namedItem(`${provider}.${min ? "max" : "min"}`) as HTMLInputElement;
          const row = input.closest("details");
          if (row) row.open = true;
          input.focus();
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
    <form className="panel settings-plan" onSubmit={apply}>
      <div className="settings-line target-header">
        <h2>Provider targets</h2>
        <button type="submit" className="btn">
          <Icon name="check" /> Save targets
        </button>
      </div>
      <div className="settings-targets">
        <div className="target-columns" aria-hidden="true">
          <span>Provider</span>
          <span>Active target</span>
          <span>Monthly budget</span>
          <span>Status</span>
        </div>
        {providers.map((id) => {
          const activeCount = active.get(id) ?? 0;
          const totalCount = total.get(id) ?? 0;
          const saved = draftFrom(targets.effective[id]);
          const draft = drafts[id] ?? saved;
          const changed = hasChanges(draft, saved);
          const estimate = state.cardForecast?.budgets?.[id];
          const fallback = id !== "*" && !draft.min && !draft.max && !draft.budget;
          const range = parseDraftRange(fallback ? drafts["*"] : draft);
          const advice = draft.budget ? null : slotAdviceFor(id, range, totalCount);
          const detail =
            id === "*"
              ? "Fallback & reset"
              : `${activeCount} active now · ${totalCount} ${totalCount === 1 ? "slot" : "slots"}`;
          return (
            <details
              className="target-row"
              key={id}
              onInvalid={(event) => {
                event.currentTarget.open = true;
              }}
            >
              <summary>
                <Provider id={id} detail={detail} />
                <span className="target-range" data-blank={!range || undefined}>
                  <span className="sr-only">Active target </span>
                  {range ? formatSlotRange(range.min, range.max) : "—"}
                  {fallback && range && <small>default</small>}
                </span>
                <span className="target-money" data-blank={!draft.budget || !draft.monthlyUsd || undefined}>
                  <span className="sr-only">Monthly budget </span>
                  {draft.budget && draft.monthlyUsd ? dollars(Number(draft.monthlyUsd)) : "—"}
                </span>
                <span className="target-status">
                  <TargetStatus changed={changed} draft={draft} estimate={estimate} advice={advice} />
                </span>
                <Icon name="chevron" />
              </summary>
              <div className="target-editor">
                <div className="target-controls">
                  <div className="target-group">
                    <h3>Active accounts</h3>
                    <Limit id={id} limit="min" value={draft.min} onDraft={(min) => setDraft(id, { min })} />
                    <Limit id={id} limit="max" value={draft.max} onDraft={(max) => setDraft(id, { max })} />
                  </div>
                  {id === "*" ? (
                    <p>Providers with both limits blank use this range. Leave it blank for no target.</p>
                  ) : (
                    <BudgetFields id={id} draft={draft} onDraft={(patch) => setDraft(id, patch)} />
                  )}
                </div>
                {draft.budget && (
                  <BudgetSummary
                    estimate={estimate}
                    changed={changed}
                    newRate={saved.budget && draft.monthlyUsd !== saved.monthlyUsd}
                  />
                )}
                {advice && (
                  <p className="target-advice" data-tone={advice.tone}>
                    {advice.text}
                  </p>
                )}
                {id === "*" && <ResetTargets defaults={targets.envFallback} onReset={() => save(() => update(null))} />}
              </div>
            </details>
          );
        })}
      </div>
      <div className="settings-line target-notes">
        <details>
          <summary>
            <Icon name="chevron" /> How planning works
          </summary>
          <p>
            <b>Active accounts.</b> The minimum is the target. The maximum caps overlap and extra accounts. Leave both
            blank to use the default range.
          </p>
          <p>
            <b>Five-reset budget.</b> The planner only recommends one-month purchases with five usable weekly resets.
            Unused funds carry forward for up to 12 UTC months. Changing the amount recalculates that balance.
          </p>
          <p>
            <b>Max gap.</b> Choose how many consecutive days the active count may fall below the minimum. A warning
            flags longer gaps.
          </p>
        </details>
        <span className="settings-source">
          <Icon name="database" /> {sources[targets.source]}
        </span>
      </div>
    </form>
  );
}
