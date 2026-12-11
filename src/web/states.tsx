// What the page shows when there is no board to show, or nothing on it.

import type { Board, RangeKey } from "../shared/api.ts";
import { go, hrefFor, providerLabel, rangeInfo, RANGES } from "./data.ts";

export function Loading() {
  return (
    <main className="state state-loading" aria-busy="true">
      <h2>Loading Slopboard…</h2>
      <p>Checking the latest usage.</p>
    </main>
  );
}

export function Down({ error, onRetry, loading }: { error: string; onRetry: () => void; loading: boolean }) {
  return (
    <main className="state state-down">
      <h2>Connection lost</h2>
      <p>Can't reach the server right now. It will retry on its own every few seconds, or you can mash the button like it's a 429.</p>
      <pre className="state-error" role="alert">
        {error}
      </pre>
      <button type="button" className="btn" onClick={onRetry} disabled={loading}>
        {loading ? "Retrying…" : "Retry now"}
      </button>
    </main>
  );
}

/** Day one: the store is empty, nobody has made a request through the proxy yet. */
export function DayOne({ board }: { board: Board }) {
  const keys = board.people.filter((p) => !p.unassigned).length;
  return (
    <section className="state state-empty" aria-labelledby="empty-title">
      <h2 id="empty-title">Waiting at the starting line</h2>
      <p>
        No requests have crossed the proxy yet.{" "}
        {keys > 0
          ? `${keys} ${keys === 1 ? "person has a key and hasn't touched it" : "people have keys and haven't touched them"}. `
          : null}
        The first person to use tokens takes pole position.{" "}
        {board.collectorLagSeconds === null
          ? "(Fair warning: the collector hasn't checked in yet either, so it might not be your fault.)"
          : "The collector is awake and watching the wire."}
      </p>
      <ul className="state-steps">
        <li>
          <b>1</b> Point Claude Code or Codex at the shared proxy.
        </li>
        <li>
          <b>2</b> Ask it to refactor something that already worked.
        </li>
        <li>
          <b>3</b> Watch your name climb the board within a minute.
        </li>
      </ul>
    </section>
  );
}

/** The store has history, but nobody did anything in the selected range (or provider filter). */
export function QuietRange({ range, providers = null }: { range: RangeKey; providers?: readonly string[] | null }) {
  const info = rangeInfo(range);
  const wider = RANGES.filter((r) => RANGES.findIndex((x) => x.key === r.key) > RANGES.findIndex((x) => x.key === range));
  const filtered = providers && providers.length > 0 ? providers.map(providerLabel).join(" + ") : null;
  return (
    <section className="state state-quiet" aria-labelledby="quiet-title">
      <h2 id="quiet-title">Zero activity {info.phrase}</h2>
      <p>
        {filtered
          ? `Not a single ${filtered} request in this window, so the podium stays empty.`
          : "Not a single request in this window, so the podium stays empty. Either everyone is writing code by hand or the Wi-Fi died."}
      </p>
      {filtered || wider.length > 0 ? (
        <p className="state-links">
          Try another view{" "}
          {filtered ? (
            <a className="btn btn-small" href={hrefFor({ providers: null })} onClick={go}>
              All providers
            </a>
          ) : null}
          {wider.map((r) => (
            <a key={r.key} className="btn btn-small" href={hrefFor({ range: r.key })} onClick={go}>
              {r.label}
            </a>
          ))}
        </p>
      ) : null}
    </section>
  );
}
