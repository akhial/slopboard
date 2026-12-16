import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "./art.tsx";
import "./film.css";

interface FilmProps {
  src: string;
  poster: string;
  name: string;
  pauseKey: string;
}

function initiallyPaused(pauseKey: string) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return true;
  try {
    return window.localStorage.getItem(pauseKey) === "true";
  } catch {
    return false;
  }
}

// A single video surface survives data refreshes. Delay the source until the
// banner is visible, and never fetch the movie for a still-only session.
export function Film({ src, poster, name, pauseKey }: FilmProps) {
  const player = useRef<HTMLVideoElement>(null);
  const [paused, setPaused] = useState(() => initiallyPaused(pauseKey));
  const [failed, setFailed] = useState(false);
  const play = useCallback(
    (video: HTMLVideoElement) => {
      if (video.getAttribute("src") !== src) video.src = src;
      if (!video.paused) return;
      video.muted = true;
      video.play().catch((error) => {
        if (player.current === video && error.name !== "AbortError") setPaused(true);
      });
    },
    [src],
  );
  useEffect(() => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const change = () => setPaused(initiallyPaused(pauseKey));
    reduced.addEventListener("change", change);
    return () => reduced.removeEventListener("change", change);
  }, [pauseKey]);
  useEffect(() => {
    const video = player.current;
    if (!video || failed || paused) return;
    let inView = false;
    let current = true;
    const sync = () => {
      if (!current) return;
      if (inView && !document.hidden) play(video);
      else video.pause();
    };
    const observer = new window.IntersectionObserver(([entry]) => {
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
  }, [paused, failed, play]);
  const toggle = () => {
    // A browser that blocked autoplay may require play() during the click itself.
    if (paused && player.current) play(player.current);
    setPaused(!paused);
    try {
      window.localStorage.setItem(pauseKey, String(!paused));
    } catch {
      /* Keep this session's choice. */
    }
  };
  const label = `${paused ? "Play" : "Pause"} ${name} animation`;
  return (
    <>
      {failed ? (
        <img className="film" src={poster} alt="" />
      ) : (
        <video
          className="film"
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
