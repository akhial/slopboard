import { useId, useState } from "react";
import type { CodexSpeed, LiveEvent, ModelRow, SpeedUsage } from "../shared/api.ts";
import { codexSpeed } from "../shared/codex.ts";
import { Icon } from "./art.tsx";
import { go, hrefFor } from "./data.ts";
import { compact, count, full, pct } from "./format.ts";
import "./codex-speed.css";

export const SPEED_LABELS = {
  standard: "Standard",
  fast: "Fast",
  ultrafast: "Ultrafast",
  flex: "Flex",
  auto: "Auto",
  other: "Other",
  unknown: "Unknown",
} satisfies Record<CodexSpeed, string>;

const modes = Object.keys(SPEED_LABELS) as CodexSpeed[];
type SpeedModel = Pick<ModelRow, "model" | "displayName" | "codexSpeeds">;

function SpeedMark({ speed }: { speed: CodexSpeed }) {
  const arrows = speed === "ultrafast" ? 3 : speed === "fast" ? 2 : speed === "standard" ? 1 : 0;
  return (
    <svg className="speed-mark" viewBox="0 0 26 16" fill="currentColor" aria-hidden="true">
      {arrows === 0 ? (
        <circle cx="13" cy="8" r="4" fill="none" stroke="currentColor" strokeWidth="2" />
      ) : (
        [0, 7, 14]
          .slice(0, arrows)
          .map((x) => <path key={x} transform={`translate(${(3 - arrows) * 3.5 + x} 0)`} d="M1 1h5l5 7-5 7H1l5-7z" />)
      )}
    </svg>
  );
}

const stages = [
  ["requested", "Requested"],
  ["forwarded", "Forwarded"],
  ["reported", "Reported"],
] as const;
type Stage = (typeof stages)[number][0];
type SpeedTotal = Pick<SpeedUsage, "speed" | "requests" | "tokens" | "firstTokenMs" | "timedRequests">;

function sumSpeeds(usage: SpeedUsage[], stage: Stage) {
  const groups = new Map<CodexSpeed, SpeedTotal>();
  for (const row of usage) {
    const speed = row[stage];
    const group = groups.get(speed) ?? { speed, requests: 0, tokens: 0, firstTokenMs: 0, timedRequests: 0 };
    group.requests += row.requests;
    group.tokens += row.tokens;
    group.firstTokenMs += row.firstTokenMs;
    group.timedRequests += row.timedRequests;
    groups.set(speed, group);
  }
  return modes.flatMap((speed) => groups.get(speed) ?? []);
}

function speedNote(usage: SpeedUsage[], stage: Stage, total: number) {
  if (usage.every((row) => row[stage] === "unknown")) {
    return {
      requested: "No requested tier was recorded.",
      forwarded: "The proxy recorded no forwarded tier.",
      reported: "Codex reported no tier.",
    }[stage];
  }
  let priority = 0;
  let standard = 0;
  let reported = 0;
  for (const row of usage) {
    reported += row.confirmed;
    if (row.requested === "fast" || row.requested === "ultrafast") {
      priority += row.requests;
      if (row.reported === "standard") standard += row.requests;
    }
  }
  if (standard === priority && priority > 1) {
    return `Codex reported Standard for all ${full(priority)} Fast or Ultrafast requests.`;
  }
  if (standard) {
    return priority === 1
      ? "Codex reported Standard for the only Fast or Ultrafast request."
      : `Codex reported Standard for ${full(standard)} of ${full(priority)} Fast or Ultrafast requests.`;
  }
  return `Fast is the priority tier. Codex reported a tier for ${full(reported)} of ${full(total)} requests.`;
}

