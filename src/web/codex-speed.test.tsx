import { expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { LiveEvent, SpeedUsage } from "../shared/api.ts";
import { CodexSpeeds } from "./codex-speed.tsx";
import { Feed } from "./lists.tsx";
import { mockBoard } from "./mock.ts";
import { renderPage } from "./test-dom.ts";

const fast: SpeedUsage = {
  speed: "fast",
  requests: 6,
  tokens: 300,
  firstTokenMs: 1500,
  timedRequests: 5,
};
const astra = {
  model: "astra",
  displayName: "Astra",
  codexSpeeds: [fast, { ...fast, speed: "standard" as const }],
};
const sol = {
  model: "sol",
  displayName: "Sol",
  codexSpeeds: [
    { ...fast, requests: 2, firstTokenMs: 600, timedRequests: 1 },
    { ...fast, speed: "ultrafast" as const, timedRequests: 0, firstTokenMs: 0 },
  ],
};

async function choose(label: string, value: string) {
  const select = document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

test("the model picker recomputes the share and averages only requests with timing samples", async () => {
  await using page = await renderPage(
    <CodexSpeeds models={[astra, sol]} />,
    () => null,
    "https://example.org/?view=usage&usage=models&range=30d",
  );
  expect(document.querySelector(".speed-note a")?.getAttribute("href")).toBe(
    "/?view=usage&usage=requests&range=30d&providers=codex",
  );
  expect(document.querySelector(".speed-dial")!.textContent).toContain("70%");
  expect(document.querySelector('[data-speed="fast"]')!.textContent).toContain("350 ms");
  expect(document.querySelector('[data-speed="ultrafast"]')!.textContent).toContain("—");
  expect(document.querySelector(".speed-note")!.textContent).toContain("the tier the proxy forwarded");
  await choose("Codex model", "astra");
  expect(document.querySelector(".speed-dial")!.textContent).toContain("50%");
  expect(document.querySelector('[data-speed="fast"]')!.textContent).toContain("300 ms");
  expect(document.querySelector('[data-speed="ultrafast"]')).toBeNull();
  await choose("Codex model", "sol");
  expect(document.querySelector(".speed-dial")!.textContent).toContain("100%");
  expect(document.querySelector('[data-speed="fast"]')!.textContent).toContain("600 ms");
  expect(page.calls).toEqual([]);
});

test("the profile shows one forwarded speed breakdown with no stage switch or response details", async () => {
  const model = {
    ...astra,
    codexSpeeds: [
      fast,
      { ...fast, speed: "auto", requests: 23 },
      { ...fast, speed: "ultrafast", requests: 1 },
    ] satisfies SpeedUsage[],
  };
  await using page = await renderPage(<CodexSpeeds models={[model]} profile />, () => null);
  const dial = document.querySelector(".speed-dial")!.textContent;
  expect(dial).toContain("23%");
  expect(dial).toContain("7 of 30");
  expect(document.querySelector(".speed-report button")).toBeNull();
  expect(document.body.textContent).not.toMatch(/requested|reported|confirmed/i);
  expect(page.calls).toEqual([]);
});

test("no Codex traffic hides the report and missing tier data is never presented as Standard", async () => {
  expect(renderToStaticMarkup(<CodexSpeeds models={[{ ...astra, codexSpeeds: [] }]} />)).toBe("");
  await using page = await renderPage(
    <CodexSpeeds models={[{ ...astra, codexSpeeds: [{ ...fast, speed: "unknown" }] }]} profile />,
    () => null,
    "https://example.org/people/mira?profile=models&month=2026-10",
  );
  expect(document.querySelector(".speed-note a")?.getAttribute("href")).toBe(
    "/people/mira?profile=activity&month=2026-10&providers=codex",
  );
  const html = document.body.textContent;
  expect(page.calls).toEqual([]);
  expect(html).toContain("No forwarded tier");
  expect(html).not.toContain("Standard");
});

test("recent requests show one speed badge and the speed filter works with request type", async () => {
  const board = mockBoard("7d", "empty");
  const event: LiveEvent = {
    at: board.generatedAt,
    personId: "yuki",
    model: "astra",
    modelName: "Astra",
    totalTokens: 300,
    costUsd: 0.05,
    failed: false,
    subagent: false,
    codex: { speed: "standard" },
  };
  board.recent = [
    event,
    { ...event, codex: null, modelName: "Sonnet" },
    { ...event, subagent: true, codex: { speed: "fast" } },
  ];
  await using page = await renderPage(
    <Feed board={board} />,
    () => null,
    "https://example.org/?view=usage&usage=requests",
  );
  expect(document.querySelector(".request-speed")!.textContent).toBe("Standard");
  expect(document.querySelector("button.request-speed, .speed-trail, optgroup")).toBeNull();
  await choose("Filter by Codex speed", "fast");
  expect(document.querySelectorAll("li")).toHaveLength(1);
  expect(document.querySelector("li")!.textContent).toContain("Subagent");
  expect(document.querySelector(".request-speed")!.textContent).toBe("Fast");
  await choose("Request type", "failed");
  expect(document.body.textContent).toContain("No matching requests");
  expect(page.calls).toEqual([]);
});
