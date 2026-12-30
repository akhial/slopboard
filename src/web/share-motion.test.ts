import { expect, test } from "bun:test";
import { CARD_SIZE } from "./share-card.ts";
import {
  counterReadings,
  cumulativeShare,
  frameMs,
  grow,
  holdMs,
  motionMs,
  openingMs,
  videoFps,
  videoFrames,
  wheelPosition,
} from "./share-motion.ts";
import { cards } from "./share-stats.ts";

test("the first reading hides the magnitude and qualifiers until the count reaches its target", () => {
  for (const [value, zero] of [
    ["87.2M", "0"],
    ["1B", "0"],
    ["$102,345+", "$0"],
    ["<$0.01", "$0"],
    ["$49.99", "$0"],
    [">99.9%", "0%"],
    ["0.0%", "0%"],
    ["1 model", "0 models"],
    ["16 models", "0 models"],
    ["12 other models", "0 other models"],
    ["Unpriced", "Unpriced"],
  ] as const) {
    const columns = counterReadings(value, 7);
    const readings = columns.map((row) => row.join(""));
    expect(readings[0]).toBe(zero);
    expect(readings.at(-1)).toBe(value);
    expect(columns.every((row) => row.length === columns[0]!.length)).toBe(true);
    if (zero !== value) expect(readings.slice(0, -1)).not.toContain(value);
  }
});

test("digits, decimal points and grouping separators enter only when needed", () => {
  const read = (s: string) => counterReadings(s, 4).map((r) => r.join(""));
  expect(read("$2,000+")).toEqual(["$0", "$500", "$1,000", "$1,500", "$2,000+"]);
  expect(read("1B")).toEqual(["0", "0.2B", "0.5B", "0.7B", "1B"]);
  expect(read("2 other models")).toEqual(["0 other models", "1 other model", "2 other models"]);
  expect(read("7.80M")).toEqual(["0", "1.95M", "3.90M", "5.85M", "7.80M"]);
});

test("the main counter follows the chart through uneven days and waits for the final notch", () => {
  const daily = [0, 12, 12, 100];
  expect(cumulativeShare(daily, 0)).toBe(0);
  expect(cumulativeShare(daily, 1 / 6)).toBe(0.06);
  expect(cumulativeShare(daily, 0.5)).toBe(0.12);
  expect(cumulativeShare(daily, 1)).toBe(1);
  const read = (totals: number[]) => counterReadings("100M", 3, totals).map((r) => r.join(""));
  expect(read(daily)).toEqual(["0", "12M", "12M", "100M"]);
  expect(read([0, 55, 100, 100])).toEqual(["0", "55M", "99M", "100M"]);
});

test("bars and model tiles start at zero, wait their turn and grow without shrinking", () => {
  for (const delay of [0, 0.2, 0.5, 1]) {
    const frames = Array.from({ length: motionMs / frameMs + 1 }, (_, i) => grow(i * frameMs, delay));
    expect(frames[0]).toBe(0);
    expect(frames.at(-1)).toBe(1);
    expect(frames.every((h, i) => !i || h >= frames[i - 1]!)).toBe(true);
    expect(frames.some((h) => h > 0 && h < 1)).toBe(true);
  }
  expect(grow(500, 0)).toBeGreaterThan(0);
  expect(grow(500, 1)).toBe(0);
});

test("the last counters settle on the exact value before the hold", () => {
  for (const [start, duration] of [
    [0, 1440],
    [240, 1080],
    [860, 580],
  ] as const) {
    const steps = Math.round(duration / 155);
    const positions = Array.from({ length: motionMs / frameMs + 1 }, (_, i) =>
      wheelPosition(i * frameMs - start, duration, steps),
    );
    expect(positions[0]).toBe(0);
    expect(positions[start / frameMs]).toBe(0);
    expect(positions.at(-1)).toBe(steps);
    expect(Math.max(...positions)).toBeGreaterThan(steps);
    expect(Math.max(...positions)).toBeLessThan(steps + 0.04);
  }
});

test("combined GIF fits the upload pixel budget at a GIF-safe frame delay", () => {
  expect(frameMs % 10).toBe(0);
  expect(frameMs).toBeGreaterThanOrEqual(20);
  expect(motionMs % frameMs).toBe(0);
  const frames = (1 + motionMs / frameMs) * cards.length;
  expect(frames * CARD_SIZE ** 2).toBeLessThanOrEqual(300_000_000);
});

test("MP4 samples the full reveal at 60 fps and holds each completed card", () => {
  expect(videoFps).toBe(60);
  for (const index of cards.keys()) {
    const frames = videoFrames(index);
    expect(frames[0]!.keyFrame).toBe(true);
    expect(frames[0]!.ms).toBe(0);
    expect(frames[1]!.ms).toBe(0);
    expect(frames.findIndex(({ ms }) => ms > 0)).toBe((openingMs * videoFps) / 1000 + 1);
    expect(frames.some(({ ms }) => ms > 0 && ms < motionMs && ms % frameMs !== 0)).toBe(true);
    expect(frames.every(({ ms }, i) => i === 0 || ms >= frames[i - 1]!.ms)).toBe(true);
    expect(frames.at(-1)!.ms).toBe(motionMs);
    const hold = frames.filter(({ ms }) => ms === motionMs).length;
    expect(Math.abs(hold - (holdMs * videoFps) / 1000)).toBeLessThanOrEqual(1);
  }
});

test("combined MP4 timestamps have no gaps or duplicates across card boundaries", () => {
  const frames = cards.flatMap((_, index) => videoFrames(index));
  expect(frames).toHaveLength(Math.round(12.18 * videoFps));
  expect(frames.every(({ timestamp }, i) => timestamp === i / videoFps)).toBe(true);
  expect(frames.filter(({ ms, keyFrame }) => keyFrame && ms === 0)).toHaveLength(cards.length);
});
