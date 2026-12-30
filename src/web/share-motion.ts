// GIF delays are whole centiseconds. At 50 fps all three 1080px cards
// fit under 300 million decoded pixels.
export const frameMs = 20;
export const motionMs = 1560;
export const openingMs = 100;
export const holdMs = 2400;
export const videoFps = 60;

// Round absolute boundaries so each card starts on a keyframe without
// accumulating timing drift across the combined clip.
export function videoFrames(cardIndex: number) {
  const perCard = ((openingMs + motionMs + holdMs) * videoFps) / 1000;
  const start = Math.round(cardIndex * perCard);
  const end = Math.round((cardIndex + 1) * perCard);
  return Array.from({ length: end - start }, (_, i) => ({
    timestamp: (start + i) / videoFps,
    ms: Math.min(motionMs, Math.max(0, (i * 1000) / videoFps - openingMs)),
    keyFrame: i % videoFps === 0,
  }));
}

const settleMs = 120;

export function ease(t: number) {
  const u = Math.min(1, Math.max(0, t));
  return u * u * (3 - 2 * u);
}

export function grow(ms: number, offset: number) {
  const riseMs = 560;
  return ease((ms - offset * (motionMs - riseMs)) / riseMs);
}

// Match the token readout to the height of the moving endpoint between days.
export function cumulativeShare(totals: number[], progress: number) {
  const end = (totals.length - 1) * progress;
  const i = Math.floor(end);
  const value = totals[i]! + ((totals[i + 1] ?? totals[i]!) - totals[i]!) * (end - i);
  return value / (totals.at(-1)! || 1);
}

// Each reading has the same columns. An empty string hides a place until
// it is needed, so the opening zero gives no hint of the final magnitude.
export function counterReadings(value: string, steps: number, cumulative?: number[]) {
  const match = /^(\D*)([\d,]+)(\.\d+)?(.*)$/.exec(value);
  if (!match) return [Array.from(value), Array.from(value)];
  const [, prefix = "", whole = "", fraction = "", suffix = ""] = match;
  const compact = /^[KMBT]$/.test(suffix);
  // Count through tenths on the way to a small round total like 1B.
  const decimal = fraction || (compact && whole.length === 1 ? ".0" : "");
  const places = Math.max(0, decimal.length - 1);
  const target = Number(whole.replaceAll(",", "") + decimal.slice(1));
  const turns = Math.max(1, Math.min(steps, target));
  const label = suffix === " model" ? " models" : suffix;
  return Array.from({ length: turns + 1 }, (_, i) => {
    const last = i === turns;
    const progress = cumulative ? cumulativeShare(cumulative, i / turns) : i / turns;
    const units = last ? target : Math.max(0, Math.min(target - 1, Math.floor(target * progress)));
    const digits = String(units).padStart(places + 1, "0");
    const split = digits.length - places;
    let integer = digits.slice(0, split);
    if (whole.includes(",")) integer = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    const decimals = last ? fraction : units && places ? `.${digits.slice(split)}` : "";
    const showUnit = !compact || units > 0 || last;
    const singular = units === 1 && label.endsWith(" models");
    return [
      ...Array.from(prefix, (c) => (!last && (c === "<" || c === ">") ? "" : c)),
      ...Array.from(integer.padStart(whole.length), (c) => c.trim()),
      ...Array.from(decimal, (_, j) => decimals[j] ?? ""),
      ...Array.from(label, (c) => (!showUnit || (!last && c === "+") || (singular && c === "s") ? "" : c)),
    ];
  });
}

// A brief rebound after the last notch leaves the type on its exact baseline.
export function wheelPosition(ms: number, duration: number, steps: number) {
  if (ms <= duration) {
    // Ease into each reading just enough to make it legible mid-roll.
    const position = steps * ease(ms / duration);
    const t = position - Math.floor(position);
    return position + 0.6 * (ease(t) - t);
  }
  if (ms >= duration + settleMs) return steps;
  const t = (ms - duration) / settleMs;
  return steps + 0.05 * Math.sin(Math.PI * t) * (1 - t);
}

