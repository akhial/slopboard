import { useEffect, useMemo, useRef, useState } from "react";
import type { PersonDetail } from "../shared/api.ts";
import { Icon } from "./art.tsx";
import { CARD_SIZE, type CardFormat, type CardTheme, createPngSet, renderGif, zipPngs } from "./share-card.ts";
import { videoFps } from "./share-motion.ts";
import { type Card, cardNames, cards, shareDescription, type ShareStats, shareStats } from "./share-stats.ts";
import "./share-dialog.css";

export function ShareStatsButton({ detail, disabled }: { detail: PersonDetail; disabled: boolean }) {
  // Freeze on open so background polling can't change the image between preview and download.
  const [stats, setStats] = useState<ShareStats | null>(null);
  if (!detail.summary.tokens.total || !detail.daily.length) return null;
  return (
    <>
      <button
        className="share-open"
        type="button"
        disabled={disabled}
        aria-haspopup="dialog"
        onClick={() => setStats(shareStats(detail))}
      >
        <Icon name="download" /> Export
      </button>
      {stats && <ShareDialog stats={stats} close={() => setStats(null)} />}
    </>
  );
}

function initialTheme(): CardTheme {
  const theme = document.documentElement.dataset.theme;
  return theme === "light" || (theme === "system" && window.matchMedia("(prefers-color-scheme: light)").matches)
    ? "light"
    : "dark";
}

function DownloadSet({
  stats,
  theme,
  getPng,
}: {
  stats: ShareStats;
  theme: CardTheme;
  getPng: ReturnType<typeof createPngSet>;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let link: string | undefined;
    zipPngs(stats, getPng, signal)
      .then((blob) => {
        if (signal.aborted) return;
        link = URL.createObjectURL(blob);
        setUrl(link);
      })
      .catch(() => {
        if (!signal.aborted) setFailed(true);
      });
    return () => {
      controller.abort();
      if (link) URL.revokeObjectURL(link);
    };
  }, [stats, getPng]);

  if (failed) return <span role="alert">Couldn’t prepare ZIP</span>;
  return url ? (
    <a href={url} download={`usage-${stats.month}-${theme}.zip`}>
      All PNGs (.zip)
    </a>
  ) : (
    <span role="status">Preparing ZIP…</span>
  );
}

