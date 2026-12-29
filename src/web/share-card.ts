import { compact, dayLabel, full, monthLabel } from "./format.ts";
import helmet from "./helmet.webp";
import mask from "./helmet-mask.webp";
import { type ShareStats, tokenPercent } from "./share-stats.ts";

export type CardTheme = "light" | "dark";
export const CARD_SIZE = 1080;

const themes = {
  dark: {
    bg: "#101115",
    ink: "#faf9f6",
    muted: "#b6b7c2",
    line: "#33353d",
    bar: "#ffd254",
    base: "#e6a521",
    hot: "#ff7145",
    gold: "#ffcf3f",
    claude: ["#f57546", "#ffa46c", "#ffd2a3", "#d65329", "#f28c58", "#ffbd81", "#b24d34"],
    gemini: ["#388aff", "#7abaff", "#b4deff", "#506af7", "#648bf8", "#339cd4", "#2275ce"],
    openai: ["#ffffff", "#b0b9ce", "#8892af", "#dee1ed", "#9aa7bd", "#758095", "#d0d9e7"],
    other: ["#636572", "#9088a8", "#83808f", "#737989", "#8b909b", "#878997", "#686b79"],
  },
  light: {
    bg: "#faf9f6",
    ink: "#141519",
    muted: "#525661",
    line: "#d9d9d7",
    bar: "#ffcb2c",
    base: "#e7a214",
    hot: "#ec5426",
    gold: "#eca905",
    claude: ["#e96131", "#fa9761", "#ffbe83", "#be4628", "#eb7744", "#fcab70", "#ab4333"],
    gemini: ["#1671fa", "#589aff", "#8ac5ff", "#435ce8", "#5177dd", "#1987bd", "#1d698a"],
    openai: ["#101115", "#53596c", "#7b8498", "#323746", "#6c7491", "#424961", "#636c89"],
    other: ["#a3a5ac", "#847f9b", "#747283", "#666e7d", "#828891", "#8c8f98", "#9799a2"],
  },
};

async function loadImage(src: string) {
  const image = new Image();
  image.src = src;
  await image.decode();
  return image;
}

// Tint and clip the same helmet art used in the profile header.
async function cardHelmet() {
  const [art, clip] = await Promise.all([loadImage(helmet), loadImage(mask)]);
  const canvas = document.createElement("canvas");
  canvas.width = art.width;
  canvas.height = art.height;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#ffc32a";
  ctx.fillRect(0, 0, art.width, art.height);
  ctx.drawImage(art, 0, 0);
  ctx.globalCompositeOperation = "destination-in";
  ctx.drawImage(clip, 0, 0);
  return canvas;
}

const left = 54;
const right = CARD_SIZE - left;

