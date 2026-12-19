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

function sumSpeeds(models: SpeedModel[]) {
  const groups = new Map<CodexSpeed, SpeedUsage>();
  for (const model of models) {
    for (const row of model.codexSpeeds) {
      const group = groups.get(row.speed);
      if (!group) {
        groups.set(row.speed, { ...row });
        continue;
      }
      group.requests += row.requests;
      group.tokens += row.tokens;
      group.confirmed += row.confirmed;
      group.firstTokenMs += row.firstTokenMs;
      group.timedRequests += row.timedRequests;
    }
  }
  return modes.flatMap((speed) => groups.get(speed) ?? []);
}

function FirstToken({ row }: { row: SpeedUsage }) {
  if (!row.timedRequests) return <span title="No first token timing">—</span>;
  const ms = row.firstTokenMs / row.timedRequests;
  return (
    <span title={`Mean time to first token across ${full(row.timedRequests)} timed requests`}>
      {ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`}
    </span>
  );
}

const ticks = Array.from({ length: 61 }, (_, i) => -120 + i * 4);

function SpeedDial({ rows, total }: { rows: SpeedUsage[]; total: number }) {
  const fast = rows.find((r) => r.speed === "fast")?.requests ?? 0;
  const ultra = rows.find((r) => r.speed === "ultrafast")?.requests ?? 0;
  const share = (fast + ultra) / total;
  const known = rows.some((r) => ["standard", "fast", "ultrafast", "flex"].includes(r.speed));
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
  const available = models.filter((m) => m.codexSpeeds.length > 0);
  const selected = available.find((m) => m.model === modelId);
  const rows = sumSpeeds(selected ? [selected] : available);
  const total = rows.reduce((sum, r) => sum + r.requests, 0);
  if (!total) return null;
  const confirmed = rows.reduce((sum, r) => sum + r.confirmed, 0);
  const allUnknown = rows.every((row) => row.speed === "unknown");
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
                <b title={`Codex confirmed ${full(row.confirmed)} of ${full(row.requests)} tiers`}>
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
        <p>
          {allUnknown
            ? "The proxy recorded no usable speed information for these requests."
            : confirmed === total
              ? "Fast is the priority tier. All tiers confirmed by Codex."
              : `Fast is the priority tier. Codex confirmed ${full(confirmed)} of ${full(total)} tiers. The rest use request data where available.`}
        </p>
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
