import { expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { LiveEvent, SpeedUsage } from "../shared/api.ts";
import { CodexSpeeds, RequestSpeed } from "./codex-speed.tsx";
import { Feed } from "./lists.tsx";
import { mockBoard } from "./mock.ts";
import { renderPage } from "./test-dom.ts";

const fast: SpeedUsage = {
  speed: "fast",
  requested: "fast",
  forwarded: "fast",
  reported: "fast",
  requests: 6,
  confirmed: 6,
  tokens: 300,
  firstTokenMs: 1500,
  timedRequests: 5,
};
const astra = {
  model: "astra",
  displayName: "Astra",
  codexSpeeds: [
    fast,
    { ...fast, speed: "standard", requested: "standard", forwarded: "standard", reported: "standard" },
  ] satisfies SpeedUsage[],
};
const sol = {
  model: "sol",
  displayName: "Sol",
  codexSpeeds: [
    { ...fast, requests: 2, confirmed: 2, firstTokenMs: 600, timedRequests: 1 },
    {
      ...fast,
      speed: "ultrafast",
      requested: "ultrafast",
      forwarded: "ultrafast",
      reported: "ultrafast",
      timedRequests: 0,
      firstTokenMs: 0,
    },
  ] satisfies SpeedUsage[],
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
  expect(document.querySelector(".speed-note")!.textContent).toContain("20 of 20");
  await choose("Codex model", "astra");
  expect(document.querySelector(".speed-dial")!.textContent).toContain("50%");
  expect(document.querySelector('[data-speed="fast"]')!.textContent).toContain("300 ms");
  expect(document.querySelector('[data-speed="ultrafast"]')).toBeNull();
  await choose("Codex model", "sol");
  expect(document.querySelector(".speed-dial")!.textContent).toContain("100%");
  expect(document.querySelector('[data-speed="fast"]')!.textContent).toContain("600 ms");
  expect(page.calls).toEqual([]);
});

test("Fast usage stays visible when Codex reports Standard and missing reports stay unknown", async () => {
  const model = {
    ...astra,
    codexSpeeds: [
      { ...fast, speed: "standard", reported: "standard" },
      { ...fast, speed: "standard", requested: "auto", forwarded: "unknown", reported: "standard" },
      { ...fast, requested: "ultrafast", forwarded: "standard", speed: "standard", reported: "unknown", confirmed: 0 },
    ] satisfies SpeedUsage[],
  };
  await using page = await renderPage(<CodexSpeeds models={[model]} profile />, () => null);
  const dial = () => document.querySelector(".speed-dial")!.textContent;
  expect(dial()).toContain("12 of 18");
  expect(document.querySelector(".speed-note")!.textContent).toContain("Codex reported Standard for 6 of 12");
  await page.click("Forwarded");
  expect(dial()).toContain("6 of 18");
  await page.click("Reported");
  expect(dial()).toContain("0 of 18");
  expect(document.querySelector('[data-speed="standard"]')!.textContent).toContain("12 requests");
  expect(document.querySelector('[data-speed="unknown"]')!.textContent).toContain("6 requests");
  expect(page.calls).toEqual([]);
});

test("no Codex traffic hides the report and missing tier data is never presented as Standard", async () => {
  expect(renderToStaticMarkup(<CodexSpeeds models={[{ ...astra, codexSpeeds: [] }]} />)).toBe("");
  await using page = await renderPage(
    <CodexSpeeds
      models={[
        {
          ...astra,
          codexSpeeds: [
            {
              ...fast,
              speed: "unknown",
              requested: "unknown",
              forwarded: "unknown",
              reported: "unknown",
              confirmed: 0,
            },
          ],
        },
      ]}
      profile
    />,
    () => null,
    "https://example.org/people/mira?profile=models&month=2026-10",
  );
  expect(document.querySelector(".speed-note a")?.getAttribute("href")).toBe(
    "/people/mira?profile=activity&month=2026-10&providers=codex",
  );
  const html = document.body.textContent;
  expect(page.calls).toEqual([]);
  expect(html).toContain("No speed reported");
  expect(html).toContain("No requested tier");
  expect(html).not.toContain("Standard");
  const badge = renderToStaticMarkup(
    <RequestSpeed codex={{ requested: "priority", effective: null, reported: null, speed: "fast" }} />,
  );
  expect(badge).toContain("Unconfirmed");
  expect(badge).toContain("Not recorded");
});

test("recent speed badges disclose a downgrade and the speed filter works with request type", async () => {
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
    codex: { requested: "ultrafast", effective: "priority", reported: "default", speed: "standard" },
  };
  board.recent = [
    event,
    { ...event, codex: null, modelName: "Sonnet" },
    { ...event, subagent: true, codex: { requested: "fast", effective: "fast", reported: "priority", speed: "fast" } },
  ];
  await using page = await renderPage(
    <Feed board={board} />,
    () => null,
    "https://example.org/?view=usage&usage=requests",
  );
  const toggle = document.querySelector<HTMLButtonElement>(".request-speed")!;
  expect(toggle.textContent).toContain("Ultrafast requested");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  await act(async () => toggle.click());
  const stages = document.getElementById(toggle.getAttribute("aria-controls")!)!;
  expect(stages.hidden).toBe(false);
  expect(stages.textContent).toContain("priority");
  expect(stages.textContent).toContain("default");
  await choose("Filter by Codex speed", "requested-ultrafast");
  expect(document.querySelectorAll("li")).toHaveLength(1);
  expect(document.querySelector(".request-speed")!.textContent).toContain("Ultrafast requested");
  await choose("Filter by Codex speed", "fast");
  expect(document.querySelectorAll("li")).toHaveLength(1);
  expect(document.querySelector("li")!.textContent).toContain("Subagent");
  expect(document.querySelector(".request-speed")!.textContent).not.toContain("requested");
  await choose("Request type", "failed");
  expect(document.body.textContent).toContain("No matching requests");
  expect(page.calls).toEqual([]);
});
