import { BufferTarget, CanvasSource, canEncodeVideo, Mp4OutputFormat, Output, Quality } from "mediabunny";
import { CARD_SIZE, type CardTheme, drawCard, loadFonts } from "./share-card.ts";
import { videoFps, videoFrames } from "./share-motion.ts";
import { type Card, cards, type ShareStats } from "./share-stats.ts";

export async function renderMp4(
  stats: ShareStats,
  choice: Card | "all",
  theme: CardTheme,
  size: number,
  signal: AbortSignal,
  progress: (percent: number) => void,
) {
  signal.throwIfAborted();
  const encoding = {
    codec: "avc" as const,
    // H.264 High Profile at level 4.2 (1080 square) or 3.2 (720 square).
    fullCodecString: size === CARD_SIZE ? "avc1.64002a" : "avc1.640020",
    quality: new Quality(size === CARD_SIZE ? 12_000_000 : 6_000_000),
    contentHint: "text",
  };
  if (!(await canEncodeVideo("avc", { ...encoding, width: size, height: size, frameRate: videoFps }))) {
    throw new DOMException("H.264 encoding unavailable", "NotSupportedError");
  }
  await loadFonts(stats);
  signal.throwIfAborted();
  const canvas = document.createElement("canvas");
  const source = new CanvasSource(canvas, encoding);
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() });
  output.addVideoTrack(source, { frameRate: videoFps });
  const selection = choice === "all" ? cards : [choice];
  try {
    await output.start();
    for (const [index, card] of selection.entries()) {
      signal.throwIfAborted();
      const { frame } = drawCard(stats, card, theme, "mp4", size, canvas);
      const frames = videoFrames(index);
      let previous = -1;
      for (const [i, { timestamp, ms, keyFrame }] of frames.entries()) {
        signal.throwIfAborted();
        // Repeat the same canvas during holds. Keep the file constant-rate
        // regardless of how quickly the device can draw or encode it.
        if (ms !== previous) frame(ms);
        previous = ms;
        await source.add(timestamp, 1 / videoFps, { keyFrame });
        if (i % 12 === 0) progress(Math.floor(((index + i / frames.length) / selection.length) * 100));
      }
    }
    signal.throwIfAborted();
    await output.finalize();
    return new Blob([output.target.buffer!], { type: "video/mp4" });
  } finally {
    if (output.state === "started") await output.cancel();
  }
}
