// Small building blocks shared by the sections.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode, RefObject } from "react";
import type { Board, PersonRow, RangeKey, TokenCounts } from "../shared/api.ts";
import { Helmet } from "./art.tsx";
import { colourOf } from "./colors.ts";
import { compact, count, full, pct } from "./format.ts";

const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * A number that glides to its new value instead of jumping. The first paint always shows the
 * true value: only later changes (a refresh, another range) are animated, so the page never
 * shows a half-counted total. The text is written straight to the DOM while it moves, so a
 * refresh never re-renders the tree sixty times a second.
 */
export function Num({ value, format = compact, className }: { value: number; format?: (n: number) => string; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const shown = useRef<number | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const from = shown.current ?? value;
    if (from === value || reducedMotion() || document.hidden) {
      shown.current = value;
      el.textContent = format(value);
      return;
    }
    const start = performance.now();
    const length = 700;
    let frame = requestAnimationFrame(function step(now) {
      const k = Math.min(1, (now - start) / length);
      const eased = 1 - Math.pow(1 - k, 3);
      const v = k === 1 ? value : from + (value - from) * eased;
      shown.current = v;
      el.textContent = format(v);
      if (k < 1) frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [value, format]);
  return (
    <span ref={ref} className={className} title={format === compact || format === count ? full(value) : undefined}>
      {format(shown.current ?? value)}
    </span>
  );
}

/** Lookup of people by id. Board.people lists everyone, so every id on the board resolves here. */
export interface Cast {
  get(id: string | null | undefined): PersonRow | undefined;
  name(id: string | null | undefined): string;
  /** True for the shared key, and for an id that is not on the list at all. */
  ghost(id: string | null | undefined): boolean;
}

export function castOf(board: Board): Cast {
  const byId = new Map<string, PersonRow>();
  for (const p of board.people) byId.set(p.id, p);
  const get = (id: string | null | undefined) => (id ? byId.get(id) : undefined);
  return {
    get,
    name: (id) => (id ? (byId.get(id)?.name ?? id) : "nobody"),
    ghost: (id) => get(id)?.unassigned ?? true,
  };
}

/**
 * On the board means: a real person with tokens in this range. Having a key is not enough, and
 * neither is the shared key's traffic. Only these people get a place, a rank movement
 * and a mention in the tab title.
 */
export function onBoard(person: PersonRow): boolean {
  return !person.unassigned && person.tokens.total > 0;
}

/** The people on the board, best first (the server already sorts them). */
export function contenders(board: Board): PersonRow[] {
  return board.people.filter(onBoard);
}

export function personStyle(id: string | null | undefined): CSSProperties {
  return { "--pc": colourOf(id) } as CSSProperties;
}

export function Avatar({ id, ghost = false, className = "" }: { id: string; ghost?: boolean; className?: string }) {
  return (
    <span className={`avatar ${ghost ? "is-ghost" : ""} ${className}`} style={personStyle(id)} aria-hidden="true">
      {ghost ? "?" : <Helmet />}
    </span>
  );
}

/** Coloured name chip, used wherever a person is mentioned outside the leaderboard. */
export function Who({ id, cast, className = "" }: { id: string | null | undefined; cast: Cast; className?: string }) {
  return (
    <span className={`who ${cast.ghost(id) ? "is-ghost" : ""} ${className}`} style={personStyle(id)}>
      <i className="who-dot" aria-hidden="true" />
      <span className="who-name">{cast.name(id)}</span>
    </span>
  );
}

export const TOKEN_KINDS: readonly { key: "input" | "cacheRead" | "cacheWrite" | "output"; label: string; short: string; hint: string }[] = [
  { key: "input", label: "Fresh input", short: "in", hint: "Prompt tokens that missed the cache" },
  { key: "cacheRead", label: "Cache read", short: "cache rd", hint: "Prompt tokens recycled from cache" },
  { key: "cacheWrite", label: "Cache write", short: "cache wr", hint: "Prompt tokens written into the cache" },
  { key: "output", label: "Output", short: "out", hint: "Model output tokens, reasoning included" },
];

/** One bar split into input / cache read / cache write / output. Uses the same key as the daily chart. */
export function SplitBar({ tokens, className = "" }: { tokens: TokenCounts; className?: string }) {
  const sum = tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output;
  const label = TOKEN_KINDS.map((k) => `${k.label} ${compact(tokens[k.key])}`).join(", ");
  return (
    <span className={`split ${className}`} role="img" aria-label={label} title={label}>
      {sum > 0 ? (
        TOKEN_KINDS.map((k) => (tokens[k.key] > 0 ? <i key={k.key} className={`seg seg-${k.key}`} style={{ flexGrow: tokens[k.key] / sum }} /> : null))
      ) : (
        <i className="seg seg-none" style={{ flexGrow: 1 }} />
      )}
    </span>
  );
}

export function SplitLegend({ tokens, className = "" }: { tokens: TokenCounts; className?: string }) {
  const sum = tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output;
  return (
    <dl className={`split-legend ${className}`}>
      {TOKEN_KINDS.map((k) => (
        <div key={k.key} title={`${k.hint}: ${full(tokens[k.key])}`}>
          <dt>
            <i className={`swatch seg-${k.key}`} aria-hidden="true" />
            {k.label}
          </dt>
          <dd>
            <Num value={tokens[k.key]} />
            <small>{sum > 0 ? pct(tokens[k.key] / sum) : "–"}</small>
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Trends use a common time scale with an independent peak for each person. */
export function Spark({ values, id }: { values: readonly number[]; id: string }) {
  const peak = Math.max(1, ...values);
  const points = values.map((v, i) => {
    const x = 96 * i / Math.max(1, values.length - 1) + 2;
    return `${x.toFixed(2)},${(27 - v / peak * 23).toFixed(2)}`;
  });
  if (points.length < 2) return <span>–</span>;
  const end = 27 - values[values.length - 1]! / peak * 23;
  return (
    <svg className="spark" viewBox="0 0 100 32" preserveAspectRatio="none" style={personStyle(id)} aria-hidden="true">
      <polygon points={`2,30 ${points.join(" ")} 98,30`} fill="var(--pc)" opacity=".1" />
      <polyline points={points.join(" ")} fill="none" stroke="var(--pc)" strokeWidth="2" strokeLinejoin="round" />
      <circle cx="98" cy={end} r="2.5" fill="var(--pc)" />
    </svg>
  );
}

export type Movement = { kind: "up" | "down" | "same" | "new" | "none"; by: number };

/**
 * Movement since the preceding window, straight from the server's ranks (both are counted among
 * assigned people only). Nobody moves unless they are on the board now.
 */
export function movementOf(person: PersonRow, range: RangeKey): Movement {
  if (!onBoard(person) || range === "all") return { kind: "none", by: 0 };
  if (person.previousRank === null) return { kind: "new", by: 0 };
  const delta = person.previousRank - person.rank;
  return { kind: delta > 0 ? "up" : delta < 0 ? "down" : "same", by: Math.abs(delta) };
}

export function Move({ movement, previous }: { movement: Movement; previous: string }) {
  if (movement.kind === "none") return null;
  const text = {
    up: `Up ${movement.by} from ${previous}`,
    down: `Down ${movement.by} from ${previous}`,
    same: `Holding steady since ${previous}`,
    new: `Fresh on the board (absent ${previous})`,
    none: "",
  }[movement.kind];
  return (
    <span className={`move move-${movement.kind}`} title={text}>
      <span aria-hidden="true">{movement.kind === "up" ? `↑${movement.by}` : movement.kind === "down" ? `↓${movement.by}` : movement.kind === "new" ? "NEW" : "–"}</span>
      <span className="sr-only">{text}</span>
    </span>
  );
}

export function SectionHead({ id, title, note, children }: { id: string; title: string; note?: ReactNode; children?: ReactNode }) {
  return (
    <header className="section-head">
      <h2 id={id}>{title}</h2>
      {note ? <p className="section-note">{note}</p> : null}
      {children}
    </header>
  );
}

/** Pixel size of an element plus the current root font size, for charts drawn to measure. */
export function useSize(ref: RefObject<HTMLElement | null>): { width: number; rem: number } {
  const [size, setSize] = useState({ width: 0, rem: 16 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const width = Math.round(el.clientWidth);
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      setSize((s) => (s.width === width && s.rem === rem ? s : { width, rem }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return size;
}
