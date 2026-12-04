// Everything around the board: demo bar, masthead with range switcher and theme toggle, ticker,
// warnings, footer.

import type { Board } from "../shared/api.ts";
import { boardHref, go, hrefFor, providerLabel, RANGES, REFRESH_MS, sameProviders, toggleProvider, useNow } from "./data.ts";
import type { UrlState } from "./data.ts";
import { ago, clockFor, duration, usd } from "./format.ts";
import { SCENARIOS } from "./mock.ts";
import { useTheme } from "./theme.ts";
import type { ThemeChoice } from "./theme.ts";
import { Cutout, Doodle, Icon } from "./art.tsx";
import type { IconName } from "./art.tsx";
import { castOf } from "./ui.tsx";

/** Common snapshot metadata shared by both the main board and per-user pages. */
export interface PageMeta {
  generatedAt: string;
  timezone: string;
  collectorLagSeconds: number | null;
  providers: readonly string[] | null;
  availableProviders: readonly string[];
}

export interface PageStatus {
  meta: PageMeta | null;
  error: string | null;
  loading: boolean;
  fetchedAt: number | null;
}

export function DemoBar({ url }: { url: UrlState }) {
  return (
    <aside className="demo" aria-label="Demo mode">
      <strong>Demo mode</strong>
      <span className="demo-note">Fake suspects, fake receipts.</span>
      <nav className="demo-links" aria-label="Demo scenario">
        {SCENARIOS.map((s) => (
          <a key={s.key} href={hrefFor({ scenario: s.key })} onClick={go} aria-current={url.scenario === s.key ? "page" : undefined} title={s.hint}>
            {s.label}
          </a>
        ))}
      </nav>
    </aside>
  );
}

// Collector lag thresholds, from the contract: the collector polls every few seconds, so a
// minute without a successful pull means it is behind and five minutes means the data is stale.
const LAGGING_SECONDS = 60;
const STALE_SECONDS = 300;

export interface Health {
  level: "loading" | "live" | "lagging" | "stale" | "never" | "offline";
  label: string;
  /** Longer sentence for the warning strip, null when all is well. */
  warning: string | null;
  /** Seconds the collector is behind right now, null if unknown. */
  lag: number | null;
}

export function healthOf(status: PageStatus, now: number): Health {
  const { meta, error, fetchedAt } = status;
  if (!meta || fetchedAt === null) return { level: error ? "offline" : "loading", label: error ? "Offline" : "Loading", warning: null, lag: null };
  const sinceFetch = Math.max(0, (now - fetchedAt) / 1000);
  const lag = meta.collectorLagSeconds === null ? null : meta.collectorLagSeconds + sinceFetch;
  if (error) {
    return {
      level: "offline",
      label: "Offline",
      warning: `Lost the server. Showing the last snapshot from ${clockFor(meta.timezone).time(meta.generatedAt)} (${ago(now - fetchedAt)}); still trying to reconnect.`,
      lag,
    };
  }
  if (lag === null) {
    return { level: "never", label: "No sync", warning: "The collector has never successfully pulled from the proxy, so new requests aren't landing here yet.", lag };
  }
  if (lag > STALE_SECONDS) {
    return { level: "stale", label: "Stale", warning: `Cold leftovers: the collector last heard from the proxy ${duration(lag)} ago. Everything below is at least that old.`, lag };
  }
  if (lag > LAGGING_SECONDS) {
    return { level: "lagging", label: "Lagging", warning: `The collector is running ${duration(lag)} behind the proxy. Fresh prompts may not be on the board yet.`, lag };
  }
  return { level: "live", label: "Live", warning: null, lag };
}

const THEME_LABELS: Record<ThemeChoice, { icon: IconName; text: string; hint: string }> = {
  system: { icon: "auto", text: "Auto", hint: "Following the system setting. Click for light." },
  light: { icon: "sun", text: "Light", hint: "Light mode. Click for dark." },
  dark: { icon: "moon", text: "Dark", hint: "Dark mode. Click to follow the system setting." },
};

function ThemeToggle() {
  const [choice, next] = useTheme();
  const label = THEME_LABELS[choice];
  return (
    <button type="button" className="round-btn" onClick={next} title={label.hint} aria-label={`Theme: ${label.text}. ${label.hint}`}>
      <Icon name={label.icon} />
    </button>
  );
}

const COUNT_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];

