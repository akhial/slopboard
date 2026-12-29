import { expect, test } from "bun:test";
import { CARD_SIZE } from "./share-card.ts";
import { frameMs, motionMs, numberWheels, wheelPosition } from "./share-motion.ts";
import { cards } from "./share-stats.ts";

test("rolling counters preserve units, price qualifiers and separators", () => {
  for (const value of ["87.2M", "$102,345+", "<$0.01", "Unpriced", ">99.9%", "0.0%", "16 models"]) {
    const glyphs = numberWheels(value, 0);
    expect(glyphs.map((g) => g.text).join("")).toBe(value);
    for (const { text, index, faces } of glyphs) {
      expect(value.slice(index, index + text.length)).toBe(text);
      if (!faces.length) {
        expect(text).not.toMatch(/[1-9]/);
        continue;
      }
      expect(faces[0]).toBe(Number(text));
      expect(faces.at(-1)).toBe(Number(text));
      expect(Math.min(...faces)).toBeGreaterThanOrEqual(0);
      for (let i = 2; i < faces.length; i++) expect(faces[i]).toBe(faces[i - 1]! + 1);
    }
  }
});

test("even long counters land in order and settle before the final hold", () => {
  const wheels = numberWheels("9,876,543,210", 870).filter((g) => g.faces.length);
  expect(wheels).toHaveLength(9);
  for (const [i, { at, faces }] of wheels.entries()) {
    if (i) expect(at).toBeGreaterThan(wheels[i - 1]!.at);
    const steps = faces.length - 1;
    const samples = Array.from({ length: motionMs / frameMs + 1 }, (_, f) => wheelPosition(f * frameMs - at, steps));
    expect(samples[0]).toBe(0);
    expect(samples.at(-1)).toBe(steps);
    expect(Math.max(...samples)).toBeGreaterThan(steps);
    expect(Math.max(...samples)).toBeLessThan(steps + 0.04);
  }
});

test("combined GIF fits the upload pixel budget at a GIF-safe frame delay", () => {
  expect(frameMs % 10).toBe(0);
  expect(frameMs).toBeGreaterThanOrEqual(20);
  expect(motionMs % frameMs).toBe(0);
  const frames = (1 + motionMs / frameMs) * cards.length;
  expect(frames * CARD_SIZE ** 2).toBeLessThanOrEqual(300_000_000);
});
