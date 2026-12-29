// GIF delays are whole centiseconds. At 50 fps all three 1080px cards
// fit under 300 million decoded pixels, including their cover frames.
export const frameMs = 20;
export const motionMs = 1560;
const rollMs = 420;
const settleMs = 120;
const wheelMs = rollMs + settleMs;

export function ease(t: number) {
  const u = Math.min(1, Math.max(0, t));
  return u * u * (3 - 2 * u);
}

// Start on the poster and count up the last few notches of each wheel.
// Keep every intermediate digit at or below its final value. Zeros, units
// and separators stay fixed, even in prices like "<$0.01" and "$10,123+".
export function numberWheels(value: string, start: number) {
  const count = value.match(/[1-9]/g)?.length ?? 0;
  const spread = Math.min(180, motionMs - start - wheelMs);
  const stagger = Math.min(56, spread / Math.max(1, count - 1));
  let order = 0;
  return Array.from(value.matchAll(/[1-9]|[^1-9]+/g), (match) => {
    const text = match[0];
    const digit = Number(text);
    const faces = digit >= 2 ? [digit, digit - 2, digit - 1, digit] : digit === 1 ? [1, 0, 1] : [];
    const at = faces.length ? start + order++ * stagger : start;
    return { text, index: match.index, at, faces };
  });
}

// Projected distance in digit heights. The wheel briefly travels past its
// final notch before returning to the exact baseline.
export function wheelPosition(ms: number, steps: number) {
  if (ms <= rollMs) return steps * ease(ms / rollMs);
  if (ms >= wheelMs) return steps;
  const t = (ms - rollMs) / settleMs;
  return steps + 0.05 * Math.sin(Math.PI * t) * (1 - t);
}

// Called with the final text's font, alignment and transform. A transparent
// layer isolates the shutter exposure from the stationary type underneath.
export function rollingNumber(
  ctx: CanvasRenderingContext2D,
  value: string,
  size: number,
  tracking: string,
  start: number,
) {
  const transform = ctx.getTransform();
  const width = ctx.measureText(value).width;
  const left = ctx.textAlign === "right" ? -width : 0;
  const layer = document.createElement("canvas");
  const pad = Math.ceil(size * 0.1);
  layer.width = Math.ceil(width) + pad * 2;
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

  // Measure suffixes to keep proportional advances and kerning. In a pair
  // like "7." a passing digit needs to leave room for the decimal point.
  const glyphs = numberWheels(value, start).map(({ text, index, at, faces }) => {
    const x = width - ink.measureText(value.slice(index)).width;
    const advance = ink.measureText(text).width;
    const room = Math.min(advance, width - ink.measureText(value.slice(index + text.length)).width - x);
    const wheel = faces.map(String).map((digit) => ({ digit, width: ink.measureText(digit).width }));
    return { x, text, at, wheel, advance, room };
  });

  return (ms: number) => {
    ctx.save();
    ctx.setTransform(transform);
    ctx.font = ink.font;
    ctx.letterSpacing = tracking;
    ctx.fillStyle = ink.fillStyle;
    ctx.textAlign = "left";
    ink.clearRect(0, 0, layer.width, layer.height);
    ink.save();
    ink.globalCompositeOperation = "lighter";
    let moving = false;
    for (const { x, text, at, wheel, advance, room } of glyphs) {
      const elapsed = ms - at;
      if (!wheel.length || elapsed <= 0 || elapsed >= wheelMs) {
        ctx.fillText(text, left + x, 0);
        continue;
      }
      moving = true;
      // Sample a 12ms exposure along the cylinder. Faster glyphs naturally
      // blur further, then sharpen as they slow down at the center.
      for (let sample = -8; sample <= 8; sample++) {
        const position = wheelPosition(elapsed + sample * 0.75, wheel.length - 1);
        wheel.forEach((face, i) => {
          const distance = i - position;
          if (Math.abs(distance) >= 1) return;
          const angle = (distance * Math.PI) / 2;
          const depth = Math.cos(angle);
          const slot = face.digit === text ? advance - (advance - room) * ease(distance * 2) : room;
          ink.save();
          ink.translate(pad + x + slot / 2, mid + size * 0.49 * Math.sin(angle));
          ink.scale(Math.min(1, slot / face.width) * (0.92 + 0.08 * depth), depth);
          ink.globalAlpha = depth / 17;
          ink.fillText(face.digit, -face.width / 2, baseline - mid);
          ink.restore();
        });
      }
    }
    if (moving) {
      ink.globalCompositeOperation = "destination-in";
      ink.fillStyle = mask;
      ink.fillRect(0, 0, layer.width, layer.height);
      ctx.drawImage(layer, left - pad, -baseline);
    }
    ink.restore();
    ctx.restore();
  };
}
