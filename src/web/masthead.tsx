import { useEffect, useRef } from "react";
import { boardHref, go, hrefFor, providerLabel, RANGES, REFRESH_MS, toggleProvider, useNow, VIEWS } from "./data.ts";
import type { UrlState, View } from "./data.ts";
import { ago, clockFor, duration } from "./format.ts";
import { SCENARIOS } from "./mock.ts";
import { useTheme } from "./theme.ts";
import type { ThemeChoice } from "./theme.ts";
import { Icon } from "./art.tsx";
import type { IconName } from "./art.tsx";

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
      <span className="demo-note">Sample data.</span>
      <nav className="demo-links" aria-label="Demo scenario">
        {SCENARIOS.map((s) => (
          <a
            key={s.key}
            href={hrefFor({ scenario: s.key })}
            onClick={go}
            aria-current={url.scenario === s.key ? "page" : undefined}
            title={s.hint}
          >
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
  if (!meta || fetchedAt === null)
    return { level: error ? "offline" : "loading", label: error ? "Offline" : "Loading", warning: null, lag: null };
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
    return {
      level: "never",
      label: "No sync",
      warning: "The collector has never successfully pulled from the proxy, so new requests aren't landing here yet.",
      lag,
    };
  }
  if (lag > STALE_SECONDS) {
    return {
      level: "stale",
      label: "Stale",
      warning: `Cold leftovers: the collector last heard from the proxy ${duration(lag)} ago. Everything below is at least that old.`,
      lag,
    };
  }
  if (lag > LAGGING_SECONDS) {
    return {
      level: "lagging",
      label: "Lagging",
      warning: `The collector is running ${duration(lag)} behind the proxy. Fresh prompts may not be on the board yet.`,
      lag,
    };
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

const NAV_ICONS: Record<View, IconName> = { board: "board", usage: "activity", spending: "wallet", awards: "trophy" };

export function Masthead({ url, status, refresh }: { url: UrlState; status: PageStatus; refresh: () => void }) {
  const now = useNow(5000);
  const health = healthOf(status, now);
  const last = status.fetchedAt ? `Updated ${ago(now - status.fetchedAt)}. ` : "";
  return (
    <header className="masthead">
      <div className="mast-inner shell">
        <a className="wordmark" href={hrefFor({ personId: null, view: "board" })} onClick={go}>
          <i className="checks" aria-hidden="true" />
          Slopboard
        </a>
        <nav className="main-nav" aria-label="Reports">
          {(Object.keys(VIEWS) as View[]).map((view) => (
            <a
              key={view}
              href={hrefFor({ personId: null, view })}
              onClick={go}
              aria-current={!url.personId && url.view === view ? "page" : undefined}
            >
              <Icon name={NAV_ICONS[view]} />
              {VIEWS[view]}
            </a>
          ))}
        </nav>
        <div className="utilities">
          <span className={`status status-${health.level}`} title={`${last}Refreshes every ${REFRESH_MS / 1000}s.`}>
            {health.label}
          </span>
          <button
            type="button"
            className="round-btn"
            onClick={refresh}
            disabled={status.loading}
            title="Refresh now"
            aria-label="Refresh now"
          >
            <Icon name="refresh" />
          </button>
          <ThemeToggle />
        </div>
      </div>
    </header>
  );
}

function ProviderFilter({ url, meta }: { url: UrlState; meta: PageMeta | null }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const available = meta?.availableProviders ?? [];
  const providers = [...new Set([...available, ...(url.providers ?? [])])];
  const label = url.providers ? url.providers.map(providerLabel).join(" + ") : "All providers";
  useEffect(() => {
    const dismiss = (event: Event) => {
      const node = menu.current;
      if (node?.open && !node.contains(event.target as Node)) node.open = false;
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, []);
  if (providers.length < 2 && !url.providers) return null;
  return (
    <details
      className="providers"
      ref={menu}
      onKeyDown={(e) => {
        if (e.key === "Escape" && menu.current) {
          menu.current.open = false;
          menu.current.querySelector("summary")?.focus();
        }
      }}
    >
      <summary title={label} className={url.providers ? "filtered" : undefined} aria-label={`Filter providers: ${label}`}>
        <Icon name="filter" />
        <span>{label}</span>
        <Icon name="chevron" />
      </summary>
      <nav className="provider-menu" aria-label="Providers">
        {[null, ...providers].map((provider) => {
          const selected = provider ? url.providers?.includes(provider) : !url.providers;
          const next = provider ? toggleProvider(url.providers, provider, providers) : null;
          return (
            <a
              key={provider ?? ""}
              data-provider={provider}
              href={hrefFor({ providers: next })}
              aria-current={selected || undefined}
              onClick={(e) => {
                go(e);
                if (menu.current && (providers.length <= 2 || !provider)) {
                  menu.current.open = false;
                  menu.current.querySelector("summary")?.focus();
                }
              }}
            >
              {provider ? <i className="provider-dot" /> : <Icon name="layers" />}
              {provider ? providerLabel(provider) : "All providers"}
              {selected && <Icon name="check" />}
            </a>
          );
        })}
      </nav>
    </details>
  );
}

export function Toolbar({
  url,
  meta,
  compact,
  toggleCompact,
}: {
  url: UrlState;
  meta: PageMeta | null;
  compact: boolean;
  toggleCompact: () => void;
}) {
  const standings = url.view === "board" && !url.personId;
  return (
    <div className="toolbar">
      {url.personId ? (
        <a href={boardHref()} onClick={go} className="back-link">
          <Icon name="back" /> Back to {VIEWS[url.view].toLowerCase()}
        </a>
      ) : (
        <h1>{standings ? "Standings" : VIEWS[url.view]}</h1>
      )}
      <div className="filters">
        {!url.personId && (
          <nav className="ranges" aria-label="Time range">
            {RANGES.map((r) => (
              <a
                key={r.key}
                href={hrefFor({ range: r.key })}
                onClick={go}
                aria-label={r.label}
                aria-current={url.range === r.key ? "page" : undefined}
              >
                <span>{r.label}</span>
                <span>{r.short}</span>
              </a>
            ))}
          </nav>
        )}
        <ProviderFilter url={url} meta={meta} />
        {standings && (
          <button
            type="button"
            className="density"
            aria-label="Compact leaderboard"
            aria-pressed={compact}
            title={compact ? "Show full leaderboard" : "Compact leaderboard"}
            onClick={toggleCompact}
          >
            <Icon name={compact ? "expand" : "compact"} />
          </button>
        )}
      </div>
      {url.providers && !url.personId && (
        <a className="clear-providers" href={hrefFor({ providers: null })} onClick={go} aria-label="Clear provider filter">
          {url.providers.map(providerLabel).join(" + ")} ×
        </a>
      )}
    </div>
  );
}

export function Footer({ meta, mock }: { meta: PageMeta | null; mock: boolean }) {
  if (!meta) return null;
  return (
    <footer className="footer shell">
      <span>
        {mock ? "Demo data · " : ""}
        {meta.timezone} · Updated {clockFor(meta.timezone).timeSec(meta.generatedAt)}
      </span>
      <span>Refreshes every {REFRESH_MS / 1000}s</span>
    </footer>
  );
}