function ShareDialog({ stats, close }: { stats: ShareStats; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const preview = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [theme, setTheme] = useState(initialTheme);
  const [format, setFormat] = useState<CardFormat>("png");
  const [card, setCard] = useState<Card | "all">("totals");
  const [image, setImage] = useState<{ url: string; bytes: number; name: string } | null>(null);
  const [error, setError] = useState("");
  const [resolution, setResolution] = useState(CARD_SIZE);
  const [progress, setProgress] = useState(0);
  const [copy, setCopy] = useState("Copy alt text");
  const getPng = useMemo(() => createPngSet(stats, theme), [stats, theme]);
  const alt = shareDescription(stats, card);
  const size = format === "mp4" ? resolution : format === "png" ? CARD_SIZE * 2 : CARD_SIZE;
  const suffix = format === "mp4" ? `-${size}` : "";
  const download = `usage-${stats.month}-${card === "all" ? "combined" : card}-${theme}${suffix}.${format}`;
  const file = image?.name === download ? image : null;

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    setImage(null);
    setCopy("Copy alt text");
    setError("");
    setProgress(0);
    setPlaying(false);
    const { signal } = controller;
    async function render() {
      if (format === "mp4") {
        if (typeof VideoEncoder === "undefined") {
          throw new DOMException("WebCodecs unavailable", "NotSupportedError");
        }
        const { renderMp4 } = await import("./share-mp4.ts");
        return renderMp4(stats, card, theme, size, signal, (percent) => {
          if (!signal.aborted) setProgress(percent);
        });
      }
      if (format === "png" && card !== "all") return getPng(card);
      return renderGif(stats, card, theme, signal);
    }
    render()
      .then((blob) => {
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setImage({ url, bytes: blob.size, name: download });
      })
      .catch((reason) => {
        if (signal.aborted) return;
        setError(
          format === "mp4" && reason?.name === "NotSupportedError"
            ? "H.264 video export is unavailable here. Try another browser or choose GIF."
            : "Couldn’t create this export. Try another format or reopen the export.",
        );
      });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [stats, theme, format, card, size, download, getPng]);

  function togglePreview() {
    const video = preview.current;
    if (!video) return;
    if (video.paused) void video.play().catch(() => setPlaying(false));
    else video.pause();
  }

  async function copyAlt() {
    try {
      await navigator.clipboard.writeText(alt);
      setCopy("Alt text copied");
    } catch {
      setCopy("Couldn’t copy alt text");
    }
  }

  return (
    <dialog
      className="share-dialog"
      aria-labelledby="share-title"
      ref={ref}
      onClose={close}
      onClick={(e) => {
        if (e.target === ref.current) ref.current.close();
      }}
    >
      <div className="share-body">
        <div className="share-heading">
          <h2 id="share-title">Export stats</h2>
          <button type="button" aria-label="Close export" onClick={() => ref.current?.close()}>
            <Icon name="close" />
          </button>
        </div>
        <div className="share-preview">
          {file ? (
            format === "mp4" ? (
              <video
                ref={preview}
                src={file.url}
                aria-label={alt}
                autoPlay
                muted
                loop
                playsInline
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
              />
            ) : (
              <img src={file.url} alt={alt} />
            )
          ) : error ? (
            <p role="alert">{error}</p>
          ) : (
            <p role="status">
              Preparing {format.toUpperCase()}…{format === "mp4" && <span aria-hidden="true"> {progress}%</span>}
            </p>
          )}
        </div>
        <div className="share-controls">
          <div className="share-picker">
            <h3>Card</h3>
            <div className="pf-switch" role="group" aria-label="Card">
              {cards.map((key) => (
                <button key={key} type="button" aria-pressed={card === key} onClick={() => setCard(key)}>
                  {cardNames[key]}
                </button>
              ))}
              {format !== "png" && (
                <button
                  type="button"
                  aria-pressed={card === "all"}
                  onClick={() => setCard("all")}
                  title={`Play all three in one ${format.toUpperCase()}`}
                >
                  All 3
                </button>
              )}
            </div>
          </div>
          <div>
            <h3>Theme</h3>
            <div className="pf-switch" role="group" aria-label="Theme">
              <button type="button" aria-pressed={theme === "light"} onClick={() => setTheme("light")}>
                <Icon name="sun" />
                Light
              </button>
              <button type="button" aria-pressed={theme === "dark"} onClick={() => setTheme("dark")}>
                <Icon name="moon" />
                Dark
              </button>
            </div>
          </div>
          <div>
            <h3>Format</h3>
            <div className="pf-switch" role="group" aria-label="Format">
              <button
                type="button"
                aria-pressed={format === "png"}
                onClick={() => {
                  if (card === "all") setCard("totals");
                  setFormat("png");
                }}
              >
                PNG
              </button>
              <button type="button" aria-pressed={format === "mp4"} onClick={() => setFormat("mp4")}>
                MP4
              </button>
              <button
                type="button"
                aria-pressed={format === "gif"}
                onClick={() => setFormat("gif")}
                title="Animated GIF"
              >
                GIF
              </button>
            </div>
          </div>
        </div>
        <p className="share-size">
          {format === "mp4" ? (
            <>
              <select
                aria-label="Video resolution"
                value={resolution}
                onChange={(e) => setResolution(Number(e.target.value))}
              >
                <option value={CARD_SIZE}>1080 × 1080</option>
                <option value={720}>720 × 720</option>
              </select>
              {" · "}
              {videoFps} fps
            </>
          ) : (
            `${size} × ${size} px`
          )}
          {file && `  ·  ${Math.ceil(file.bytes / 1024).toLocaleString("en-US")} KB`}
        </p>
        <p className="share-privacy">
          <Icon name="lock" />
          <span>
            Actual spend stays private.{" "}
            {stats.partial ? "The + means some models have no API list price." : "Only API list prices are used."}
          </span>
        </p>
        <div className="share-actions">
          {file ? (
            <a className="share-save" href={file.url} download={download}>
              <Icon name="download" />
              Download {format.toUpperCase()}
            </a>
          ) : (
            <button className="share-save" type="button" disabled>
              Download {format.toUpperCase()}
            </button>
          )}
          <div className="share-secondary">
            {format === "png" && <DownloadSet key={theme} stats={stats} theme={theme} getPng={getPng} />}
            {format === "mp4" && file && (
              <button type="button" onClick={togglePreview}>
                <Icon name={playing ? "pause" : "play"} />
                {playing ? "Pause preview" : "Play preview"}
              </button>
            )}
            <button type="button" onClick={copyAlt} aria-live="polite">
              <Icon name={copy === "Alt text copied" ? "check" : "copy"} />
              {copy}
            </button>
          </div>
        </div>
      </div>
    </dialog>
  );
}
