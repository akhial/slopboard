import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { Board } from "../shared/api.ts";
import { Icon } from "./art.tsx";
import { go, hrefFor, personHref, providerLabel, rangeInfo } from "./data.ts";
import { compact, count, full, pct, usd } from "./format.ts";
import race from "./race.mp4";
import poster from "./race.webp";
import { contenders, Num } from "./ui.tsx";
import "./hero.css";

const MOTION_KEY = "slopboard.pauseRace";

function initiallyPaused() {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return true;
  try {
    return localStorage.getItem(MOTION_KEY) === "true";
  } catch {
    return false;
  }
}

// A single video surface survives board refreshes. Delay the source until the
// banner is visible, and never fetch the movie for a still-only session.
function Race() {
  const player = useRef<HTMLVideoElement>(null);
  const [paused, setPaused] = useState(initiallyPaused);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    const change = () => setPaused(initiallyPaused());
    reduced.addEventListener("change", change);
    return () => reduced.removeEventListener("change", change);
  }, []);
  useEffect(() => {
    const video = player.current;
    if (!video || failed || paused) return;
    let inView = false;
    let current = true;
    const sync = () => {
      if (!inView || document.hidden) {
        video.pause();
        return;
      }
      if (!video.hasAttribute("src")) video.src = race;
      video.muted = true;
      video.play().catch((error) => {
        if (current && error.name !== "AbortError") setPaused(true);
      });
    };
    const observer = new IntersectionObserver(([entry]) => {
      inView = Boolean(entry?.isIntersecting);
      sync();
    });
    observer.observe(video);
    document.addEventListener("visibilitychange", sync);
    return () => {
      current = false;
      observer.disconnect();
      document.removeEventListener("visibilitychange", sync);
      video.pause();
    };
  }, [paused, failed]);
  const toggle = () => {
    setPaused(!paused);
    try {
      localStorage.setItem(MOTION_KEY, String(!paused));
    } catch {
      /* Keep this session's choice. */
    }
  };
  const label = paused ? "Play race animation" : "Pause race animation";
  return (
    <>
      {failed ? (
        <img className="race-film" src={poster} alt="" />
      ) : (
        <video
          className="race-film"
          aria-hidden="true"
          tabIndex={-1}
          ref={player}
          muted
          playsInline
          loop
          poster={poster}
          preload="none"
          disablePictureInPicture
          onError={() => setFailed(true)}
        />
      )}
      {!failed && (
        <button type="button" className="film-toggle" aria-label={label} title={label} onClick={toggle}>
          <Icon name={paused ? "play" : "pause"} />
        </button>
      )}
    </>
  );
}

export function Leader({ board }: { board: Board }) {
  const [leader] = contenders(board);
  if (!leader) return null;
  const share = leader.tokens.total / board.totals.tokens.total;
  return (
    <section className="leader" aria-label="Race leader">
      <Race />
      <a
        className="leader-content"
        href={personHref(leader.id)}
        onClick={go}
        title={`Open ${leader.name}’s usage report`}
      >
        <div className="leader-label">
          <Icon name="trophy" /> Race leader <i aria-hidden="true" />
        </div>
        <p
          className="leader-name"
          style={{ "--letters": Math.max(1, Array.from(leader.name).length) } as CSSProperties}
        >
          <span>{leader.name}</span>
          <Icon name="open" />
        </p>
        <dl className="leader-stats">
          <div>
            <dt>Tokens</dt>
            <dd>
              <Num value={leader.tokens.total} />
            </dd>
          </div>
          <div>
            <dt>Team share</dt>
            <dd>{pct(share)}</dd>
          </div>
          <div>
            <dt>Streak</dt>
            <dd>
              <Icon name="flame" />
              {leader.streakDays}d
            </dd>
          </div>
        </dl>
      </a>
    </section>
  );
}