export function rollingNumber(
  ctx: CanvasRenderingContext2D,
  value: string,
  size: number,
  tracking: string,
  { start, duration = 580, cumulative, max }: { start: number; duration?: number; cumulative?: number[]; max: number },
) {
  const transform = ctx.getTransform();
  const right = ctx.textAlign === "right";
  const readings = counterReadings(value, Math.round(duration / 155), cumulative);
  const steps = readings.length - 1;
  const opening = readings[0]!.join("");
  const final = readings[steps]!;
  const layer = document.createElement("canvas");
  const pad = Math.ceil(size * 0.1);
  layer.width = Math.ceil(size * (final.length + 1));
  layer.height = Math.ceil(size * 1.2);
  const ink = layer.getContext("2d", { willReadFrequently: true })!;
  ink.font = ctx.font;
  ink.fillStyle = ctx.fillStyle;
  ink.letterSpacing = tracking;
  const baseline = Math.ceil(size * 0.95);
  const mid = baseline - size * 0.365;
  const mask = ink.createLinearGradient(0, mid - size * 0.47, 0, mid + size * 0.47);
  mask.addColorStop(0, "transparent");
  mask.addColorStop(0.12, "black");
  mask.addColorStop(0.88, "black");
  mask.addColorStop(1, "transparent");

  // Hold the spacing steady while the wheels turn. Restore the exact
  // proportional advances and kerning as they land.
  const digitWidths = Array.from("0123456789", (d) => ink.measureText(d).width);
  const columns = final.map((char, i) => {
    const glyphs = readings.map((r) => r[i]!);
    const numeric = glyphs.some((c) => /\d/.test(c));
    const advance = ink.measureText(char).width;
    const room = ink.measureText(final.slice(i).join("")).width - ink.measureText(final.slice(i + 1).join("")).width;
    const faces = glyphs.map((text, j) => {
      if (!text) return { text, span: 0 };
      if (j === steps) return { text, span: room };
      if (numeric) return { text, span: Math.max(room, digitWidths[0]!) };
      return { text, span: room || ink.measureText(text).width };
    });
    return { numeric, char, room, advance, faces };
  });

  return (ms: number) => {
    const elapsed = ms - start;
    ctx.save();
    ctx.setTransform(transform);
    ctx.font = ink.font;
    ctx.letterSpacing = tracking;
    ctx.fillStyle = ink.fillStyle;
    if (elapsed <= 0 || elapsed >= duration + settleMs) {
      const text = elapsed <= 0 ? opening : value;
      const width = ink.measureText(text).width;
      if (width > max) ctx.scale(max / width, 1);
      ctx.textAlign = right ? "right" : "left";
      ctx.fillText(text, 0, 0);
      ctx.restore();
      return { width: Math.min(max, width), text };
    }
    const position = wheelPosition(elapsed, duration, steps);
    const index = Math.min(steps - 1, Math.floor(position));
    const fraction = Math.min(1, position - index);
    const expand = ease(fraction * 1.35);
    const slots = columns.map(({ faces }) => {
      const a = faces[index]!.span;
      const b = faces[index + 1]!.span;
      return a + (b - a) * (a ? ease(fraction) : expand);
    });
    const width = slots.reduce((sum, n) => sum + n, 0);
    const left = right ? -width : 0;
    if (width > max) ctx.scale(max / width, 1);
    ctx.textAlign = "left";
    ink.clearRect(0, 0, layer.width, layer.height);
    ink.save();
    ink.globalCompositeOperation = "lighter";
    let x = 0;
    for (const [column, { numeric, char, faces, advance, room }] of columns.entries()) {
      const from = faces[index]!.text;
      const to = faces[index + 1]!.text;
      const span = slots[column]!;
      if (!span) continue;
      const entering = !from;
      if (!numeric || from === to) {
        const gap = numeric && to !== char ? (span - digitWidths[Number(to)]!) / 2 : 0;
        ctx.globalAlpha = entering ? ease((fraction - 0.36) / 0.52) : !to ? 1 - ease(fraction * 1.6) : 1;
        if (ctx.globalAlpha) ctx.fillText(to || from, left + x + gap, 0, span + Math.max(0, advance - room));
        ctx.globalAlpha = 1;
      } else {
        // Sample a 12ms shutter along the wheel. Keep the unchanged places
        // sharp and delay the less significant digits by a few milliseconds.
        const delay = 0.12 * (column / columns.length - 0.5);
        for (let sample = -8; sample <= 8; sample++) {
          const p = wheelPosition(elapsed + sample * 0.75, duration, steps) - index;
          const turn = p - delay * Math.sin(Math.PI * Math.min(1, Math.max(0, p)));
          for (const side of [0, 1]) {
            const digit = side ? to : from;
            const distance = side - turn;
            if (!digit || Math.abs(distance) >= 1) continue;
            const depth = Math.cos((distance * Math.PI) / 2);
            const w = digitWidths[Number(digit)]!;
            const overhang = digit === char ? (advance - room) * (1 - ease(distance * 2)) : 0;
            const slot = span + overhang;
            ink.save();
            ink.translate(pad + x + slot / 2, mid + size * 0.49 * Math.sin((distance * Math.PI) / 2));
            ink.scale(Math.min(1, slot / w) * (0.92 + 0.08 * depth), depth);
            ink.globalAlpha = (depth / 17) * (entering ? expand : 1);
            ink.fillText(digit, -w / 2, baseline - mid);
            ink.restore();
          }
        }
      }
      x += span;
    }
    ink.globalCompositeOperation = "destination-in";
    ink.fillStyle = mask;
    ink.fillRect(0, 0, layer.width, layer.height);
    ink.restore();
    ctx.drawImage(layer, left - pad, -baseline);
    ctx.restore();
    return { width: Math.min(max, width), text: readings[Math.round(position)]!.join("") };
  };
}
