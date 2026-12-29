import { compact, dayLabel, full, monthLabel } from "./format.ts";
import { ease, frameMs, motionMs, rollingNumber } from "./share-motion.ts";
import { type Card, cards, shareDescription, type ShareStats, tokenPercent } from "./share-stats.ts";

export type CardTheme = "light" | "dark";
export type CardFormat = "png" | "gif";
export const CARD_SIZE = 1080;
const left = 76;
const right = CARD_SIZE - left;
const width = right - left;

const themes = {
  light: {
    bg: "#fcfcff",
    ink: "#15151d",
    muted: "#616171",
    grid: "#dedee9",
    accent: "#6246e8",
    bar: "#ada1f9",
    claude: ["#ef6332", "#ffa265", "#ffcaa0", "#ac431d", "#db865a", "#ffaf94", "#ac6848"],
    gemini: ["#0878fc", "#68b8ff", "#a1d5ff", "#355ce8", "#537ddd", "#3398cf", "#276589"],
    openai: ["#101014", "#676777", "#9494a2", "#353542", "#72728e", "#4a4a66", "#3f3f58"],
    other: ["#bdbdca", "#8f829e", "#777788", "#68687d", "#8a8a92", "#9f99a8", "#656571"],
  },
  dark: {
    bg: "#111116",
    ink: "#fafafe",
    muted: "#b2b2c2",
    grid: "#32323e",
    accent: "#ad9cff",
    bar: "#6f60c9",
    claude: ["#ff713f", "#ffa666", "#ffd1a2", "#c15132", "#e78a5e", "#ffbd81", "#ac6848"],
    gemini: ["#338cff", "#84c1ff", "#b4deff", "#506af7", "#648bf8", "#339cd4", "#2275ce"],
    openai: ["#ffffff", "#ababbd", "#83839c", "#dadae8", "#9494b0", "#727288", "#c6c6d7"],
    other: ["#5a5a6c", "#8f829e", "#777788", "#68687d", "#8a8a92", "#9f99a8", "#656571"],
  },
};