function FirstToken({ row }: { row: SpeedTotal }) {
  if (!row.timedRequests) return <span title="No first token timing">—</span>;
  const ms = row.firstTokenMs / row.timedRequests;
  return (
    <span title={`Mean time to first token across ${full(row.timedRequests)} timed requests`}>
      {ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`}
    </span>
  );
}

const ticks = Array.from({ length: 61 }, (_, i) => -120 + i * 4);

function SpeedDial({ rows, total }: { rows: SpeedTotal[]; total: number }) {
  const fast = rows.find((r) => r.speed === "fast")?.requests ?? 0;
  const ultra = rows.find((r) => r.speed === "ultrafast")?.requests ?? 0;
  const share = (fast + ultra) / total;
  const known = rows.some((r) => ["standard", "fast", "ultrafast", "flex", "auto"].includes(r.speed));
  return (
    <div className="speed-dial">
      <svg viewBox="0 0 200 158" aria-hidden="true">
        <g fill="none" strokeWidth="11" transform="rotate(150 100 100)">
          <circle cx="100" cy="100" r="90" pathLength="150" stroke="var(--line-2)" strokeDasharray="100 150" />
          <circle
            cx="100"
            cy="100"
            r="90"
            pathLength="150"
            stroke="var(--fast-fill)"
            strokeDasharray={`${100 * share} 150`}
          />
          <circle
            cx="100"
            cy="100"
            r="90"
            pathLength="150"
            stroke="var(--ultra-fill)"
            strokeDasharray={`${(100 * ultra) / total} 150`}
            strokeDashoffset={(-100 * fast) / total}
          />
        </g>
        {ticks.map((angle) => (
          <path
            key={angle}
            transform={`rotate(${angle} 100 100)`}
            d={angle % 20 === 0 ? "M100 21v8" : "M100 21v4"}
            stroke="var(--faint)"
            strokeWidth={angle % 20 === 0 ? 1.6 : 0.8}
          />
        ))}
        {known && (
          <path
            transform={`rotate(${240 * share - 120} 100 100)`}
            d="M100 1v18"
            stroke="var(--fg)"
            strokeWidth="3"
            strokeLinecap="round"
          />
        )}
      </svg>
      <div>
        <b>{known ? pct(share) : "—"}</b>
        <span>Fast + Ultrafast</span>
      </div>
      <small>{known ? `${count(fast + ultra)} of ${count(total)} requests` : "No speed reported"}</small>
    </div>
  );
}

export function CodexSpeeds({ models, profile = false }: { models: SpeedModel[]; profile?: boolean }) {
  const [modelId, setModelId] = useState("");
  const [stage, setStage] = useState<Stage>("requested");
  const available = models.filter((m) => m.codexSpeeds.length > 0);
  const selected = available.find((m) => m.model === modelId);
  const usage = selected ? selected.codexSpeeds : available.flatMap((model) => model.codexSpeeds);
  const rows = sumSpeeds(usage, stage);
  const total = rows.reduce((sum, r) => sum + r.requests, 0);
  if (!total) return null;
  return (
    <section className="panel speed-report" aria-label="Codex speed">
      <header>
        <div>
          <h2>
            <Icon name="gauge" />
            Codex speed
          </h2>
          <p>
            {full(total)} successful {total === 1 ? "request" : "requests"}
          </p>
        </div>
        {available.length > 1 ? (
          <label className="speed-picker">
            <Icon name="layers" />
            <select aria-label="Codex model" value={selected?.model ?? ""} onChange={(e) => setModelId(e.target.value)}>
              <option value="">All Codex models</option>
              {available.map((m) => (
                <option key={m.model} value={m.model}>
                  {m.displayName}
                </option>
              ))}
            </select>
            <Icon name="chevron" />
          </label>
        ) : (
          <b className="speed-model">{available[0]?.displayName}</b>
        )}
      </header>
      <div className="u-mode" role="group" aria-label="Codex service tier">
        {stages.map(([id, label]) => (
          <button key={id} type="button" aria-pressed={stage === id} onClick={() => setStage(id)}>
            {label}
          </button>
        ))}
      </div>
      <div className="speed-body">
        <SpeedDial rows={rows} total={total} />
        <div className="speed-breakdown">
          <div className="speed-grid speed-head" aria-hidden="true">
            <span>Speed</span>
            <span>Request share</span>
            <span>Requests</span>
            <span>Tokens</span>
            <span>Avg first token</span>
          </div>
          {rows.map((row) => {
            const fraction = row.requests / total;
            return (
              <div className="speed-grid speed-row" data-speed={row.speed} key={row.speed}>
                <b>
                  <SpeedMark speed={row.speed} />
                  {SPEED_LABELS[row.speed]}
                </b>
                <span className="speed-share">
                  <i>
                    <i style={{ width: `${100 * fraction}%` }} />
                  </i>
                  {pct(fraction)}
                  <span className="sr-only"> of requests</span>
                </span>
                <span title={full(row.requests)}>
                  {count(row.requests)}
                  <span className="speed-unit"> requests</span>
                </span>
                <span title={full(row.tokens)}>
                  {compact(row.tokens)}
                  <span className="speed-unit"> tokens</span>
                </span>
                <span>
                  <FirstToken row={row} />
                  <span className="speed-unit"> avg first token</span>
                </span>
              </div>
            );
          })}
        </div>
      </div>
      <div className="speed-note">
        <p>{speedNote(usage, stage, total)}</p>
        <a
          href={hrefFor(
            profile
              ? { profile: "activity", providers: ["codex"] }
              : { view: "usage", usage: "requests", providers: ["codex"] },
          )}
          onClick={go}
        >
          View Codex requests <Icon name="open" />
        </a>
      </div>
    </section>
  );
}

function tierLabel(tier: string) {
  const speed = codexSpeed(tier);
  return speed === "other" ? tier : SPEED_LABELS[speed];
}

export function RequestSpeed({ codex }: { codex: NonNullable<LiveEvent["codex"]> }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const { speed, requested, effective, reported } = codex;
  const changed = requested && requested !== "auto" && codexSpeed(requested) !== speed;
  const note = !reported && speed !== "unknown" ? "Unconfirmed" : changed ? `${tierLabel(requested)} requested` : null;
  return (
    <>
      <button
        type="button"
        className="request-speed"
        data-speed={speed}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        <span>
          <SpeedMark speed={speed} />
          {SPEED_LABELS[speed]}
          <Icon name="chevron" />
        </span>
        {note && <small>{note}</small>}
        <span className="sr-only"> Codex tier details</span>
      </button>
      <dl className="speed-trail" id={id} hidden={!open}>
        {(
          [
            ["Requested", requested],
            ["Forwarded", effective],
            ["Reported", reported],
          ] as const
        ).map(([label, tier]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>
              {tier ? (
                <>
                  <b>{tierLabel(tier)}</b> {tierLabel(tier).toLowerCase() !== tier && <code>{tier}</code>}
                </>
              ) : (
                "Not recorded"
              )}
            </dd>
          </div>
        ))}
      </dl>
    </>
  );
}
