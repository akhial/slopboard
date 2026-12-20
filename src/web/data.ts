// URL state and the polling loop that keeps the board fresh.

import type { MouseEvent } from "react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Board, PersonDetail, RangeKey } from "../shared/api.ts";
import { BOARD_PATH, PERSON_PATH } from "../shared/api.ts";
import { registerPeople } from "./colors.ts";
import type { Scenario } from "./mock.ts";
import { loadMockBoard, loadMockPersonDetail, parseScenario } from "./mock.ts";

export const RANGES: readonly { key: RangeKey; label: string; short: string; phrase: string; previous: string }[] = [
  { key: "today", label: "Today", short: "Today", phrase: "today", previous: "yesterday" },
  { key: "7d", label: "7 days", short: "7d", phrase: "in the last 7 days", previous: "the 7 days before" },
  { key: "30d", label: "30 days", short: "30d", phrase: "in the last 30 days", previous: "the 30 days before" },
  { key: "all", label: "All time", short: "All", phrase: "since records began", previous: "" },
];

export const DEFAULT_RANGE: RangeKey = "7d";
export const REFRESH_MS = 30_000;
const RETRY_MS = 12_000;
const REQUEST_TIMEOUT_MS = 20_000;

export function rangeInfo(key: RangeKey) {
  return RANGES.find((r) => r.key === key) ?? RANGES[1]!;
}

export const VIEWS = {
  board: "Leaderboard",
  usage: "Usage",
  spending: "Spending",
  awards: "Awards",
} as const;
export type View = keyof typeof VIEWS;
export type UsageSection = "quota" | "models" | "requests" | null;

export interface UrlState {
  settings: boolean;
  view: View;
  usage: UsageSection;
  /** Spending breakdown or the expanded Codex quota report. Defaults to developers in the selected range. */
  spending: string | null;
  awards: "records" | null;
  profile: "models" | "activity" | "history" | null;
  /** Person id when viewing `/people/:id`, or null for the main board `/`. */
  personId: string | null;
  /** Selected calendar month ("YYYY-MM") or "all" on a user page, or null for server default. */
  month: string | null;
  range: RangeKey;
  /** Active provider filter (sorted lowercase), or null for all providers. */
  providers: readonly string[] | null;
  mock: boolean;
  scenario: Scenario;
}

const PROVIDER_LABELS: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  gemini: "Gemini",
  openai: "OpenAI",
  anthropic: "Anthropic",
  mixed: "Mixed",
};

export function providerLabel(id: string): string {
  const key = id.trim().toLowerCase();
  return PROVIDER_LABELS[key] ?? (key ? key.charAt(0).toUpperCase() + key.slice(1) : id);
}

const PROVIDER_ORDER = ["claude", "codex", "antigravity"];

export function normalizeProviders(values: readonly string[] | null | undefined): string[] | null {
  if (!values || values.length === 0) return null;
  const set = new Set<string>();
  for (const v of values) {
    for (const part of v.split(",")) {
      const clean = part.trim().toLowerCase();
      if (clean) set.add(clean);
    }
  }
  if (set.size === 0) return null;
  return [...set].sort((a, b) => {
    const ia = PROVIDER_ORDER.indexOf(a);
    const ib = PROVIDER_ORDER.indexOf(b);
    if (ia !== -1 || ib !== -1) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    return a.localeCompare(b);
  });
}

export function sameProviders(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((v) => setB.has(v));
}

/**
 * Click behavior for provider toggle pills:
 * - From "All" (null): clicking a provider focuses that single provider.
 * - From a subset: clicking toggles that provider in/out of the combination.
 * - Toggling off the last active provider or enabling every available provider resets to "All" (null).
 */
export function toggleProvider(
  current: readonly string[] | null,
  provider: string,
  available: readonly string[],
): string[] | null {
  const id = provider.trim().toLowerCase();
  if (!id) return current ? [...current] : null;
  if (current === null) {
    if (available.length <= 1 && available.includes(id)) return null;
    return [id];
  }
  const set = new Set(current);
  if (set.has(id)) set.delete(id);
  else set.add(id);
  if (set.size === 0) return null;
  if (available.length > 0 && available.every((p) => set.has(p))) return null;
  return normalizeProviders([...set]);
}

const PERSON_ROUTE_RE = /^\/people\/([^/]+)\/?$/;
const MONTH_RE = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;

function parsePersonId(pathname: string): string | null {
  const m = PERSON_ROUTE_RE.exec(pathname);
  if (!m?.[1]) return null;
  try {
    const id = decodeURIComponent(m[1]).trim().toLowerCase();
    return id || null;
  } catch {
    return null;
  }
}

function parseMonth(raw: string | null): string | null {
  if (!raw) return null;
  const clean = raw.trim().toLowerCase();
  if (clean === "all") return "all";
  return MONTH_RE.test(clean) ? clean : null;
}

