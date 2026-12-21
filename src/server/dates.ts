import { UsageError } from "./keys.ts";

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Validates and normalizes an ISO date ("YYYY-MM-DD"). */
export function parseIsoDate(raw: string): string {
  const clean = raw.trim();
  const m = ISO_DATE_RE.exec(clean);
  if (!m) throw new UsageError(`date must be YYYY-MM-DD, got "${raw}"`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    throw new UsageError(`invalid calendar date "${raw}"`);
  }
  return clean;
}

/** Formats `nowMs` as "YYYY-MM-DD" in the given IANA timezone. */
export function todayInTz(nowMs: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(nowMs));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}
