import type { Board } from "../shared/api.ts";

const HOUR = 3_600_000;
const MIN_SAMPLE = 5 * 60_000;

/**
 * Hourly values for drawing, with the hour in progress projected to a full hour at its pace so far.
 * Otherwise every chart appears to collapse at the start of each hour. A pace measured over a few
 * seconds is noise, so in the first five minutes the previous hour's pace fills in the missing time.
 * Daily values are returned as they are: usage is too uneven across a day to project from its start.
 */
export function atHourlyPace(values: readonly number[], board: Pick<Board, "generatedAt" | "timeline">) {
  const elapsed = hourInProgress(board);
  const last = values.length - 1;
  if (elapsed === null || last < 0 || last !== board.timeline.buckets.length - 1) return values;
  const sample = Math.max(elapsed, MIN_SAMPLE);
  const borrowed = ((values[last - 1] ?? 0) * (sample - elapsed)) / HOUR;
  return [...values.slice(0, last), ((values[last]! + borrowed) * HOUR) / sample];
}

/** Milliseconds counted in the newest bucket, or null when that bucket is not an unfinished hour. */
export function hourInProgress({ generatedAt, timeline }: Pick<Board, "generatedAt" | "timeline">): number | null {
  const start = timeline.buckets.at(-1);
  if (timeline.unit !== "hour" || !start) return null;
  const elapsed = Date.parse(generatedAt) - Date.parse(start);
  return elapsed >= 0 && elapsed < HOUR ? elapsed : null;
}