export function parseUrl(pathname: string, search: string): UrlState {
  const q = new URLSearchParams(search);
  const personId = parsePersonId(pathname);
  const month = personId ? parseMonth(q.get("month")) : null;
  const range = RANGES.find((r) => r.key === q.get("range"))?.key ?? DEFAULT_RANGE;
  const providers = normalizeProviders(q.getAll("providers"));
  const mock = q.has("mock") && q.get("mock") !== "0" && q.get("mock") !== "false";
  const requested = q.get("view");
  const view = (Object.keys(VIEWS) as View[]).find((key) => key === requested) ?? "board";
  const section = view === "usage" ? q.get("usage") : null;
  const usage = section === "quota" || section === "models" || section === "requests" ? section : null;
  const detail = view === "spending" ? q.get("spending") : null;
  const spending =
    detail === "models" || detail === "providers" || detail === "holders" || detail === "codex"
      ? detail
      : parseMonth(detail);
  const awards = view === "awards" && q.get("awards") === "records" ? "records" : null;
  const tab = personId ? q.get("profile") : null;
  const profile = tab === "models" || tab === "activity" || tab === "history" ? tab : null;
  return {
    settings: pathname === "/settings" || pathname === "/settings/",
    view,
    usage,
    spending,
    awards,
    profile,
    personId,
    month,
    range,
    providers,
    mock,
    scenario: mock ? parseScenario(q.get("scenario")) : "normal",
  };
}

/** A link to the same page (or another route when `personId` or `settings` is patched) with selected state changed. */
export function hrefFor(patch: Partial<UrlState>, current: Pick<Location, "pathname" | "search"> = location): string {
  const q = new URLSearchParams(current.search);
  let pathname = current.pathname;
  if ("settings" in patch) {
    pathname = patch.settings ? "/settings" : "/";
    q.delete("month");
    q.delete("profile");
  } else if ("personId" in patch) {
    if (patch.personId) {
      pathname = `/people/${encodeURIComponent(patch.personId)}`;
    } else {
      pathname = "/";
      q.delete("month");
      q.delete("profile");
    }
  }
  if ("month" in patch) {
    if (!patch.month) q.delete("month");
    else q.set("month", patch.month);
  }
  if ("profile" in patch && pathname !== "/") {
    if (patch.profile) q.set("profile", patch.profile);
    else q.delete("profile");
  }
  if (patch.view) {
    if (patch.view === "board") q.delete("view");
    else q.set("view", patch.view);
    if (patch.view !== "usage") q.delete("usage");
    if (patch.view !== "spending") q.delete("spending");
    if (patch.view !== "awards") q.delete("awards");
  }
  if ("usage" in patch && q.get("view") === "usage") {
    if (patch.usage) q.set("usage", patch.usage);
    else q.delete("usage");
  }
  if ("spending" in patch && q.get("view") === "spending") {
    if (patch.spending) q.set("spending", patch.spending);
    else q.delete("spending");
  }
  if ("awards" in patch && q.get("view") === "awards") {
    if (patch.awards) q.set("awards", patch.awards);
    else q.delete("awards");
  }
  if (patch.range) {
    // The date control should always return from a calendar month to its selected range.
    if (parseMonth(q.get("spending"))) q.delete("spending");
    if (patch.range === DEFAULT_RANGE) q.delete("range");
    else q.set("range", patch.range);
  }
  if ("providers" in patch) {
    const clean = normalizeProviders(patch.providers);
    if (!clean) q.delete("providers");
    else q.set("providers", clean.join(","));
  }
  if (patch.scenario) {
    if (patch.scenario === "normal") q.delete("scenario");
    else q.set("scenario", patch.scenario);
  }
  const text = q.toString();
  return pathname + (text ? "?" + text : "");
}

/** Link to a specific person's detail page, preserving providers and demo params. */
export function personHref(personId: string, month?: string | null): string {
  return hrefFor(month === undefined ? { personId } : { personId, month });
}

/** Link back to the main board, preserving providers and demo params. */
export function boardHref(): string {
  return hrefFor({ personId: null });
}

/** Client-side click handler for internal `<a>` navigation links. */
export function go(event: MouseEvent<HTMLAnchorElement>): void {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
    return;
  const href = event.currentTarget.getAttribute("href");
  if (!href) return;
  event.preventDefault();
  navigate(href);
}

const listeners = new Set<() => void>();
function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  window.addEventListener("popstate", fn);
  return () => {
    listeners.delete(fn);
    window.removeEventListener("popstate", fn);
  };
}

