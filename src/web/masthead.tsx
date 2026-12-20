import "./navigation.css";
import { useCallback, useEffect, useRef, useState } from "react";
import type { PersonRef } from "../shared/api.ts";
import type { IconName } from "./art.tsx";
import { Icon } from "./art.tsx";
import type { UrlState, View } from "./data.ts";
import {
  boardHref,
  go,
  hrefFor,
  navigate,
  personHref,
  providerLabel,
  RANGES,
  REFRESH_MS,
  toggleProvider,
  useNow,
  VIEWS,
} from "./data.ts";
import { ago, clockFor, duration } from "./format.ts";
import { SCENARIOS } from "./mock.ts";
import { useTheme } from "./theme.ts";
import { Avatar, personStyle } from "./ui.tsx";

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
      warning: `Reconnecting. Showing the last sync from ${clockFor(meta.timezone).time(meta.generatedAt)} (${ago(now - fetchedAt)}).`,
      lag,
    };
  }
  if (lag === null) {
    return {
      level: "never",
      label: "No sync",
      warning: "No sync recorded. Check that the collector is enabled and can reach the proxy.",
      lag,
    };
  }
  if (lag > STALE_SECONDS) {
    return {
      level: "stale",
      label: "Stale",
      warning: `Last sync was ${duration(lag)} ago. Newer requests may be missing.`,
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

const NAV_ICONS: Record<View, IconName> = { board: "flag", usage: "activity", spending: "wallet", awards: "trophy" };
const reports = (Object.keys(VIEWS) as View[]).map((view) => ({
  name: VIEWS[view],
  icon: NAV_ICONS[view],
  view,
}));

const themes = [
  { key: "light", icon: "sun", text: "Light" },
  { key: "dark", icon: "moon", text: "Dark" },
  { key: "system", icon: "display", text: "System" },
] as const;

export function Wordmark() {
  return (
    <>
      <svg viewBox="0 0 34 26" aria-hidden="true">
        <path d="M12 0h21l-5 7H14l-2 3h15L17 26H0l5-7h10l2-3H2z" />
      </svg>
      <span>Slopboard</span>
    </>
  );
}

export function Appearance() {
  const [current, choose] = useTheme();
  const index = themes.findIndex((t) => t.key === current);
  const next = themes[(index + 1) % themes.length]!;
  return (
    <>
      <div className="appearance" role="group" aria-label="Appearance">
        {themes.map((t) => (
          <button
            type="button"
            key={t.key}
            onClick={() => choose(t.key)}
            aria-pressed={current === t.key}
            aria-label={t.text + " theme"}
            title={t.text + " theme"}
          >
            <Icon name={t.icon} />
          </button>
        ))}
      </div>
      <button
        type="button"
        className="round-btn cycle-theme"
        onClick={() => choose(next.key)}
        aria-label={"Switch to " + next.text.toLowerCase() + " theme"}
        title={"Switch to " + next.text.toLowerCase() + " theme"}
      >
        <Icon name={themes[index]!.icon} />
      </button>
    </>
  );
}

function QuickFind({ people, codexQuota }: { people: PersonRef[]; codexQuota: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const open = useCallback(() => {
    setQuery("");
    setActive(0);
    dialog.current?.showModal();
    dialog.current?.querySelector("input")?.focus();
    dialog.current?.querySelector("ul")?.scrollTo(0, 0);
  }, []);
  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "k") return;
      e.preventDefault();
      if (dialog.current?.open) dialog.current.close();
      else open();
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [open]);
  const choices = [
    ...reports.map((r) => ({
      name: r.name,
      icon: <Icon name={r.icon} />,
      href: hrefFor({ personId: null, view: r.view, usage: null, spending: null, awards: null }),
      group: "Report",
    })),
    {
      name: "Weekly quota",
      icon: <Icon name="gauge" />,
      href: hrefFor({ personId: null, view: "usage", usage: "quota" }),
      group: "Usage",
    },
    {
      name: "Models & Codex speed",
      icon: <Icon name="layers" />,
      href: hrefFor({ personId: null, view: "usage", usage: "models" }),
      group: "Usage",
    },
    {
      name: "Recent requests",
      icon: <Icon name="requests" />,
      href: hrefFor({ personId: null, view: "usage", usage: "requests" }),
      group: "Usage",
    },
    {
      name: "Monthly spend",
      icon: <Icon name="coin" />,
      href: hrefFor({ personId: null, view: "spending", spending: "all" }),
      group: "Spending",
    },
    ...(codexQuota
      ? [
          {
            name: "Codex quota gaps",
            icon: <Icon name="gauge" />,
            href: hrefFor({ personId: null, view: "spending", spending: "codex" }),
            group: "Spending",
          },
        ]
      : []),
    {
      name: "Quota holders",
      icon: <Icon name="wallet" />,
      href: hrefFor({ personId: null, view: "spending", spending: "holders" }),
      group: "Spending",
    },
    {
      name: "Records",
      icon: <Icon name="trophy" />,
      href: hrefFor({ personId: null, view: "awards", awards: "records" }),
      group: "Awards",
    },
    ...people.map((p) => ({
      name: p.name,
      icon: <Avatar id={p.id} ghost={p.unassigned} />,
      href: personHref(p.id),
      group: "Team",
    })),
  ].filter((c) => (c.name + " " + c.group).toLowerCase().includes(query.toLowerCase().trim()));
  const index = Math.min(active, choices.length - 1);
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll active option into view when selection or query changes
  useEffect(() => {
    if (dialog.current?.open)
      dialog.current.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [index, query]);
  function select(href: string) {
    dialog.current?.close();
    navigate(href);
  }
  return (
    <>
      <button
        type="button"
        className="finder"
        onClick={open}
        aria-label="Find people and reports"
        aria-keyshortcuts="Control+k Meta+k"
        title="Find people and reports"
      >
        <Icon name="search" />
        <span>Quick find</span>
        <kbd>{navigator.platform.includes("Mac") ? "⌘" : "Ctrl "}K</kbd>
      </button>
      <dialog
        className="jump"
        ref={dialog}
        aria-label="Find people and reports"
        onClick={(e) => {
          if (e.target === dialog.current) dialog.current.close();
        }}
      >
        <div>
          <div className="jump-search">
            <Icon name="search" />
            <input
              type="text"
              aria-label="Find people and reports"
              role="combobox"
              aria-controls="jump-list"
              aria-expanded="true"
              aria-activedescendant={index >= 0 ? "jump-" + index : undefined}
              value={query}
              autoComplete="off"
              placeholder="Find people and reports…"
              onChange={(e) => {
                setQuery(e.target.value);
                setActive(0);
              }}
              onKeyDown={(e) => {
                if (!choices.length) return;
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  setActive((index + (e.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length);
                } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  // Closing the dialog restores focus to the trigger before the key's default click.
                  e.preventDefault();
                  select(choices[index]!.href);
                }
              }}
            />
            <button
              className="round-btn"
              type="button"
              aria-label="Close search"
              onClick={() => dialog.current?.close()}
            >
              <Icon name="close" />
            </button>
          </div>
          <ul role="listbox" id="jump-list" aria-label="Results">
            {choices.map((c, i) => (
              <li
                key={c.href}
                id={"jump-" + i}
                role="option"
                aria-selected={i === index}
                onClick={() => select(c.href)}
              >
                {c.icon}
                <span>{c.name}</span>
                <small>{c.group}</small>
              </li>
            ))}
          </ul>
          {!choices.length && <p role="status">No matching people or reports.</p>}
        </div>
      </dialog>
    </>
  );
}

export function Masthead({
  isAdmin,
  quotaUrgent,
  billingUrgent = false,
  url,
  status,
  refresh,
  people = [],
}: {
  isAdmin: boolean;
  quotaUrgent: boolean;
  billingUrgent?: boolean;
  url: UrlState;
  status: PageStatus;
  refresh: () => void;
  people?: PersonRef[];
}) {
  const now = useNow(5000);
  const health = healthOf(status, now);
  const last = status.fetchedAt ? "Updated " + ago(now - status.fetchedAt) : "Waiting for data";
  const roster = [...people].sort(
    (a, b) => Number(a.unassigned) - Number(b.unassigned) || a.name.localeCompare(b.name),
  );
  return (
    <header className="masthead">
      <a className="wordmark" aria-label="Slopboard" href={hrefFor({ personId: null, view: "board" })} onClick={go}>
        <Wordmark />
      </a>
      <QuickFind
        people={roster}
        codexQuota={!!(status.meta && "codexAttribution" in status.meta && status.meta.codexAttribution)}
      />
      <nav className="main-nav" aria-label="Reports">
        {reports.map(({ view, name, icon }) => {
          const urgentLabel =
            view === "usage" && quotaUrgent
              ? { aria: "Usage, quota needs attention", title: "Usage · Quota needs attention", cls: "quota-dot" }
              : view === "spending" && billingUrgent
                ? {
                    aria: "Spending, holder billing over-allocated",
                    title: "Spending · Holder billing over-allocated",
                    cls: "quota-dot billing-dot",
                  }
                : null;
          return (
            <a
              key={view}
              href={hrefFor({ personId: null, view })}
              onClick={go}
              aria-current={!url.personId && url.view === view ? "page" : undefined}
              aria-label={urgentLabel ? urgentLabel.aria : name}
              title={urgentLabel ? urgentLabel.title : name}
            >
              <Icon name={icon} />
              <span>{name}</span>
              {urgentLabel && <i className={urgentLabel.cls} aria-hidden="true" />}
            </a>
          );
        })}
        {isAdmin && (
          <a href={hrefFor({ settings: true })} onClick={go} aria-label="Settings" title="Settings">
            <Icon name="filter" />
            <span>Settings</span>
          </a>
        )}
      </nav>
      {roster.length > 0 && (
        <nav className="roster" aria-label="Team">
          <h2>
            Team <span>{roster.length}</span>
          </h2>
          <div>
            {roster.map((p) => (
              <a
                key={p.id}
                href={personHref(p.id)}
                onClick={go}
                style={personStyle(p.id)}
                aria-current={url.personId === p.id ? "page" : undefined}
                title={p.name}
              >
                <i aria-hidden="true" />
                <span>{p.name}</span>
                <Icon name="chevron" />
              </a>
            ))}
          </div>
        </nav>
      )}
      <div className="utilities">
        <div className="sync">
          <span
            className={"status status-" + health.level}
            title={last + ". Refreshes every " + REFRESH_MS / 1000 + "s."}
          >
            <i aria-hidden="true" />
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
        </div>
        <Appearance />
      </div>
    </header>
  );
}

function ProviderFilter({ url, meta }: { url: UrlState; meta: PageMeta | null }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const available = meta?.availableProviders ?? [];
  const providers = [...new Set([...available, ...(url.providers ?? [])])];
  const label = url.providers ? url.providers.map(providerLabel).join(" + ") : "All providers";
  const summary = url.providers && url.providers.length > 1 ? `${url.providers.length} providers` : label;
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
    <div className="provider-control">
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
        <summary
          title={label}
          className={url.providers ? "filtered" : undefined}
          aria-label={`Filter providers: ${label}`}
        >
          <Icon name="filter" />
          <span>{summary}</span>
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
                {selected && <Icon name="check" className="provider-check" />}
              </a>
            );
          })}
        </nav>
      </details>
      {url.providers && (
        <a
          className="clear-providers"
          href={hrefFor({ providers: null })}
          onClick={go}
          aria-label="Clear provider filter"
        >
          <Icon name="close" />
        </a>
      )}
    </div>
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
        <h1>{VIEWS[url.view]}</h1>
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
    </div>
  );
}

export function Footer({ meta, mock }: { meta: PageMeta | null; mock: boolean }) {
  if (!meta) return null;
  return (
    <footer className="footer">
      <span>
        {mock ? "Demo data · " : ""}
        {meta.timezone} · Updated {clockFor(meta.timezone).timeSec(meta.generatedAt)}
      </span>
      <span>Refreshes every {REFRESH_MS / 1000}s</span>
    </footer>
  );
}
