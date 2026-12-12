import { describe, expect, test } from "bun:test";
import { hrefFor, parseUrl } from "./data.ts";
import { mockBoard } from "./mock.ts";
import { standingsRows } from "./ranking.tsx";

describe("report links", () => {
  test("existing links and unknown views open the leaderboard", () => {
    expect(parseUrl("/", "?range=30d").view).toBe("board");
    expect(parseUrl("/", "?view=unknown").view).toBe("board");
  });

  test("a profile round trip keeps report filters and removes the profile month", () => {
    const report = new URL("https://example.org/?range=30d&view=spending&providers=claude,codex&mock=1");
    const profile = new URL(hrefFor({ personId: "sam", month: "2026-11" }, report), report);
    const back = new URL(hrefFor({ personId: null }, profile), profile);
    expect(parseUrl(back.pathname, back.search)).toMatchObject({
      view: "spending",
      range: "30d",
      providers: ["claude", "codex"],
      mock: true,
      month: null,
      personId: null,
    });
    expect(back.searchParams.has("month")).toBe(false);
    expect(hrefFor({ view: "board", providers: null, range: "7d" }, back)).toBe("/?mock=1");
  });

  for (const [view, section] of [
    ["usage", "quota"],
    ["spending", "2026-11"],
    ["awards", "records"],
  ] as const) {
    test(`a profile round trip restores the selected ${view} section`, () => {
      const report = new URL(`https://example.org/?view=${view}&${view}=${section}&providers=claude`);
      const profile = new URL(hrefFor({ personId: "sam", profile: "history", month: "2026-10" }, report), report);
      expect(parseUrl(profile.pathname, profile.search)).toMatchObject({
        view,
        [view]: section,
        profile: "history",
        month: "2026-10",
        personId: "sam",
      });
      expect(hrefFor({ personId: null }, profile)).toBe("/" + report.search);
      expect(hrefFor({ personId: null, view: "board" }, profile)).toBe("/?providers=claude");
    });
  }

  test("changing range clears the selected spending period and keeps model or provider groupings", () => {
    for (const section of ["2026-11", "all", "models", "providers"]) {
      const report = new URL(`https://example.org/?view=spending&spending=${section}`);
      const next = new URL(hrefFor({ range: "today" }, report), report);
      const spending = section === "models" || section === "providers" ? section : null;
      expect(parseUrl(next.pathname, next.search)).toMatchObject({ view: "spending", range: "today", spending });
    }
  });

  test("stale and unsupported sections fall back to the report overview", () => {
    const url = parseUrl("/", "?view=spending&spending=2026-13&profile=models&usage=requests&awards=records");
    expect(url).toMatchObject({ view: "spending", spending: null, profile: null, usage: null, awards: null });
  });
});

describe("standings", () => {
  // Use an empty board to get complete rows without relying on any simulated traffic.
  const board = mockBoard("7d", "empty");
  const row = board.people[0]!;
  const leader = { ...row, id: "leader", requests: 1, tokens: { ...row.tokens, total: 100 }, costUsd: 2 };
  const second = { ...leader, id: "second", tokens: { ...row.tokens, total: 80 }, costUsd: 3 };
  const unknown = { ...leader, id: "unknown", tokens: { ...row.tokens, total: 40 }, costUsd: null };
  const shared = { ...leader, id: "shared", unassigned: true };
  const failed = { ...row, id: "failed", requests: 1, failedRequests: 1 };
  board.people = [leader, second, unknown, row, shared, failed];

  test("sorting changes display order while retaining token ranks and keeping missing prices last", () => {
    const descending = standingsRows(board, { key: "costUsd", ascending: false });
    expect(descending.map(({ person, place }) => [person.id, place])).toEqual([
      ["second", 2],
      ["leader", 1],
      ["unknown", 3],
      ["failed", null],
      ["shared", null],
    ]);
    const ascending = standingsRows(board, { key: "costUsd", ascending: true });
    expect(ascending.map(({ person }) => person.id)).toEqual(["leader", "second", "unknown", "failed", "shared"]);
    expect(board.people[0]).toBe(leader);
  });

  test("shared traffic and failed requests alone cannot win", () => {
    const rows = standingsRows({ ...board, people: [shared, failed, row] }, { key: "tokens", ascending: false });
    expect(rows.map((r) => r.place)).toEqual([null, null]);
  });
});