/** Client-side navigation for routes, ranges, months and demo links: no reload, back button still works. */
export function navigate(href: string): void {
  if (href === location.pathname + location.search) return;
  const previous = new URL(location.href);
  history.pushState(null, "", href);
  const params = new URLSearchParams(location.search);
  const newSection = ["view", "usage", "awards", "profile"].some(
    (key) => previous.searchParams.get(key) !== params.get(key),
  );
  if (location.pathname !== previous.pathname || newSection) {
    window.scrollTo({ top: 0, behavior: "instant" });
  }
  for (const fn of listeners) fn();
}

export function useUrlState(): UrlState {
  const loc = useSyncExternalStore(subscribe, () => `${location.pathname}\0${location.search}`);
  const cache = useRef<{ loc: string; state: UrlState } | null>(null);
  if (!cache.current || cache.current.loc !== loc) {
    cache.current = { loc, state: parseUrl(location.pathname, location.search) };
  }
  return cache.current.state;
}

function looksLikeBoard(value: unknown): value is Board {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    Array.isArray(v.people) &&
    Array.isArray(v.models) &&
    typeof v.totals === "object" &&
    v.totals !== null &&
    typeof v.timeline === "object" &&
    v.timeline !== null
  );
}

async function fetchBoard(range: RangeKey, providers: readonly string[] | null, signal: AbortSignal): Promise<Board> {
  const params = new URLSearchParams({ range });
  if (providers && providers.length > 0) params.set("providers", providers.join(","));
  let res: Response;
  try {
    res = await fetch(`${BOARD_PATH}?${params.toString()}`, {
      signal,
      headers: { accept: "application/json" },
      cache: "no-store",
    });
  } catch (err) {
    if (signal.aborted) throw err;
    throw new Error("No answer from the server. Check that it's running and you're on the right network.");
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // Handled below: a non-JSON body is an error either way.
  }
  if (!res.ok) {
    const message =
      body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error
        : res.statusText || "no details";
    throw new Error(`${res.status}: ${message}`);
  }
  if (!looksLikeBoard(body)) throw new Error("The server replied, just not with a board.");
  return body;
}

function looksLikePersonDetail(value: unknown): value is PersonDetail {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.person === "object" &&
    v.person !== null &&
    typeof v.summary === "object" &&
    v.summary !== null &&
    Array.isArray(v.months) &&
    Array.isArray(v.daily) &&
    Array.isArray(v.models)
  );
}

async function fetchPersonDetail(
  personId: string,
  month: string | null,
  providers: readonly string[] | null,
  signal: AbortSignal,
): Promise<PersonDetail> {
  const params = new URLSearchParams();
  if (month) params.set("month", month);
  if (providers && providers.length > 0) params.set("providers", providers.join(","));
  const qs = params.toString();
  const url = `${PERSON_PATH}/${encodeURIComponent(personId)}${qs ? `?${qs}` : ""}`;
  let res: Response;
  try {
    res = await fetch(url, { signal, headers: { accept: "application/json" }, cache: "no-store" });
  } catch (err) {
    if (signal.aborted) throw err;
    throw new Error("No answer from the server. Check that it's running and you're on the right network.");
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // Non-JSON body handled below.
  }
  if (!res.ok) {
    const message =
      body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error
        : res.statusText || "no details";
    throw new Error(`${res.status}: ${message}`);
  }
  if (!looksLikePersonDetail(body)) throw new Error("The server replied, just not with a user report.");
  return body;
}

export interface BoardState {
  /** The latest board that loaded. It can be for another range while a switch is in flight. */
  board: Board | null;
  /** Why the latest attempt failed, or null if it worked. */
  error: string | null;
  loading: boolean;
  /** Client clock when `board` arrived. */
  fetchedAt: number | null;
  /** Client clock of the next automatic attempt. */
  nextAt: number | null;
  refresh: () => void;
}

export interface PersonState {
  detail: PersonDetail | null;
  error: string | null;
  loading: boolean;
  fetchedAt: number | null;
  nextAt: number | null;
  refresh: () => void;
}

/**
 * Loads the board for the URL's range and reloads it every 30 seconds.
 * The previous board stays on screen until the next one has arrived, so refreshes never blank
 * the page, and a failed refresh leaves the last good board in place.
 */
