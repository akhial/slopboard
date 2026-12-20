import type { Board } from "../shared/api.ts";
import { Icon } from "./art.tsx";
import { Heatmap, Timeline } from "./charts.tsx";
import { CodexSpeeds } from "./codex-speed.tsx";
import { go, hrefFor, type UsageSection } from "./data.ts";
import { compact, count, full, pct } from "./format.ts";
import { Feed, Models } from "./lists.tsx";
import { PoolStrip } from "./pools.tsx";
import { QuotaPlan, type QuotaPlanProps, ScheduleLink } from "./quota-plan.tsx";
import { TOKEN_KINDS } from "./ui.tsx";
import "./usage.css";
import "./quota-plan.css";

const sections = [
  { id: null, label: "Overview", icon: "activity" },
  { id: "quota", label: "Quota", icon: "gauge" },
  { id: "models", label: "Models", icon: "layers" },
  { id: "requests", label: "Requests", icon: "requests" },
] as const;

function TokenMix({ board }: { board: Board }) {
  const { tokens } = board.totals;
  const inputs = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  const cacheRate = inputs > 0 ? pct(tokens.cacheRead / inputs) : "–";
  let offset = 0;

  return (
    <section className="panel u-mix">
      <h2>Token mix</h2>
      <div className="u-mix-body">
        <div className="u-ring" title="Share of input tokens served from cache">
          <svg viewBox="0 0 100 100" aria-hidden="true">
            <circle cx="50" cy="50" r="44" stroke="var(--line)" />
            {TOKEN_KINDS.map(({ key }) => {
              if (!tokens[key] || !tokens.total) return null;
              const fraction = (100 * tokens[key]) / tokens.total;
              const start = offset;
              offset += fraction;
              return (
                <circle
                  key={key}
                  cx="50"
                  cy="50"
                  r="44"
                  pathLength={100}
                  className={`seg-${key}`}
                  strokeDasharray={`${fraction} ${100 - fraction}`}
                  strokeDashoffset={-start}
                />
              );
            })}
          </svg>
          <span>
            <b>{cacheRate}</b>Cache hit
          </span>
        </div>
        <dl>
          {TOKEN_KINDS.map(({ key, label, hint }) => (
            <div key={key} title={`${hint} · ${full(tokens[key])}`}>
              <dt>
                <i className={`seg-${key}`} />
                {label}
              </dt>
              <dd>{compact(tokens[key])}</dd>
              <dd>{tokens.total ? pct(tokens[key] / tokens.total) : "–"}</dd>
            </div>
          ))}
        </dl>
      </div>
      <p className="u-caption">
        {tokens.reasoning
          ? `${compact(tokens.reasoning)} reasoning tokens included in output`
          : "Output includes any reasoning tokens."}
      </p>
    </section>
  );
}

function Overview({ board }: { board: Board }) {
  const t = board.totals;
  return (
    <>
      <Timeline board={board} key={board.range}>
        <dl className="u-summary">
          <div title="Tokens per minute over the last 10 minutes">
            <dt>Tokens/min</dt>
            <dd>{compact(t.tokensPerMinuteNow)}</dd>
          </div>
          <div>
            <dt>Requests</dt>
            <dd>{count(t.requests)}</dd>
          </div>
          <div>
            <dt>Failed</dt>
            <dd>{count(t.failedRequests)}</dd>
          </div>
          <div>
            <dt>People</dt>
            <dd>{count(t.people)}</dd>
          </div>
          <div>
            <dt>Threads</dt>
            <dd>{count(t.threads)}</dd>
          </div>
          <div>
            <dt>Subagents</dt>
            <dd>{count(t.subagents)}</dd>
          </div>
        </dl>
      </Timeline>
      <div className="u-insights">
        <TokenMix board={board} />
        <Heatmap board={board} />
      </div>
    </>
  );
}

export function Usage({ board, section, ...planProps }: QuotaPlanProps & { section: UsageSection }) {
  const { plan } = planProps;
  return (
    <div className="usage-view">
      <nav className="u-tabs" aria-label="Usage reports">
        {sections.map(({ id, label, icon }) => (
          <a key={label} href={hrefFor({ usage: id })} onClick={go} aria-current={section === id ? "page" : undefined}>
            <Icon name={icon} />
            {label}
            {id === "quota" && plan.urgent && <i className="quota-dot" role="img" aria-label="Needs attention" />}
          </a>
        ))}
      </nav>
      {section === "quota" ? (
        <>
          <PoolStrip board={board}>
            <ScheduleLink plan={plan} />
          </PoolStrip>
          <QuotaPlan board={board} {...planProps} />
        </>
      ) : section === "models" ? (
        <>
          <CodexSpeeds
            models={board.models}
            quotaHref={board.codexAttribution ? hrefFor({ view: "spending", spending: "codex" }) : undefined}
          />
          <Models board={board} />
        </>
      ) : section === "requests" ? (
        <Feed board={board} />
      ) : (
        <Overview board={board} />
      )}
    </div>
  );
}