function drawCard(stats: ShareStats, card: Card, theme: CardTheme, scale: number) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = CARD_SIZE * scale;
  const ctx = canvas.getContext("2d", { willReadFrequently: scale === 1 })!;
  ctx.scale(scale, scale);
  const c = themes[theme];
  ctx.fillStyle = c.bg;
  ctx.fillRect(0, 0, CARD_SIZE, CARD_SIZE);

  const counters: ((ms: number) => void)[] = [];
  function text(
    value: string,
    x: number,
    y: number,
    size: number,
    {
      weight = 550,
      color = c.ink,
      align = "left",
      max = width,
      spacing = 0,
      rollAt,
    }: {
      weight?: number;
      color?: string;
      align?: CanvasTextAlign;
      max?: number;
      spacing?: number;
      rollAt?: number;
    } = {},
  ) {
    ctx.fillStyle = color;
    ctx.font = `${weight} ${size}px "Inter Tight Variable", sans-serif`;
    const tracking = `${size * spacing}px`;
    ctx.letterSpacing = tracking;
    ctx.textAlign = align;
    const measured = ctx.measureText(value).width;
    const ratio = Math.min(1, max / measured);
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(ratio, ratio);
    if (scale === 1 && rollAt !== undefined && /\d/.test(value)) {
      counters.push(rollingNumber(ctx, value, size, tracking, rollAt));
    } else {
      ctx.fillText(value, 0, 0);
    }
    ctx.restore();
    return measured * ratio;
  }

  const label = { weight: 480, color: c.muted };
  const number = { weight: 620, spacing: -0.022 };
  const { chart, mix } = stats;

  text(stats.name, left, 102, 40, { weight: 650, max: 350 });
  text(stats.period, right, 102, 34, { ...label, align: "right", max: 545 });
  if (stats.filter) text(stats.filter, right, 146, 29, { ...label, align: "right", max: 550 });

  function metric(x: number, y: number, title: string, value: string, rollAt: number, max = 428) {
    text(title, x, y, 37, { ...label, max });
    text(value, x - 2, y + 85, 78, { ...number, max, rollAt });
  }

  function totals() {
    const tokens = text(stats.tokens, left - 7, 320, 200, { ...number, max: 646, rollAt: 0 });
    text("tokens", left + tokens + 20, 320, 86, number);
    const price = text(stats.apiValue, left, 407, 61, { ...number, color: c.accent, max: 505, rollAt: 220 });
    text("API equivalent", left + price + 20, 407, 52, label);

    stats.highlights.forEach(({ label, value }, i) => {
      metric(i % 2 ? 573 : left, i < 2 ? 726 : 910, label, value, 510 + i * 110);
    });

    // Each point is the running token total at the end of a day (or interval).
    const { cumulative } = chart;
    text("Cumulative tokens", left, 493, 33, label);
    const bottom = 635;
    const top = 523;
    const max = cumulative.at(-1)! || 1;
    const step = (width - 12) / (cumulative.length - 1);
    const fill = ctx.createLinearGradient(0, top, 0, bottom + 23);
    fill.addColorStop(0, `${c.accent}50`);
    fill.addColorStop(1, c.bg);
    const heights = cumulative.map((n) => bottom - (n / max) * (bottom - top));
    function trace(progress: number, dot: number) {
      const end = progress * (heights.length - 1);
      const index = Math.floor(end);
      const x = left + end * step;
      const y = heights[index]! + ((heights[index + 1] ?? heights[index]!) - heights[index]!) * (end - index);
      ctx.beginPath();
      ctx.moveTo(left, bottom);
      for (let i = 1; i <= index; i++) ctx.lineTo(left + i * step, heights[i]!);
      ctx.lineTo(x, y);
      ctx.strokeStyle = c.accent;
      ctx.lineJoin = ctx.lineCap = "round";
      ctx.lineWidth = 9;
      ctx.stroke();
      ctx.lineTo(x, bottom + 24);
      ctx.lineTo(left, bottom + 24);
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, y, 14 * dot, 0, Math.PI * 2);
      ctx.fillStyle = c.accent;
      ctx.fill();
    }
    return (ms: number) => {
      const progress = ease((ms - 200) / 1190);
      // Leave a faint track while the leading dot draws the line.
      if (progress < 1) {
        const fade = ease(ms / 260);
        ctx.globalAlpha = (1 - fade * 0.86) * (1 - ease((progress - 0.92) / 0.08));
        trace(1, 1 - fade);
        ctx.globalAlpha = 1;
      }
      if (progress > 0) trace(progress, ease((ms - 200) / 100));
    };
  }

  function activity() {
    const streak = text(full(stats.streak), left - 5, 310, 162, { ...number, max: 395, rollAt: 0 });
    text(stats.streak === 1 ? "day" : "days", left + streak + 24, 310, 78, number);
    text("Current streak", left, 376, 42, label);
    text(full(stats.activeDays), right, 310, 148, { ...number, align: "right", max: 305, rollAt: 180 });
    text(stats.activeDays === 1 ? "Active day" : "Active days", right, 376, 42, { ...label, align: "right" });

    const start = left + 115;
    const top = 530;
    const bottom = 779;
    const pitch = (right - start) / chart.bars.length;
    const barWidth = Math.min(64, pitch * 0.73);
    const title = chart.step === 1 ? "Daily tokens" : `Daily peaks in ${chart.step}-day intervals`;
    text(title, left, 469, 45, { weight: 620 });
    for (const fraction of [1, 0.5, 0]) {
      const y = bottom - (bottom - top) * fraction;
      text(compact(chart.peak * fraction), left, y + 10, 31, { ...label, max: 96 });
      ctx.fillStyle = c.grid;
      ctx.fillRect(start, y - 1, right - start, 2);
    }
    const ticks = Math.min(chart.bars.length, chart.step > 30 ? 4 : 5);
    for (let i = 0; i < ticks; i++) {
      const index = Math.round((i * (chart.bars.length - 1)) / Math.max(1, ticks - 1));
      const day = new Date(Date.parse(chart.first) + index * chart.step * 86_400_000).toISOString().slice(0, 10);
      const date = chart.step > 30 ? monthLabel(day.slice(0, 7)) : dayLabel(day, false);
      const mid = Math.min(right - (chart.step > 30 ? 64 : 42), start + pitch * (index + 0.5));
      text(date, mid, bottom + 47, 29, { ...label, align: "center" });
    }

    metric(left, 916, "Daily average", stats.dailyAverage, 670);
    metric(573, 916, `Peak on ${dayLabel(chart.peakDay, false)}`, compact(chart.peak), 870);
    return (ms: number) => {
      chart.bars.forEach((value, i) => {
        if (!value) return;
        const h = Math.max(4, ((bottom - top) * value) / chart.peak) * grow(ms, i / chart.bars.length);
        ctx.fillStyle = value === chart.peak ? c.accent : c.bar;
        ctx.beginPath();
        ctx.roundRect(start + pitch * (i + 0.5) - barWidth / 2, bottom - h, barWidth, h, [6, 6, 0, 0]);
        ctx.fill();
      });
    };
  }

  function models() {
    text("Token share", left - 3, 235, 92, { ...number, max: 605 });
    text(`${full(mix.count)} ${mix.count === 1 ? "model" : "models"}`, right, 234, 40, {
      ...label,
      align: "right",
      max: 280,
      rollAt: 0,
    });
    const colors: string[] = [];
    const columns = 25;
    const rows = 8;
    const pitch = (width + 6) / columns;
    const gridTop = 288;
    let share = 0;
    mix.rows.forEach((row, i) => {
      const shade = mix.rows.slice(0, i).filter((prev) => prev.family === row.family).length;
      const color = c[row.family][shade]!;
      share += row.share;
      // Round cumulative boundaries so the 200 cells always add up to one whole grid.
      while (colors.length < Math.round(share * columns * rows)) colors.push(color);
      const y = 653 + i * Math.min(93, 350 / Math.max(1, mix.rows.length - 1));
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.roundRect(left, y - 30, 30, 30, 6);
      ctx.fill();
      text(row.name, left + 52, y, 40, { max: 670, weight: 510 });
      text(tokenPercent(row.share), right, y, 40, { align: "right", weight: 610, rollAt: 200 + i * 110 });
    });
    if (!mix.rows.length) text("No model breakdown available", left, 535, 46, label);
    return (ms: number) => {
      colors.forEach((color, i) => {
        const col = Math.floor(i / rows);
        const row = i % rows;
        const side = pitch - 6;
        const size = side * grow(ms, (col + row * 0.6) / (columns + rows * 0.6));
        const offset = (side - size) / 2;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.roundRect(left + col * pitch + offset, gridTop + row * pitch + offset, size, size, size * 0.2);
        ctx.fill();
      });
    };
  }

  const plot = { totals, activity, models }[card]();
  // Keep the labels and axes stationary while the digits and chart move.
  const base = scale === 1 ? ctx.getImageData(0, 0, CARD_SIZE, CARD_SIZE) : null;
  function frame(ms: number) {
    if (base) ctx.putImageData(base, 0, 0);
    for (const draw of counters) draw(ms);
    plot(ms);
  }
  frame(motionMs);
  return { canvas, ctx, frame };
}