function Traffic({ board }: { board: Board }) {
  const { buckets, series } = board.timeline;
  const lines = Object.values(series);
  const totals = buckets.map((_, i) => lines.reduce((sum, line) => sum + (line[i] ?? 0), 0));
  if (totals.length < 2) return null;
  const peak = Math.max(...totals, 1);
  const step = 240 / (totals.length - 1);
  const y = (v: number) => 52 - (v / peak) * 44;
  const path = totals.map((v, i) => `${i === 0 ? "M" : "L"}${(i * step).toFixed(1)} ${y(v).toFixed(1)}`).join(" ");
  return (
    <svg className="telemetry" viewBox="0 0 240 56" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id="fuel" x2="0" y2="1">
          <stop stopColor="currentColor" stopOpacity=".32" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d="M0 10H240M0 30H240M0 50H240" stroke="var(--line-2)" strokeDasharray="2 4" fill="none" />
      <path d={path + " V56 H0Z"} fill="url(#fuel)" />
      <path d={path} fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinejoin="round" />
      <circle
        cx="240"
        cy={y(totals[totals.length - 1]!)}
        r="3.75"
        fill="currentColor"
        stroke="var(--card)"
        strokeWidth="1.5"
      />
    </svg>
  );
}

export function TeamStats({ board }: { board: Board }) {
  const t = board.totals;
  const isSub = board.costMode === "subscription";
  const unpriced = board.models.filter((m) => !m.priced);
  const cost = t.costUsd === null && t.tokens.total === 0 ? 0 : t.costUsd;
  const costLabel = isSub ? "Spend" : "API value";
  const spendTitle =
    (isSub && t.listCostUsd !== null ? usd(t.listCostUsd) + " at API rates" : costLabel) +
    (unpriced.length ? " · Excludes " + unpriced.map((m) => m.displayName).join(", ") : "");
  const usage = hrefFor({ view: "usage" });
  const metrics = [
    {
      icon: "wallet",
      label: costLabel,
      value: cost === null ? "Unpriced" : <Num value={cost} format={usd} />,
      href: hrefFor({ view: "spending" }),
      title: spendTitle,
    },
    {
      icon: "requests",
      label: "Requests",
      value: <Num value={t.requests} format={count} />,
      href: hrefFor({ view: "usage", usage: "requests" }),
      title: `${full(t.failedRequests)} failed requests`,
    },
    {
      icon: "thread",
      label: "Threads",
      value: <Num value={t.threads} />,
      href: usage,
      title: "Top-level conversations",
    },
    { icon: "robot", label: "Subagents", value: <Num value={t.subagents} />, href: usage, title: "Helper sessions" },
  ] as const;
  return (
    <aside className="summary" aria-label={`Team overview ${rangeInfo(board.range).phrase}`}>
      <section className="summary-totals">
        <a className="summary-traffic" href={usage} onClick={go}>
          <h2>
            <Icon name="activity" />
            Team overview <Icon name="open" />
          </h2>
          <div className="total-label">Total tokens</div>
          <div className="team-total">
            <b>
              <Num value={t.tokens.total} />
            </b>
            <span title="Average tokens per minute over the last 10 minutes">
              <Icon name="gauge" />
              {compact(t.tokensPerMinuteNow)} tok/min
            </span>
          </div>
          <Traffic board={board} />
        </a>
        <div className="summary-metrics">
          {metrics.map((m) => (
            <a href={m.href} key={m.icon} title={m.title} onClick={go}>
              <span>
                <Icon name={m.icon} />
                {m.label}
                {m.icon === "wallet" && cost !== null && unpriced.length > 0 && (
                  <small role="img" aria-label="Excludes unpriced models">
                    ⓘ
                  </small>
                )}
              </span>
              <b>{m.value}</b>
            </a>
          ))}
        </div>
      </section>
      {board.pools.length > 0 && (
        <a className="summary-quota" href={hrefFor({ view: "usage", usage: "quota" })} onClick={go}>
          <h2>
            Weekly quota left <Icon name="open" />
          </h2>
          {board.pools.map((pool) => {
            const frac = pool.capacity ? pool.remaining / pool.capacity : 0;
            return (
              <div
                key={pool.provider}
                data-provider={pool.provider}
                className="quota-line"
                title={`${pool.remaining.toFixed(1)}% left of ${pool.capacity}% pooled capacity`}
              >
                <span>{providerLabel(pool.provider)}</span>
                <i>
                  <i style={{ width: Math.max(0, Math.min(100, frac * 100)) + "%" }} />
                </i>
                <b>{pool.capacity ? pct(frac) : "–"}</b>
              </div>
            );
          })}
        </a>
      )}
    </aside>
  );
}