async function drawCard(stats: ShareStats, theme: CardTheme, scale: number) {
  const [avatar] = await Promise.all([
    cardHelmet(),
    document.fonts.load('800 40px "Archivo Variable"', `${stats.name} Slopboard`),
    document.fonts.load('600 24px "Inter Tight Variable"', stats.period),
  ]);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = CARD_SIZE * scale;
  const ctx = canvas.getContext("2d", { willReadFrequently: scale === 1 })!;
  ctx.scale(scale, scale);
  const c = themes[theme];
  ctx.fillStyle = c.bg;
  ctx.fillRect(0, 0, CARD_SIZE, CARD_SIZE);

  function text(
    value: string,
    x: number,
    y: number,
    size: number,
    {
      weight = 550,
      color = c.ink,
      align = "left",
      max = right - left,
      display = false,
      spacing = -0.012,
    }: {
      weight?: number;
      color?: string;
      align?: CanvasTextAlign;
      max?: number;
      display?: boolean;
      spacing?: number;
    } = {},
  ) {
    ctx.fillStyle = color;
    ctx.font = `${weight} ${size}px "${display ? "Archivo" : "Inter Tight"} Variable", sans-serif`;
    ctx.letterSpacing = `${size * spacing}px`;
    ctx.textAlign = align;
    const width = ctx.measureText(value).width;
    if (width > max) {
      ctx.save();
      ctx.translate(x, y);
      const ratio = max / width;
      ctx.scale(ratio, ratio);
      ctx.fillText(value, 0, 0);
      ctx.restore();
    } else ctx.fillText(value, x, y);
  }

  function rule(y: number) {
    ctx.fillStyle = c.line;
    ctx.fillRect(left, y, right - left, 2);
  }

  const label = { weight: 550, color: c.muted };
  const heading = { display: true, weight: 780, spacing: -0.035 };
  const number = { display: true, weight: 800, spacing: -0.05 };

  ctx.drawImage(avatar, left - 5, 32, 90, 82);
  text(stats.name, 155, 75, 44, { ...heading, max: 570 });
  text([stats.period, stats.filter].filter(Boolean).join("  /  "), 156, 110, 26, { ...label, max: 589 });
  ctx.save();
  ctx.translate(right, 88);
  ctx.transform(1, 0, -0.18, 1, 0, 0);
  text("Slopboard", 0, 0, 38, { ...number, align: "right", weight: 900, spacing: -0.065 });
  ctx.restore();
  ctx.save();
  ctx.translate(786, 59);
  ctx.scale(1.17, 1.17);
  ctx.fillStyle = c.gold;
  ctx.fill(new Path2D("M12 0h21l-5 7H14l-2 3h15L17 26H0l5-7h10l2-3H2z"));
  ctx.restore();
  rule(143);

  text("Total tokens", left, 200, 29, label);
  text(stats.tokens, left - 4, 286, 93, { ...number, max: 317 });
  text("API equivalent", 407, 200, 29, label);
  text(stats.apiValue, 404, 286, 78, { ...number, max: 351 });
  text("Current streak", right, 200, 29, { ...label, align: "right" });
  const unit = stats.streak === 1 ? "day" : "days";
  text(unit, right, 285, 39, { ...heading, align: "right" });
  text(full(stats.streak), right - ctx.measureText(unit).width - 12, 286, 78, { ...number, max: 126, align: "right" });
  if (stats.streak > 0) {
    ctx.save();
    ctx.translate(809, 173);
    ctx.scale(1.42, 1.42);
    ctx.fillStyle = c.hot;
    ctx.fill(new Path2D("M10 0C12 6 2 8 2 14a9 9 0 0018 0c0-4-2-7-4-9q0 4-3 5Q14 4 10 0"));
    ctx.fillStyle = c.bar;
    ctx.fill(new Path2D("M11 12C11 15 7 16 7 19a4 4 0 008 0q0-3-4-7"));
    ctx.restore();
  }

  const { chart, mix } = stats;
  const title = chart.step === 1 ? "Daily tokens" : `Daily peaks · ${chart.step}-day groups`;
  text(title, left, 362, 34, { ...heading, max: 465 });
  if (chart.step === 1) {
    text(`·  ${stats.activeDays} active ${stats.activeDays === 1 ? "day" : "days"}`, 270, 361, 26, label);
  }
  const peak = `Peak of ${compact(chart.peak)} on ${dayLabel(chart.peakDay, false)}`;
  text(peak, right, 361, 28, { align: "right", weight: 670, max: 440 });
  const w = ctx.measureText(peak).width;
  ctx.fillStyle = c.hot;
  ctx.beginPath();
  ctx.roundRect(right - Math.min(w, 440) - 33, 340, 20, 20, 4);
  ctx.fill();

  const top = 394;
  const bottom = 544;
  const start = left + 84;
  const pitch = (right - start) / chart.bars.length;
  const width = Math.min(48, pitch * 0.73);
  for (const fraction of [1, 0.5, 0]) {
    const y = bottom - (bottom - top) * fraction;
    text(compact(chart.peak * fraction), left, y + 8, 23, { ...label, max: 72 });
    ctx.strokeStyle = c.line;
    ctx.lineWidth = 1.8;
    ctx.setLineDash(fraction ? [5, 6] : []);
    ctx.beginPath();
    ctx.moveTo(start, y);
    ctx.lineTo(right, y);
    ctx.stroke();
  }

  const gradient = ctx.createLinearGradient(0, top, 0, bottom);
  gradient.addColorStop(0, c.bar);
  gradient.addColorStop(1, c.base);
  const ticks = Math.min(chart.bars.length, 6);
  for (let i = 0; i < ticks; i++) {
    const index = Math.round((i * (chart.bars.length - 1)) / Math.max(1, ticks - 1));
    const day = new Date(Date.parse(chart.first) + index * chart.step * 86_400_000).toISOString().slice(0, 10);
    const date = chart.step > 30 ? monthLabel(day.slice(0, 7)) : dayLabel(day, false);
    text(date, Math.min(right - 38, start + pitch * (index + 0.5)), bottom + 39, 23, { ...label, align: "center" });
  }

  text("Model mix", left, 651, 34, heading);
  text(`·  ${mix.count} ${mix.count === 1 ? "model" : "models"}`, 239, 650, 26, label);
  text("Share of tokens", right, 650, 26, { ...label, align: "right" });
  const gridTop = 680;
  const gridHeight = 246;
  const colors: string[] = [];
  let share = 0;
  mix.rows.forEach((row, i) => {
    const shade = mix.rows.slice(0, i).filter((prev) => prev.family === row.family).length;
    const color = c[row.family][shade]!;
    share += row.share;
    // Round cumulative boundaries so the 200 cells always add up to one whole grid.
    while (colors.length < Math.round(share * 200)) colors.push(color);
    const y = gridTop + (gridHeight / mix.rows.length) * (i + 0.5);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(602, y - 10, 20, 20, 4);
    ctx.fill();
    text(row.name, 636, y + 9, 26, { max: 282, weight: 565 });
    text(tokenPercent(row.share), right, y + 9, 26, { align: "right", weight: 660 });
  });

  rule(957);
  stats.highlights.forEach(({ label: name, value }, i) => {
    const x = [left, 308, 559, 837][i]!;
    text(value, x, 1014, 46, { ...number, max: i === 3 ? 189 : 232 });
    text(name, x, 1048, 26, { ...label, max: i === 3 ? 189 : 230 });
  });

  // Paint the two moving parts separately. Static text and art stay identical in every frame.
  const axis = scale === 1 ? ctx.getImageData(start, top - 1, right - start, bottom - top + 2) : null;
  function frame(progress: number) {
    if (axis) ctx.putImageData(axis, start, top - 1);
    ctx.fillStyle = c.bg;
    ctx.fillRect(left, gridTop, 496, gridHeight);
    colors.forEach((color, i) => {
      const col = Math.floor(i / 10);
      const row = col % 2 ? 9 - (i % 10) : i % 10;
      const size = 21 * grow(progress, (col + row * 0.6) / 25);
      const offset = (21 - size) / 2;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.roundRect(left + col * 25 + offset, gridTop + row * 25 + offset, size, size, size * 0.18);
      ctx.fill();
    });
    chart.bars.forEach((value, i) => {
      if (!value) return;
      const h = Math.max(3, ((bottom - top) * value) / chart.peak) * grow(progress, i / chart.bars.length);
      ctx.fillStyle = value === chart.peak ? c.hot : gradient;
      ctx.beginPath();
      ctx.roundRect(start + pitch * (i + 0.5) - width / 2, bottom - h, width, h, [4, 4, 0, 0]);
      ctx.fill();
    });
  }

  frame(1);
  return { canvas, ctx, frame };
}

