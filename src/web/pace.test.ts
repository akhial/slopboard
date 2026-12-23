import { describe, expect, test } from "bun:test";
import { atHourlyPace, hourInProgress } from "./pace.ts";

const at = (time: string, unit: "hour" | "day" = "hour") => ({
  generatedAt: `2026-12-23T${time}Z`,
  timeline: { unit, buckets: ["2026-12-23T16:00:00.000Z", "2026-12-23T17:00:00.000Z"], series: {} },
});

describe("atHourlyPace", () => {
  test("projects only the hour in progress", () => {
    const raw = [2400, 275];
    expect(atHourlyPace(raw, at("17:15:00"))).toEqual([2400, 1100]);
    expect(raw).toEqual([2400, 275]);
  });

  test("starts at the previous hour's pace and hands over within five minutes", () => {
    expect(atHourlyPace([1200, 0], at("17:00:00"))).toEqual([1200, 1200]);
    // One minute counted (40), four minutes borrowed at 20 per minute (80).
    expect(atHourlyPace([1200, 40], at("17:01:00"))[1]).toBeCloseTo(1440);
    expect(atHourlyPace([1200, 0], at("17:05:00"))).toEqual([1200, 0]);
  });

  test("leaves completed hours and daily values alone", () => {
    expect(atHourlyPace([2400, 275], at("18:00:00"))).toEqual([2400, 275]);
    expect(atHourlyPace([2400, 275], at("17:15:00", "day"))).toEqual([2400, 275]);
    expect(hourInProgress(at("17:15:00", "day"))).toBeNull();
  });
});
