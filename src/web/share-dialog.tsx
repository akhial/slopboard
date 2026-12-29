import { useEffect, useRef, useState } from "react";
import type { PersonDetail } from "../shared/api.ts";
import { Icon } from "./art.tsx";
import { CARD_SIZE, type CardFormat, type CardTheme, renderCard } from "./share-card.ts";
import { shareDescription, type ShareStats, shareStats } from "./share-stats.ts";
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

function ShareDialog({ stats, close }: { stats: ShareStats; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [theme, setTheme] = useState(initialTheme);
  const [format, setFormat] = useState<CardFormat>("png");
  const [file, setFile] = useState<{ url: string; bytes: number } | null>(null);
  const [error, setError] = useState(false);
  const [copy, setCopy] = useState("Copy alt text");
  const alt = shareDescription(stats);
  const size = CARD_SIZE * (format === "png" ? 2 : 1);
  const download = `slopboard-${stats.month}-${theme}.${format}`;

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    setFile(null);
    setError(false);
    renderCard(stats, theme, format, controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setFile({ url, bytes: blob.size });
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [stats, theme, format]);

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
            <img src={file.url} alt={alt} />
          ) : error ? (
            <p role="alert">Couldn’t create this image. Try another format or reopen the export.</p>
          ) : (
            <p role="status">Preparing {format.toUpperCase()}…</p>
          )}
        </div>
        <div className="share-controls">
          <div>
            <h3>Theme</h3>
            <div className="pf-switch" role="group" aria-label="Image theme">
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
            <div className="pf-switch" role="group" aria-label="Image format">
              <button type="button" aria-pressed={format === "png"} onClick={() => setFormat("png")}>
                PNG
              </button>
              <button type="button" aria-pressed={format === "gif"} onClick={() => setFormat("gif")}>
                Animated GIF
              </button>
            </div>
          </div>
        </div>
        <p className="share-size">
          {size} × {size} px{file && `  ·  ${Math.ceil(file.bytes / 1024).toLocaleString("en-US")} KB`}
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
          <button type="button" onClick={copyAlt} aria-live="polite">
            <Icon name={copy === "Alt text copied" ? "check" : "copy"} />
            {copy}
          </button>
        </div>
      </div>
    </dialog>
  );
}