export function useBoard(url: UrlState): BoardState {
  const [state, setState] = useState<Omit<BoardState, "refresh">>({
    board: null,
    error: null,
    loading: true,
    fetchedAt: null,
    nextAt: null,
  });
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((n) => n + 1), []);
  const providersKey = url.providers ? url.providers.join(",") : "";
  const source = `${url.mock ? "mock" : "live"}:${url.scenario}`;
  const lastSource = useRef(source);

  const active = url.personId === null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: providersKey stabilizes url.providers and tick triggers manual refreshes
  useEffect(() => {
    if (!active) return;
    if (lastSource.current !== source) {
      lastSource.current = source;
      setState({ board: null, error: null, loading: true, fetchedAt: null, nextAt: null });
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let nextDue = 0;
    let running = false;

    const schedule = (ms: number) => {
      clearTimeout(timer);
      nextDue = Date.now() + ms;
      timer = setTimeout(load, ms);
      setState((s) => ({ ...s, nextAt: nextDue }));
    };

    async function load() {
      if (running || controller.signal.aborted) return;
      if (document.hidden) {
        // Nobody is looking: wait until the tab is visible again.
        nextDue = 0;
        return;
      }
      running = true;
      setState((s) => ({ ...s, loading: true }));
      const attempt = new AbortController();
      const abort = () => attempt.abort();
      controller.signal.addEventListener("abort", abort);
      const timeout = setTimeout(abort, REQUEST_TIMEOUT_MS);
      try {
        const board = url.mock
          ? await loadMockBoard(url.range, url.scenario, url.providers, attempt.signal)
          : await fetchBoard(url.range, url.providers, attempt.signal);
        if (controller.signal.aborted) return;
        registerPeople(board.people);
        setState((s) => ({ ...s, board, error: null, loading: false, fetchedAt: Date.now() }));
        schedule(REFRESH_MS);
      } catch (err) {
        if (controller.signal.aborted) return;
        const message = attempt.signal.aborted
          ? "The server timed out before answering."
          : err instanceof Error
            ? err.message
            : String(err);
        setState((s) => ({ ...s, error: message, loading: false }));
        schedule(RETRY_MS);
      } finally {
        running = false;
        clearTimeout(timeout);
        controller.signal.removeEventListener("abort", abort);
      }
    }

    const onVisible = () => {
      if (!document.hidden && Date.now() >= nextDue) void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active, url.range, providersKey, url.mock, url.scenario, source, tick]);

  return { ...state, refresh };
}

/**
 * Loads a single person's monthly/daily detail report and refreshes it every 30 seconds.
 * Keeps the previous view visible while switching months/providers; clears when switching people.
 */
export function usePersonDetail(url: UrlState): PersonState {
  const [state, setState] = useState<Omit<PersonState, "refresh">>({
    detail: null,
    error: null,
    loading: Boolean(url.personId),
    fetchedAt: null,
    nextAt: null,
  });
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((n) => n + 1), []);
  const providersKey = url.providers ? url.providers.join(",") : "";
  const source = `${url.mock ? "mock" : "live"}:${url.scenario}`;
  const identity = `${source}:${url.personId ?? ""}`;
  const lastIdentity = useRef(identity);

  // biome-ignore lint/correctness/useExhaustiveDependencies: providersKey stabilizes url.providers and tick triggers manual refreshes
  useEffect(() => {
    const personId = url.personId;
    if (!personId) return;
    if (lastIdentity.current !== identity) {
      lastIdentity.current = identity;
      setState({ detail: null, error: null, loading: true, fetchedAt: null, nextAt: null });
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let nextDue = 0;
    let running = false;

    const schedule = (ms: number) => {
      clearTimeout(timer);
      nextDue = Date.now() + ms;
      timer = setTimeout(load, ms);
      setState((s) => ({ ...s, nextAt: nextDue }));
    };

    async function load() {
      if (running || controller.signal.aborted || !personId) return;
      if (document.hidden) {
        nextDue = 0;
        return;
      }
      running = true;
      setState((s) => ({ ...s, loading: true }));
      const attempt = new AbortController();
      const abort = () => attempt.abort();
      controller.signal.addEventListener("abort", abort);
      const timeout = setTimeout(abort, REQUEST_TIMEOUT_MS);
      try {
        const detail = url.mock
          ? await loadMockPersonDetail(personId, url.month, url.scenario, url.providers, attempt.signal)
          : await fetchPersonDetail(personId, url.month, url.providers, attempt.signal);
        if (controller.signal.aborted) return;
        registerPeople(detail.people);
        setState((s) => ({ ...s, detail, error: null, loading: false, fetchedAt: Date.now() }));
        schedule(REFRESH_MS);
      } catch (err) {
        if (controller.signal.aborted) return;
        const message = attempt.signal.aborted
          ? "The server timed out before answering."
          : err instanceof Error
            ? err.message
            : String(err);
        setState((s) => ({ ...s, error: message, loading: false }));
        schedule(RETRY_MS);
      } finally {
        running = false;
        clearTimeout(timeout);
        controller.signal.removeEventListener("abort", abort);
      }
    }

    const onVisible = () => {
      if (!document.hidden && Date.now() >= nextDue) void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [url.personId, url.month, providersKey, url.mock, url.scenario, identity, tick]);

  return { ...state, refresh };
}

/** A clock that re-renders its caller every `ms`, for "12s ago" labels. */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}
