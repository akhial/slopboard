import { expect, test } from "bun:test";
import { resetCountdown } from "./format.ts";

test("reset countdown keeps total hours and two-digit minutes", () => {
  expect(resetCountdown(45.5 * 3_600_000)).toBe("45h 30m");
  expect(resetCountdown(168 * 3_600_000)).toBe("168h 00m");
  expect(resetCountdown(1)).toBe("0h 01m");
  expect(resetCountdown(-1)).toBe("0h 00m");
});
