import type { CSSProperties } from "react";
import type { Board, RangeKey } from "../shared/api.ts";
import { go, hrefFor, providerLabel, rangeInfo, RANGES } from "./data.ts";

export function Loading() {
  return (
    <main className="state state-loading" aria-busy="true">
      <div className="loading-flag" aria-hidden="true">
        {[0, 1, 2, 3, 4, 5].map((column) => (
          <i key={column} style={{ "--column": column } as CSSProperties} />
        ))}
      </div>
      <h2>Loading Slopboard…</h2>
      <p>Checking the latest usage.</p>
    </main>
  );
}

export function Down({ error, onRetry, loading }: { error: string; onRetry: () => void; loading: boolean }) {
  return (
    <main className="state state-down">
      <h2>Can't reach Slopboard</h2>
      <p>Check your connection. We'll keep trying in the background.</p>
      <pre className="state-error" role="alert">
        {error}
      </pre>
      <button type="button" className="btn" onClick={onRetry} disabled={loading}>
        {loading ? "Retrying…" : "Retry now"}
      </button>
    </main>
  );
}

export function DayOne({ board }: { board: Board }) {
  const hasTeam = board.people.some((p) => !p.unassigned);
  return (
    <section className="state state-empty" aria-labelledby="empty-title">
      <h2 id="empty-title">Ready for the first lap</h2>
      <p>
        {hasTeam
          ? "Connect your coding assistant to the shared proxy with your team key."
          : "Assign a proxy key to each team member to track individual usage."}{" "}
        Send a prompt and the standings will appear here automatically.
      </p>
    </section>
  );
}

export function QuietRange({ range, providers }: { range: RangeKey; providers: Board["providers"] }) {
  const wider = RANGES.slice(RANGES.findIndex((r) => r.key === range) + 1);
  return (
    <section className="state state-quiet" aria-labelledby="quiet-title">
      <h2 id="quiet-title">No requests {rangeInfo(range).phrase}</h2>
      {providers && <p>Showing only {providers.map(providerLabel).join(" + ")} requests.</p>}
      {(providers || wider.length > 0) && (
        <nav className="state-links" aria-label="Show more activity">
          {providers && (
            <a className="btn" href={hrefFor({ providers: null })} onClick={go}>
              All providers
            </a>
          )}
          {wider.map((r) => (
            <a key={r.key} className="btn" href={hrefFor({ range: r.key })} onClick={go}>
              {r.label}
            </a>
          ))}
        </nav>
      )}
    </section>
  );
}