/** "four engineers": the people who have a key, spelled out the way the copy wants it. */
function headcount(board: Board | null, noun: string): string {
  const n = board ? board.people.filter((p) => !p.unassigned).length : 0;
  if (n === 0) return `several ${noun}s`;
  return `${COUNT_WORDS[n] ?? n} ${noun}${n === 1 ? "" : "s"}`;
}

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const TAGLINES: ((board: Board | null) => string)[] = [
  (board) => `${capitalise(headcount(board, "developer"))}. One proxy. Zero shame.`,
  () => "A public record of private weakness",
  () => "Billing the flat rate to the bone",
  () => "All the compute that's fit to waste",
  () => "Your keyboard called. It misses you.",
  () => "Turning electricity into git revert",
  () => "Live from the shared subscription",
  () => "Proof nobody here reads the docs anymore",
  () => "Quantifying the death of manual typing",
  () => "Who needs craft when you have context",
  () => "Official weigh-in for the token Olympics",
  () => "Every prompt judged. None forgiven.",
  () => "Proudly subsidised by VC money",
  () => "Not a productivity metric. A cry for help.",
];

/** Today's tagline. One a day, so the board does not change its mind on every refresh. */
export function taglineFor(board: Board | null): string {
  return TAGLINES[Math.floor(Date.now() / 86_400_000) % TAGLINES.length]?.(board) ?? "";
}

function ProviderFilter({ url, status }: { url: UrlState; status: PageStatus }) {
  const meta = status.meta;
  const available = meta?.availableProviders ?? [];
  // Keep any provider named in the URL visible even if it has zero events yet.
  const extras = (url.providers ?? []).filter((p) => !available.includes(p));
  const list = [...available, ...extras];
  if (list.length < 2 && url.providers === null) return null;

  const isAll = url.providers === null;
  const pending = status.loading && !sameProviders(meta?.providers ?? null, url.providers);

  return (
    <nav className="providers" aria-label="Providers">
      <a
        href={hrefFor({ providers: null })}
        onClick={go}
        aria-pressed={isAll}
        className={isAll ? (pending ? "is-active is-pending" : "is-active") : undefined}
        title="Show all providers"
      >
        All
      </a>
      {list.map((p) => {
        const selected = !isAll && (url.providers?.includes(p) ?? false);
        const next = toggleProvider(url.providers, p, list);
        const label = providerLabel(p);
        const hint = isAll
          ? `Show only ${label}`
          : selected
            ? next === null
              ? "Reset to all providers"
              : `Remove ${label} from filter`
            : next === null
              ? `Add ${label} (shows all providers)`
              : `Add ${label} to filter`;
        const classes = ["provider-pill"];
        if (selected) classes.push("is-active");
        else if (!isAll) classes.push("is-dim");
        if (pending && selected) classes.push("is-pending");
        return (
          <a
            key={p}
            href={hrefFor({ providers: next })}
            onClick={go}
            aria-pressed={selected}
            className={classes.join(" ")}
            data-provider={p}
            title={hint}
          >
            <span className="provider-dot" aria-hidden="true" />
            {label}
          </a>
        );
      })}
    </nav>
  );
}

export function Masthead({
  url,
  status,
  boardRange,
}: {
  url: UrlState;
  status: PageStatus;
  boardRange?: string | null;
}) {
  const onPersonPage = url.personId !== null;
  return (
    <header className="masthead">
      <h1 className="wordmark" aria-label="Slopboard">
        <a href={boardHref()} onClick={go} className="wordmark-link" title="Back to Slopboard">
          <span aria-hidden="true">
            SL<span className="wordmark-o emoji">🫠</span>PBOARD
          </span>
        </a>
      </h1>
      <div className="controls">
        {onPersonPage ? (
          <a href={boardHref()} onClick={go} className="back-pill">
            ← All suspects
          </a>
        ) : null}
        <ProviderFilter url={url} status={status} />
        {!onPersonPage ? (
          <nav className="ranges" aria-label="Time range">
            {RANGES.map((r) => (
              <a
                key={r.key}
                href={hrefFor({ range: r.key })}
                onClick={go}
                aria-current={url.range === r.key ? "page" : undefined}
                className={status.loading && url.range === r.key && boardRange !== r.key ? "is-pending" : undefined}
              >
                {r.label}
              </a>
            ))}
          </nav>
        ) : null}
        <ThemeToggle />
      </div>
    </header>
  );
}

export function Alerts({ status }: { status: PageStatus }) {
  const now = useNow(5000);
  const health = healthOf(status, now);
  if (!health.warning) return null;
  return (
    <div className={`alert alert-${health.level}`} role="status">
      <span className="alert-tag" aria-hidden="true">
        {health.label}
      </span>
      <p>
        {health.warning}
        {health.level === "offline" && status.error ? <code>{status.error}</code> : null}
      </p>
    </div>
  );
}

