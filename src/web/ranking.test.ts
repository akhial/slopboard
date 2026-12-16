import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { mockBoard } from "./mock.ts";
import { replayRows } from "./ranking.tsx";
import { Spark } from "./ui.tsx";

describe("standings replay", () => {
  const board = mockBoard("7d", "empty");
  const row = board.people[0]!;
  const first = {
    ...row,
    id: "first",
    name: "Zoe",
    requests: 2,
    tokens: { ...row.tokens, total: 100 },
    spark: [0, 70, 30],
  };
  const second = {
    ...row,
    id: "second",
    name: "Ada",
    requests: 3,
    tokens: { ...row.tokens, total: 90 },
    spark: [20, 10, 60],
  };
  const shared = {
    ...row,
    id: "shared",
    unassigned: true,
    requests: 1,
    tokens: { ...row.tokens, total: 200 },
    spark: [200, 0, 0],
  };
  board.people = [first, second, row, shared];

  test("shows cumulative totals through the selected bucket, including lead changes", () => {
    const snapshot = (index: number) => replayRows(board, index).map(({ person, total }) => [person.id, total]);
    expect(snapshot(0)).toEqual([
      ["second", 20],
      ["first", 0],
    ]);
    expect(snapshot(1)).toEqual([
      ["first", 70],
      ["second", 30],
    ]);
    expect(snapshot(2)).toEqual([
      ["first", 100],
      ["second", 90],
    ]);
    expect(board.people[0]).toBe(first);
  });

  test("shared traffic and idle developers never enter the race", () => {
    expect(replayRows({ ...board, people: [shared, row] }, 2)).toEqual([]);
  });

  test("ties use the board's alphabetical ordering, independent of the final standings", () => {
    const tied = { ...first, spark: [20, 50, 30] };
    const start = replayRows({ ...board, people: [tied, second] }, 0);
    expect(start.map(({ person }) => person.name)).toEqual(["Ada", "Zoe"]);
  });
});

describe("Spark", () => {
  test("scales sub-dollar hourly spend independently to the full vertical range", () => {
    const html = renderToStaticMarkup(createElement(Spark, { values: [0, 0.0001, 0.00005], id: "shared" }));
    expect(html).toContain('points="2.00,27.00 50.00,4.00 98.00,15.50"');
    expect(html).toContain('cy="15.5"');
  });

  test("renders a flat baseline when all buckets are zero", () => {
    const html = renderToStaticMarkup(createElement(Spark, { values: [0, 0, 0], id: "idle" }));
    expect(html).toContain('points="2.00,27.00 50.00,27.00 98.00,27.00"');
    expect(html).toContain('cy="27"');
  });
});