function grow(ms: number, offset: number) {
  const out = ease((ms - offset * 160) / 260);
  const rise = ease((ms - 270 - offset * 830) / 450);
  return 1 - 0.9 * out * (1 - rise);
}

function loadFonts(stats: ShareStats) {
  return document.fonts.load(
    '600 40px "Inter Tight Variable"',
    [stats.name, stats.period, ...stats.mix.rows.map((m) => m.name)].join(" "),
  );
}

async function renderPng(stats: ShareStats, card: Card, theme: CardTheme) {
  await loadFonts(stats);
  const { canvas } = drawCard(stats, card, theme, 2);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("Could not encode PNG"))));
  });
}

// The preview, single download and ZIP share the same encoded bytes for this snapshot and theme.
export function createPngSet(stats: ShareStats, theme: CardTheme) {
  const images: Partial<Record<Card, Promise<Blob>>> = {};
  return (card: Card) => (images[card] ??= renderPng(stats, card, theme));
}

export async function zipPngs(stats: ShareStats, getPng: ReturnType<typeof createPngSet>, signal: AbortSignal) {
  const { zipSync, strToU8 } = await import("fflate");
  const files: Record<string, Uint8Array> = {};
  for (const [index, card] of cards.entries()) {
    signal.throwIfAborted();
    const png = await getPng(card);
    const name = `${index + 1}-${card}`;
    files[`${name}.png`] = new Uint8Array(await png.arrayBuffer());
    files[`${name}-alt.txt`] = strToU8(shareDescription(stats, card));
  }
  signal.throwIfAborted();
  const zip = zipSync(files, { level: 0 });
  return new Blob([zip.slice()], { type: "application/zip" });
}

export async function renderGif(stats: ShareStats, choice: Card | "all", theme: CardTheme, signal: AbortSignal) {
  await loadFonts(stats);
  const { GIFEncoder, applyPalette, quantize, nearestColorIndex } = await import("gifenc");
  const gif = GIFEncoder();
  const size = CARD_SIZE;
  for (const card of choice === "all" ? cards : [choice]) {
    signal.throwIfAborted();
    const { ctx, frame } = drawCard(stats, card, theme, 1);
    const pixels = () => ctx.getImageData(0, 0, size, size).data;
    const poster = pixels();
    const palette = quantize(poster, 255);
    const table = [...palette, [0, 0, 0]];
    const cover = applyPalette(poster, palette);
    // gifenc normally rebuilds its color lookup for every full frame. Reuse the
    // poster's color matches so stationary antialiased edges never shimmer.
    const colors = new Map<number, number>();
    let previous = new Uint32Array(poster.buffer);
    for (let i = 0; i < previous.length; i++) colors.set(previous[i]!, cover[i]!);
    const delta = new Uint8Array(previous.length);
    // The first full frame doubles as a poster. Later slides have their own local color table.
    gif.writeFrame(cover, size, size, { palette: table, delay: 220, dispose: 1 });
    let lastYield = performance.now();
    for (let ms = frameMs; ms <= motionMs; ms += frameMs) {
      if (performance.now() - lastYield >= 16) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        lastYield = performance.now();
      }
      signal.throwIfAborted();
      frame(ms);
      const data = pixels();
      const next = new Uint32Array(data.buffer);
      delta.fill(palette.length);
      for (let i = 0; i < next.length; i++) {
        const color = next[i]!;
        if (color === previous[i]) continue;
        let index = colors.get(color);
        if (index === undefined) {
          const j = i * 4;
          index = nearestColorIndex(palette, [data[j]!, data[j + 1]!, data[j + 2]!]);
          colors.set(color, index);
        }
        delta[i] = index;
      }
      previous = next;
      gif.writeFrame(delta, size, size, {
        palette: choice === "all" && card !== cards[0] ? table : undefined,
        delay: ms === motionMs ? 2400 : frameMs,
        transparent: true,
        transparentIndex: palette.length,
        dispose: 1,
      });
    }
  }
  gif.finish();
  return new Blob([gif.bytes()], { type: "image/gif" });
}