function grow(progress: number, offset: number) {
  const t = Math.min(1, Math.max(0, (progress - offset * 0.56) / 0.44));
  return 0.1 + 0.9 * t * t * (3 - 2 * t);
}

export type CardFormat = "png" | "gif";

export async function renderCard(stats: ShareStats, theme: CardTheme, format: CardFormat, signal: AbortSignal) {
  const { canvas, ctx, frame } = await drawCard(stats, theme, format === "png" ? 2 : 1);
  if (format === "png") {
    return new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("Could not encode PNG"))));
    });
  }

  const { GIFEncoder, applyPalette, quantize } = await import("gifenc");
  const gif = GIFEncoder();
  const size = CARD_SIZE;
  const pixels = () => ctx.getImageData(0, 0, size, size).data;
  const poster = pixels();
  signal.throwIfAborted();
  const palette = quantize(poster, 255);
  const previous = applyPalette(poster, palette);
  // Start with the complete chart for clients that only show a poster frame.
  gif.writeFrame(previous, size, size, { palette: [...palette, [0, 0, 0]], delay: 350, dispose: 1 });
  for (let i = -9; i <= 30; i++) {
    // Yield between frames so closing the dialog or changing themes cancels the work.
    await new Promise((resolve) => setTimeout(resolve, 0));
    signal.throwIfAborted();
    frame(i < 0 ? -i / 10 : i / 30);
    // Leave the previous frame in place and only encode the pixels that changed.
    const next = applyPalette(pixels(), palette);
    for (let j = 0; j < next.length; j++) {
      if (next[j] === previous[j]) next[j] = palette.length;
      else previous[j] = next[j]!;
    }
    gif.writeFrame(next, size, size, {
      delay: i === 30 ? 3000 : 40,
      transparent: true,
      transparentIndex: palette.length,
      dispose: 1,
    });
  }
  gif.finish();
  return new Blob([gif.bytes()], { type: "image/gif" });
}