const IDLE_HEADLINES: ((board: Board | null) => string)[] = [
  (board) => `Breaking: ${headcount(board, "engineer")} reportedly typing their own code`,
  () => "Zero tokens burned — historic restraint or broken proxy",
  () => "Trophy cabinet wide open, standards currently on the floor",
  () => "First prompt takes #1, no questions asked",
  () => "The shared subscription sits idle, tragically un-abused",
  () => "Sources confirm nobody has asked an LLM to center a div today",
  () => "All medals unclaimed — somebody blink first",
];
const DOWN_HEADLINES = [
  "Broadcast interrupted — server not answering",
  "Slopboard temporarily blind, burn tokens at will",
  "Technical difficulties — nobody panic, nobody deploy",
  "Holding pattern — retrying the server automatically",
  "Signal lost — assume whoever is quietest is currently winning",
  "Stand by — we are definitely still logging this somewhere",
];

export function Ticker({ board, down = false }: { board: Board | null; down?: boolean }) {
  let items: { key: string; emoji: string; head: string; tail: string }[] = [];
  if (board) {
    const cast = castOf(board);
    for (const a of board.awards) {
      if (a.winnerId) items.push({ key: "a" + a.id, emoji: a.emoji, head: `${a.title}: ${cast.name(a.winnerId)}`, tail: a.value ?? "" });
    }
    for (const r of board.records) {
      items.push({ key: "r" + r.id, emoji: r.emoji, head: `${r.title}: ${r.value}`, tail: r.personId ? cast.name(r.personId) : "group effort" });
    }
  }
  if (items.length === 0) items = (down ? DOWN_HEADLINES : IDLE_HEADLINES.map((line) => line(board))).map((head, i) => ({ key: "i" + i, emoji: "", head, tail: "" }));
  const row = (hidden: boolean) => (
    <ul className="ticker-row" aria-hidden={hidden || undefined}>
      {items.map((it) => (
        <li key={it.key}>
          {it.emoji ? <span className="emoji">{it.emoji}</span> : null}
          <b>{it.head}</b>
          {it.tail ? <span>{it.tail}</span> : null}
        </li>
      ))}
    </ul>
  );
  return (
    // The same facts are in the trophy cabinet and the record book below: this strip is décor.
    <div className="ticker" aria-hidden="true">
      <div className="ticker-track" style={{ animationDuration: `${Math.max(30, items.length * 7)}s` }}>
        {row(false)}
        {row(true)}
      </div>
    </div>
  );
}

/** How the dollar numbers work, as a bank-style promo nobody should click. */
export function PretendBill({ board }: { board: Board }) {
  const isSub = board.costMode === "subscription";
  const cost = board.totals.costUsd;
  const listCost = board.totals.listCostUsd;
  const multiplier = isSub && cost !== null && cost > 0 && listCost !== null && listCost > cost ? Math.round(listCost / cost) : null;
  return (
    <aside className="promo" aria-labelledby="promo-title">
      <div className="promo-text">
        <h2 id="promo-title">
          {isSub ? (
            <>
              Real
              <br />
              receipts
            </>
          ) : (
            <>
              Earn
              <br />
              nothing
            </>
          )}
        </h2>
        <p>
          {isSub ? (
            <>
              Dollar figures are actual subscription spend: each account's monthly fee split across its billing cycle (scheduled weeks plus bonus resets) and attributed by measured quota burn.
              {multiplier !== null && multiplier >= 2 && listCost !== null ? ` That's ${multiplier}× cheaper than the ${usd(listCost)} public API list rate.` : ""}{" "}
              "Unpriced" means a provider isn't metered by subscription quota yet, not that it's free.
            </>
          ) : (
            <>
              Get up to 0% APY on every token. "Fake invoice" is what all this would cost at public API list rates. Nobody pays it: we're on flat subscriptions, so the only ones losing money are the labs. "Unpriced" means we don't know a model's list rate yet, not that it's free.
            </>
          )}
        </p>
      </div>
      <div className="promo-art" aria-hidden="true">
        <Doodle name="crown" className="promo-crown" />
        <Doodle name="ticks" className="promo-ticks" />
        <Cutout name="cat-sunglasses" />
      </div>
    </aside>
  );
}

export function Footer({ meta, mock }: { meta: Pick<PageMeta, "timezone" | "generatedAt"> | null; mock: boolean }) {
  const clock = meta ? clockFor(meta.timezone) : null;
  return (
    <footer className="footer">
      <p className="footer-sign">
        Built to settle arguments nobody should be proud of winning
        <Doodle name="arrow" />
      </p>
      <p className="footer-small">
        {meta && clock ? (
          <>
            All timestamps in {meta.timezone} ({clock.offsetName}). Printed {clock.stamp(meta.generatedAt)}. Re-checked every {REFRESH_MS / 1000}s.
          </>
        ) : (
          <>Re-checked every {REFRESH_MS / 1000}s.</>
        )}
        {mock ? " Demo data — drop ?mock=1 from the URL for the actual culprits." : null}
      </p>
    </footer>
  );
}
