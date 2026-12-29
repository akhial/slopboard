import { expect, test } from "bun:test";
import { act } from "react";
import type { AdminState } from "../shared/api.ts";
import { App } from "./app.tsx";
import { hrefFor, parseUrl } from "./data.ts";
import { mockBoard } from "./mock.ts";
import { renderPage } from "./test-dom.ts";

const locked = { configured: true, authenticated: false, expiresAt: null };
const unlocked = { ...locked, authenticated: true };
const providers = ["claude", "codex"];
const board = mockBoard("7d");
const state: AdminState = {
  timezone: "UTC",
  proxyConfigured: true,
  proxyError: null,
  targets: { effective: { claude: { min: 2, max: 4 } }, source: "db", envFallback: null, providers },
  subscriptions: [
    {
      provider: "claude",
      source: "alice@example.org",
      configured: true,
      plan: "max",
      cancelledAt: null,
      endsAt: null,
      monthlyCostUsd: 200,
      billingDay: 12,
      billingDayInferred: true,
      note: "Team account",
      paymentCardId: null,
      currentCycle: { startDate: "2026-12-12", endDate: "2027-01-12", resets: 4, costPerReset: 50 },
      events: 2,
      quotaWeeks: 1,
      subCostUsd: 5,
      apiCostUsd: 1,
    },
  ],
  paymentCards: [],
  cardForecast: null,
  holders: {
    overview: board.holders,
    monthlyBilling: [],
    history: board.holders?.recentChanges ?? [],
    today: "2026-12-16",
    providers,
  },
  people: [{ id: "alice", name: "Alice", keyCount: 1, activeKeyCount: 1, events: 123, lastSeenAt: null }],
  keys: [
    {
      personId: "alice",
      personName: "Alice",
      status: "active",
      keyHash: "1234567890abcdef",
      label: "Laptop",
      createdAt: null,
      lastSeenAt: null,
      events: 123,
    },
  ],
};

function settings(snapshot = state) {
  return renderPage(<App />, ({ path }) => {
    if (path === "/api/admin/session") return unlocked;
    if (path === "/api/admin/state") return snapshot;
    if (path === "/api/admin/keys") return { ok: true, person: state.people[0], key: "one-time-secret" };
    return { ok: true };
  });
}

test("settings preserves the board report and removes person-specific filters", () => {
  const report = new URL("https://example.org/people/sam?month=all&profile=models&view=usage&usage=quota");
  const next = new URL(hrefFor({ settings: true }, report), report);
  expect(parseUrl(next.pathname, next.search)).toMatchObject({ settings: true, personId: null, month: null });
  expect(hrefFor({ personId: null }, next)).toBe("/?view=usage&usage=quota");
});

test("Pit Pass respects reduced motion and keeps the artwork if playback fails", async () => {
  await using page = await renderPage(<App />, () => locked);
  const video = document.querySelector<HTMLVideoElement>(".pass-art video")!;
  const toggle = document.querySelector<HTMLButtonElement>(".pass-art .film-toggle")!;
  expect(video.loop).toBeTrue();
  expect(video.hasAttribute("playsinline")).toBeTrue();
  expect(video.preload).toBe("none");
  expect(toggle.getAttribute("aria-label")).toBe("Pause Pit Pass animation");
  page.device.prefersReducedMotion = "reduce";
  await act(async () => {
    window.dispatchEvent(new Event("resize"));
  });
  expect(toggle.getAttribute("aria-label")).toBe("Play Pit Pass animation");
  expect(video.hasAttribute("src")).toBeFalse();

  video.play = async () => {
    throw new DOMException("Playback blocked", "NotAllowedError");
  };
  await act(async () => toggle.click());
  expect(video.getAttribute("src")).toEndWith(".mp4");
  expect(video.muted).toBeTrue();
  expect(toggle.getAttribute("aria-label")).toBe("Play Pit Pass animation");
  const poster = video.getAttribute("poster");
  expect(poster).toEndWith(".webp");
  await act(async () => {
    video.dispatchEvent(new Event("error"));
  });
  expect(document.querySelector(".pass-art img")?.getAttribute("src")).toBe(poster);
  expect(document.querySelector(".pass-art .film-toggle")).toBeNull();
});

test("the passphrase gate shows login failures, then opens Settings and locks on logout", async () => {
  await using page = await renderPage(<App />, ({ path, body }) => {
    if (path === "/api/admin/login") {
      return JSON.stringify(body) === JSON.stringify({ password: " passphrase " })
        ? unlocked
        : Response.json({ error: "Invalid admin passphrase" }, { status: 401 });
    }
    if (path === "/api/admin/state") return state;
    return locked;
  });
  expect(page.calls.map((call) => call.path)).toEqual(["/api/admin/session"]);
  expect(document.querySelector('input[type="password"]')).not.toBeNull();
  page.input("password", "wrong");
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Show passphrase"]')!.click());
  expect(document.querySelector<HTMLInputElement>('[name="password"]')?.type).toBe("text");
  await page.click("Unlock settings");
  expect(document.body.textContent).toContain("Invalid admin passphrase");
  expect(document.querySelector<HTMLInputElement>('[name="password"]')?.type).toBe("password");
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Pause Pit Pass animation"]')!.click());
  page.input("password", " passphrase ");
  await page.click("Unlock settings");
  expect(page.calls.at(-2)).toMatchObject({ method: "POST", path: "/api/admin/login", credentials: "same-origin" });
  expect(page.calls.at(-1)?.path).toBe("/api/admin/state");
  expect(document.querySelector('.settings-banner [aria-label="Play Pit Pass animation"]')).not.toBeNull();
  expect(document.querySelector(".settings-banner video")?.hasAttribute("src")).toBeFalse();
  expect(window.localStorage.getItem("slopboard.pauseRace")).toBeNull();
  expect(document.querySelector('input[type="password"]')).toBeNull();
  for (const name of ["Planner targets", "Subscriptions", "Holders & seats", "People & API keys"]) {
    expect(page.button(name)).toBeDefined();
  }
  await page.click("Log out");
  expect(page.calls.at(-1)).toMatchObject({ path: "/api/admin/logout", method: "POST" });
  expect(document.body.textContent).toContain("Unlock settings");
  expect(document.body.textContent).not.toContain("People & API keys");
});

test("disabled admin explains setup without exposing an unlock form", async () => {
  await using page = await renderPage(<App />, () => ({ ...locked, configured: false }));
  expect(document.body.textContent).toContain("ADMIN_PASSWORD");
  expect(document.querySelector("form")).toBeNull();
  expect(page.calls).toHaveLength(1);
});

test("demo mode never checks the real session", async () => {
  await using page = await renderPage(<App />, () => unlocked, "https://example.org/settings?mock=1");
  expect(page.calls).toHaveLength(0);
  expect(document.body.textContent).toContain("demo mode");
});

for (const session of [locked, unlocked]) {
  test(`masthead admin link follows session authenticated=${session.authenticated}`, async () => {
    await using page = await renderPage(
      <App />,
      ({ path }) => (path === "/api/admin/session" ? session : board),
      "https://example.org/?view=usage&usage=quota",
    );
    expect(!!document.querySelector('.main-nav [aria-label="Settings"]')).toBe(session.authenticated);
    expect(!!document.querySelector(".u-plan-action")).toBe(session.authenticated);
    expect(page.calls.some((c) => c.path === "/api/admin/state")).toBeFalse();
  });
}

// Use the native setter so React observes edits to controlled number inputs.
function typeValue(name: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
  const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  set.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

test("target ranges validate, save optional defaults and reset to the environment", async () => {
  await using page = await settings();
  expect(document.body.textContent).toContain("Database override");
  const defaults = document.querySelector('[name="*.min"]')!.closest("details")!;
  expect(defaults.open).toBeFalse();
  defaults.open = true;
  await act(async () => {
    typeValue("*.min", "3");
    typeValue("*.max", "2");
  });
  defaults.open = false;
  await page.click("Save targets");
  expect(page.calls).toHaveLength(2);
  expect(document.querySelector("[role=alert]")?.textContent).toContain("minimum");
  expect(defaults.open).toBeTrue();
  expect(document.activeElement?.getAttribute("name")).toBe("*.max");
  await act(async () => typeValue("*.max", "5"));
  const codex = document.querySelector('[name="codex.min"]')!.closest("details")!;
  expect(codex.querySelector("summary")?.textContent).toContain("3–5");
  expect(codex.querySelector("summary")?.textContent).toContain("Add slots");
  await page.click("Save targets");
  expect(page.calls.at(-2)).toMatchObject({
    path: "/api/admin/targets",
    method: "PUT",
    body: { targets: { claude: { min: 2, max: 4 }, "*": { min: 3, max: 5 } } },
  });
  await page.click("Reset to defaults");
  expect(page.calls.at(-2)?.body).toEqual({ targets: null });
});

test("planner budgets are opt-in per provider and accept a zero-day gap", async () => {
  await using page = await settings();
  const toggle = document.querySelector<HTMLInputElement>('[aria-label="Claude five-reset budget"]')!;
  const row = toggle.closest("details")!;
  row.open = true;
  expect(toggle.checked).toBeFalse();
  await act(async () => toggle.click());
  expect(document.querySelector<HTMLInputElement>('[name="claude.maxGapDays"]')?.value).toBe("1");
  expect(document.querySelector('[name="codex.monthlyUsd"]')).toBeNull();
  await act(async () => {
    typeValue("claude.monthlyUsd", "800.25");
    typeValue("claude.maxGapDays", "0");
  });
  expect(row.querySelector("summary")?.textContent).toContain("$800.25");
  await act(async () => toggle.click());
  expect(document.querySelector('[name="claude.monthlyUsd"]')).toBeNull();
  await act(async () => toggle.click());
  row.open = false;
  await page.click("Save targets");
  expect(page.calls.at(-2)?.body).toEqual({
    targets: { claude: { min: 2, max: 4, budget: { monthlyUsd: 800.25, maxGapDays: 0 } } },
  });
});

test("an invalid gap opens the affected row and preserves edits in other rows", async () => {
  await using page = await settings();
  const claude = document.querySelector('[name="claude.min"]')!.closest("details")!;
  const codex = document.querySelector('[name="codex.min"]')!.closest("details")!;
  codex.open = true;
  await act(async () => {
    typeValue("codex.min", "1");
    typeValue("codex.max", "2");
  });
  codex.open = false;
  claude.open = true;
  await act(async () => claude.querySelector<HTMLInputElement>('[type="checkbox"]')!.click());
  await act(async () => {
    typeValue("claude.monthlyUsd", "800");
    typeValue("claude.maxGapDays", "32");
  });
  claude.open = false;
  await page.click("Save targets");
  expect(page.calls).toHaveLength(2);
  expect(claude.open).toBeTrue();
  expect(codex.open).toBeFalse();
  expect(codex.querySelector("summary")?.textContent).toContain("Unsaved");
  await act(async () => typeValue("claude.maxGapDays", "1"));
  await page.click("Save targets");
  expect(page.calls.at(-2)?.body).toEqual({
    targets: { claude: { min: 2, max: 4, budget: { monthlyUsd: 800, maxGapDays: 1 } }, codex: { min: 1, max: 2 } },
  });
  expect(claude.open).toBeTrue();
  expect(codex.open).toBeFalse();
});

test("saved budgets show the projected shortfall without a card and can return to a range", async () => {
  await using page = await settings({
    ...state,
    targets: {
      ...state.targets,
      effective: { claude: { min: 1, max: 2, budget: { monthlyUsd: 270, maxGapDays: 1 } } },
    },
    cardForecast: {
      months: [],
      shortfalls: [],
      budgets: {
        claude: {
          availableUsd: 70,
          plannedUsd: 400,
          days: 90,
          overlapDays: 9,
          shortfallDays: 3,
          longestGapDays: 2,
          firstBreach: "2027-02-28",
        },
      },
    },
  });
  const claude = document.querySelector('[name="claude.min"]')!.closest("details")!;
  expect(claude.open).toBeFalse();
  expect(claude.querySelector("summary")?.textContent).toContain("2-day gap");
  claude.open = true;
  expect(claude.querySelector("dl")?.textContent).toContain("Available now$70");
  expect(claude.querySelector("dl")?.textContent).toContain("Planned spend$400");
  expect(document.body.textContent).toContain("78 days at target");
  expect(claude.querySelector("time")?.dateTime).toBe("2027-02-28");
  expect(claude.textContent).toContain("Gap limit exceeded on 28 Feb 2027");
  await act(async () => typeValue("claude.monthlyUsd", "230"));
  expect(claude.querySelector("summary")?.textContent).toContain("Unsaved");
  expect(claude.textContent).toContain("recalculates up to 12 months of carryover");
  expect(claude.querySelector("dl")).toBeNull();
  await act(async () => typeValue("claude.monthlyUsd", "270"));
  expect(claude.querySelector("summary")?.textContent).toContain("2-day gap");
  const toggle = document.querySelector<HTMLInputElement>('[aria-label="Claude five-reset budget"]')!;
  expect(toggle.checked).toBeTrue();
  await act(async () => toggle.click());
  expect(document.querySelector('[name="claude.monthlyUsd"]')).toBeNull();
  await page.click("Save targets");
  expect(page.calls.at(-2)?.body).toEqual({ targets: { claude: { min: 1, max: 2 } } });
});

test("pending cancellations keep access but cost nothing on the card or in the assignment preview", async () => {
  const card = { id: "grey", brand: "grey" as const, last4: "4242", label: null, createdAt: "2025-01-01T00:00:00Z" };
  await using page = await settings({
    ...state,
    paymentCards: [card],
    subscriptions: [
      {
        ...state.subscriptions[0]!,
        paymentCardId: card.id,
        cancelledAt: "2026-12-10T00:00:00Z",
        endsAt: "2099-01-12T00:00:00Z",
      },
    ],
  });
  await page.click("Subscriptions");
  expect(document.querySelector(".subscription-status")?.textContent).toBe("Cancelling");
  expect(document.querySelector(".subscription-cost")?.textContent).toBe("No charge");
  expect(document.querySelector(".subscription-meta")?.textContent).toContain("Ends 12 Jan");
  expect(document.querySelector(".payment-card-total")?.textContent).toBe("$0/mo");
  await page.click("Assign accounts");
  expect(document.querySelector(".payment-card-assign-summary")?.textContent).toContain("$0/mo");
});

test("top-up forecast shows each card, unassigned charges and dated planner actions independently of filters", async () => {
  const charge = {
    provider: "claude",
    source: "alice@example.org",
    amountUsd: 200,
    date: "2027-01-12",
    paymentCardId: "grey",
    kind: "renewal" as const,
  };
  await using page = await settings({
    ...state,
    paymentCards: [
      { id: "grey", brand: "grey", last4: "4242", label: null, createdAt: "2026-12-01" },
      { id: "wise", brand: "wise", last4: "1234", label: null, createdAt: "2026-12-01" },
    ],
    cardForecast: {
      months: [
        { month: "2026-12", charges: [] },
        {
          month: "2027-01",
          charges: [
            charge,
            { ...charge, source: "bob", paymentCardId: "wise", kind: "resubscribe", date: "2027-01-15" },
            { ...charge, source: "eve", paymentCardId: null, amountUsd: 19.99, date: "2027-01-18" },
          ],
        },
      ],
      shortfalls: [{ provider: "claude", min: 3, projected: 2 }],
    },
  });
  await page.click("Subscriptions");
  const forecast = document.querySelector(".card-forecast")!;
  expect([...forecast.querySelectorAll("thead th")].map((cell) => cell.textContent)).toEqual([
    "Month · UTC",
    "Grey · 4242",
    "Wise · 1234",
    "No card",
    "Total",
  ]);
  expect([...forecast.querySelectorAll("td")].map((cell) => cell.textContent)).toEqual([
    "$0",
    "$0",
    "$0",
    "$0",
    "$200",
    "$200",
    "$19.99",
    "$419.99",
  ]);
  expect(forecast.textContent).toContain("target minimum 3");
  await page.click("Rest of Dec 2026");
  expect(forecast.textContent).toContain("No charges planned");
  await act(async () => page.input("cardFilter", "grey"));
  await page.click("Jan 2027");
  expect(forecast.querySelectorAll(".card-forecast-charge")).toHaveLength(3);
  expect(forecast.textContent).toContain("15 Jan");
  expect(forecast.textContent).toContain("Resubscribe · Wise · 1234");
  expect(forecast.textContent).not.toContain("No charges planned");
});

test("lapsed subscriptions show no recurring charge and contribute nothing to the card total", async () => {
  const card = { id: "grey", brand: "grey" as const, last4: "4242", label: null, createdAt: "2025-01-01T00:00:00Z" };
  await using page = await settings({
    ...state,
    paymentCards: [card],
    subscriptions: [
      {
        ...state.subscriptions[0]!,
        paymentCardId: card.id,
        cancelledAt: "2025-01-05T00:00:00Z",
        endsAt: "2025-01-12T00:00:00Z",
      },
    ],
  });
  await page.click("Subscriptions");
  expect(document.querySelector(".payment-card-total")?.textContent).toBe("$0/mo");
  expect(document.querySelector(".subscription-cost")?.textContent).toBe("No charge");
  expect(document.body.textContent).not.toContain("Bills on day");
  expect(document.body.textContent).not.toContain("/reset");
  expect(document.body.textContent).toContain("Mark resubscribed");
  page.input("resumedOn", "2025-01-17");
  await page.click("Mark resubscribed");
  expect(page.calls.at(-2)).toMatchObject({
    path: "/api/admin/subscriptions/cancel",
    body: { cancelled: false, resumedOn: "2025-01-17" },
  });
});

test("an inferred start can be corrected without changing the price or billing day", async () => {
  const sub = state.subscriptions[0]!;
  await using page = await settings({
    ...state,
    subscriptions: [{ ...sub, startsOn: "2025-01-08", startInferred: true }],
  });
  await page.click("Subscriptions");
  expect(document.body.textContent).toContain("Paid from 2025-01-08 UTC (inferred)");
  await page.click("Edit");
  page.input("startsOn", "2025-01-07");
  await page.click("Save changes");
  expect(page.calls.at(-2)?.body).toEqual({ provider: sub.provider, source: sub.source, startsOn: "2025-01-07" });
});

test("a note edit preserves inferred subscription values and direct cancellation refreshes state", async () => {
  await using page = await settings();
  await page.click("Subscriptions");
  expect(document.body.textContent).toContain("12 (inferred)");
  expect(document.body.textContent).toContain("$50.00/reset");
  const details = document.querySelector<HTMLDetailsElement>(".settings-row details")!;
  expect(details.open).toBeFalse();
  await act(async () => details.querySelector("summary")!.click());
  expect(details.open).toBeTrue();
  await page.click("Edit");
  page.input("note", "New note");
  await page.click("Save changes");
  const account = { provider: "claude", source: "alice@example.org" };
  expect(page.calls.at(-2)?.body).toEqual({ ...account, note: "New note" });
  await page.click("Mark cancelled");
  expect(page.calls.at(-2)).toMatchObject({
    path: "/api/admin/subscriptions/cancel",
    body: { ...account, cancelled: true },
  });
  expect(page.calls.at(-1)?.path).toBe("/api/admin/state");
});

test("seat transfers use fractional seats and the board date", async () => {
  await using page = await settings();
  await page.click("Holders & seats");
  await page.click("Transfer seats");
  page.input("holderId", "memo");
  page.input("toHolderId", "wizuit");
  page.input("seats", "0.25");
  page.input("provider", "codex");
  await page.click("Transfer seats", document.querySelector('select[name="holderId"]')!.closest("form")!);
  expect(page.calls.at(-2)).toMatchObject({
    method: "POST",
    path: "/api/admin/holders/transfer",
    body: {
      fromHolderId: "memo",
      toHolderId: "wizuit",
      provider: "codex",
      seats: 0.25,
      note: null,
      effectiveFrom: "2026-12-16",
    },
  });
});

test("API key creation shows the secret once and can copy then dismiss it", async () => {
  await using page = await settings();
  await page.click("People & API keys");
  expect(document.body.textContent).toContain("1234567890ab…");
  expect(document.body.textContent).not.toContain("1234567890abcdef");
  await act(async () => page.input("owner", "alice"));
  page.input("label", "Test device");
  await page.click("Create key");
  expect(page.calls.at(-2)).toMatchObject({
    path: "/api/admin/keys",
    method: "POST",
    body: { personId: "alice", label: "Test device" },
  });
  expect(page.calls.at(-2)?.body).not.toHaveProperty("personName");
  expect(document.body.textContent).toContain("shown only once");
  expect(document.body.textContent).toContain("one-time-secret");
  await page.click("Copy");
  expect(await navigator.clipboard.readText()).toBe("one-time-secret");
  await page.click("Dismiss key");
  await page.click("Refresh");
  expect(document.body.textContent).not.toContain("one-time-secret");
  const [person, key] = document.querySelectorAll("summary");
  await act(async () => key!.click());
  window.confirm = () => false;
  await page.click("Drop key");
  expect(page.calls.some((c) => c.path.endsWith("/drop"))).toBeFalse();
  window.confirm = () => true;
  await page.click("Drop key");
  expect(page.calls.at(-2)?.body).toEqual({ keyHash: state.keys[0]!.keyHash });
  await act(async () => person!.click());
  await page.click("Revoke all");
  expect(page.calls.at(-2)?.body).toEqual({ personId: "alice" });
});

test("proxy errors disable key management and leave local rename available", async () => {
  await using page = await settings({ ...state, proxyError: "Proxy offline" });
  await page.click("People & API keys");
  expect(document.body.textContent).toContain("Proxy offline");
  expect(page.button("Drop key").disabled).toBeTrue();
  expect(page.button("Revoke all").disabled).toBeTrue();
  expect(page.button("Create key").closest("fieldset")?.disabled).toBeTrue();
  await act(async () => document.querySelector("summary")!.click());
  await page.click("Rename");
  page.input("name", "Ali");
  await page.click("Save");
  expect(page.calls.at(-2)).toMatchObject({ path: "/api/admin/people/alice", method: "PATCH", body: { name: "Ali" } });
});

test("rejected state refresh removes admin data and restores the unlock form", async () => {
  let valid = true;
  await using page = await renderPage(<App />, ({ path }) => {
    if (path === "/api/admin/session") return unlocked;
    return valid ? state : Response.json({ error: "Session expired" }, { status: 401 });
  });
  await page.click("Subscriptions");
  expect(document.body.textContent).toContain("alice@example.org");
  valid = false;
  await page.click("Refresh");
  expect(document.body.textContent).not.toContain("alice@example.org");
  expect(document.body.textContent).toContain("Unlock settings");
});

test("the first proxy key requires explicit consent and supports a new person", async () => {
  await using page = await settings({ ...state, keys: [] });
  await page.click("People & API keys");
  await act(async () => page.input("owner", "+"));
  page.input("name", "Sam");
  await page.click("Create key");
  expect(page.calls).toHaveLength(2);
  document.querySelector<HTMLInputElement>("[name=allowFirstKey]")!.click();
  await page.click("Create key");
  expect(page.calls.at(-2)?.body).toEqual({ personName: "Sam", allowFirstKey: true });
});

test("sync feedback preserves partial proxy errors and recompute counts", async () => {
  await using page = await renderPage(<App />, ({ path }) => {
    if (path === "/api/admin/session") return unlocked;
    if (path === "/api/admin/state") return state;
    return {
      ok: true,
      synced: true,
      accounts: 3,
      samplesStored: 12,
      eventsUpdated: 42,
      endDatesUpdated: 0,
      errors: ["End date sync failed"],
    };
  });
  await page.click("Subscriptions");
  await page.click("Sync quota & recompute");
  expect(page.calls.at(-2)).toMatchObject({ path: "/api/admin/subscriptions/sync", method: "POST" });
  expect(document.body.textContent).toContain("42 events updated");
  expect(document.body.textContent).toContain("End date sync failed");
  expect(document.querySelector(".settings-feedback")?.getAttribute("data-tone")).toBe("ok");
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Dismiss message"]')!.click());
  expect(document.querySelector(".settings-feedback")).toBeNull();
});

test("the planner counts paid-through cancellations and excludes expired accounts", async () => {
  const sub = state.subscriptions[0]!;
  await using page = await settings({
    ...state,
    subscriptions: [
      sub,
      { ...sub, source: "ending", cancelledAt: new Date().toISOString(), endsAt: "2099-01-01T00:00:00Z" },
      { ...sub, source: "expired", endsAt: "2020-01-01T00:00:00Z" },
    ],
  });
  expect(document.querySelector('[data-provider="claude"]')?.textContent).toContain("2 active now");
  expect(document.querySelector('[data-provider="claude"]')?.textContent).toContain("3 slots");
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Increase Claude min"]')!.click());
  await page.click("Save targets");
  expect(page.calls.at(-2)?.body).toEqual({ targets: { claude: { min: 3, max: 4 } } });
});

test("planner targets show live slot provisioning advice as active ranges change", async () => {
  const sub = state.subscriptions[0]!;
  const eightSlots = Array.from({ length: 8 }, (_, i) => ({
    ...sub,
    source: `acct-${i + 1}@example.org`,
    endsAt: i === 7 ? "2020-01-01T00:00:00Z" : null,
  }));
  await using _page = await settings({
    ...state,
    targets: { effective: { claude: { min: 5, max: 6 } }, source: "db", envFallback: null, providers: ["claude"] },
    subscriptions: eightSlots,
  });
  expect(document.querySelector('[data-provider="claude"]')?.textContent).toContain("7 active now · 8 slots");
  expect(document.body.textContent).toContain("8 slots covers 5-reset rotation (9 ideal)");

  await act(async () => {
    typeValue("claude.min", "7");
    typeValue("claude.max", "8");
  });
  expect(document.body.textContent).toContain("Provision 10–11 slots (+2 to +3) for 5-reset rotation");

  await act(async () => {
    typeValue("claude.min", "8");
    typeValue("claude.max", "8");
  });
  expect(document.body.textContent).toContain("Provision 11–13 slots (+3 to +5) for 5-reset rotation");
  expect(document.body.textContent).toContain("raise max to 9 for overlap");

  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Increase Claude max"]')!.click());
  expect(document.body.textContent).not.toContain("raise max to 9 for overlap");
  expect(document.body.textContent).toContain("Provision 11–13 slots (+3 to +5) for 5-reset rotation");
});

test("Claude Ultra displays its pictogram and remains searchable by max20", async () => {
  const sub = state.subscriptions[0]!;
  await using page = await settings({
    ...state,
    subscriptions: [
      { ...sub, plan: "max20" },
      { ...sub, source: "other@example.org", plan: "max5" },
    ],
  });
  await page.click("Subscriptions");
  expect(document.querySelectorAll('.claude-ultra-plan svg[aria-hidden="true"]')).toHaveLength(1);
  for (const query of ["Claude Ultra", "max20"]) {
    const input = document.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, query);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const wordmark = document.querySelector('.claude-ultra-plan svg[aria-label="Ultra"]');
    expect(wordmark?.querySelector("path")).toBeTruthy();
    expect(document.querySelector(".claude-ultra-plan")?.textContent).toBe("");
    expect(document.body.textContent).not.toContain("other@example.org");
  }
});

test("Google AI Ultra 20x labels only Antigravity Ultra and is searchable by its display name", async () => {
  const sub = { ...state.subscriptions[0]!, provider: "antigravity", plan: "ultra" };
  await using page = await settings({
    ...state,
    subscriptions: [sub, { ...sub, source: "other@example.org", plan: "pro" }],
  });
  await page.click("Subscriptions");
  expect(document.querySelectorAll(".google-ultra-badge")).toHaveLength(1);
  expect(document.querySelector('svg.google-ultra-badge[aria-label="Ultra"] path')).toBeTruthy();
  const input = document.querySelector<HTMLInputElement>('input[type="search"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "Google AI Ultra 20x",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(document.querySelector(".google-ai-plan")?.textContent).toMatch(/Google AI\s+20x/);
  expect(document.body.textContent).not.toContain("other@example.org");
});

test("account search and status filters combine without requesting new data", async () => {
  const sub = state.subscriptions[0]!;
  await using page = await settings({
    ...state,
    subscriptions: [
      sub,
      {
        ...sub,
        provider: "codex",
        source: "bob@example.org",
        cancelledAt: new Date().toISOString(),
        endsAt: "2099-01-01T00:00:00Z",
      },
    ],
  });
  await page.click("Subscriptions");
  await act(async () => page.input("status", "Cancelling"));
  expect(document.body.textContent).not.toContain(sub.source);
  expect(document.body.textContent).toContain("bob@example.org");
  const input = document.querySelector<HTMLInputElement>('input[type="search"]')!;
  await act(async () => {
    // Update the native value like a keystroke, bypassing React's value tracker.
    const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    set.call(input, " CLAUDE ");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(document.body.textContent).toContain("No accounts match");
  await act(async () => page.input("status", ""));
  expect(document.body.textContent).toContain(sub.source);
  expect(document.body.textContent).not.toContain("bob@example.org");
  expect(page.calls).toHaveLength(2);
});

test("adding a subscription opens a modal, blocks duplicates, and supports optional fields", async () => {
  await using page = await settings();
  await page.click("Subscriptions");
  expect(document.querySelector("dialog.settings-dialog")).toBeNull();

  await page.click("Add subscription");
  const dialog = document.querySelector<HTMLDialogElement>("dialog.settings-dialog")!;
  expect(dialog).not.toBeNull();
  expect(dialog.open).toBeTrue();
  const form = dialog.querySelector<HTMLFormElement>('form[aria-label="Add subscription"]')!;

  // Duplicate provider + source shows an inline alert inside the dialog without calling PUT.
  page.input("provider", "claude");
  page.input("source", "alice@example.org");
  await page.click("Add subscription", form);
  expect(page.calls).toHaveLength(2);
  expect(dialog.querySelector("[role=alert]")?.textContent).toContain("already exists");

  // Adding a new slot with full details sends PUT /api/admin/subscriptions, refreshes state, and closes the modal.
  page.input("provider", "codex");
  page.input("source", "slot-2@example.org");
  page.input("monthlyCostUsd", "200");
  page.input("billingDay", "18");
  page.input("plan", "pro");
  page.input("startsOn", "2025-03-18");
  page.input("note", "Backup slot");
  await page.click("Add subscription", form);
  expect(page.calls.at(-2)).toMatchObject({
    path: "/api/admin/subscriptions",
    method: "PUT",
    body: {
      provider: "codex",
      source: "slot-2@example.org",
      monthlyCostUsd: 200,
      billingDay: 18,
      plan: "pro",
      startsOn: "2025-03-18",
      note: "Backup slot",
    },
  });
  expect(page.calls.at(-1)?.path).toBe("/api/admin/state");
  expect(document.querySelector("dialog.settings-dialog")).toBeNull();
  expect(document.body.textContent).toContain("Added slot-2@example.org (Codex).");

  // Optional fields can be omitted (e.g. only provider, account, and billing day), and Cancel dismisses cleanly.
  await page.click("Add subscription");
  await page.click("Cancel", document.querySelector("dialog.settings-dialog")!);
  expect(document.querySelector("dialog.settings-dialog")).toBeNull();

  await page.click("Add subscription");
  const secondForm = document.querySelector<HTMLFormElement>('form[aria-label="Add subscription"]')!;
  page.input("provider", "claude");
  page.input("source", "slot-9@example.org");
  page.input("billingDay", "5");
  await page.click("Add subscription", secondForm);
  expect(page.calls.at(-2)).toMatchObject({
    path: "/api/admin/subscriptions",
    method: "PUT",
    body: {
      provider: "claude",
      source: "slot-9@example.org",
      billingDay: 5,
    },
  });
  expect(document.querySelector("dialog.settings-dialog")).toBeNull();
});

test("payment cards can be added, filtered, assigned per account, and bulk-assigned", async () => {
  const sub = state.subscriptions[0]!;
  const grey = {
    id: "grey-4242",
    brand: "grey" as const,
    last4: "4242",
    label: null,
    createdAt: "2026-12-01T00:00:00Z",
  };
  const wise = {
    id: "wise-8814",
    brand: "wise" as const,
    last4: "8814",
    label: "Ops",
    createdAt: "2026-12-02T00:00:00Z",
  };
  await using page = await settings({
    ...state,
    paymentCards: [grey, wise],
    subscriptions: [
      { ...sub, provider: "claude", source: "claude-1@example.org", monthlyCostUsd: 200, paymentCardId: grey.id },
      { ...sub, provider: "codex", source: "chatgpt@example.org", monthlyCostUsd: 200, paymentCardId: wise.id },
      { ...sub, provider: "antigravity", source: "ag-1@example.org", monthlyCostUsd: 200, paymentCardId: null },
    ],
  });

  await page.click("Subscriptions");
  expect(document.body.textContent).toContain("Payment cards");
  expect(document.body.textContent).toContain("1 without a card");
  expect(document.body.textContent).toContain("Grey · 4242");
  expect(document.body.textContent).toContain("Ops · 8814");
  expect(document.querySelector(".pay-card-grey .pay-card-number")?.textContent).toBe("4242");
  expect(document.querySelector(".pay-card-wise .pay-card-number")).toBeNull();
  expect(document.querySelector(".pay-card-wise")?.getAttribute("aria-label")).toBe(
    "Digital Wise Visa card ending in 8814",
  );

  // Click the Grey card face to filter to Grey accounts only.
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[aria-label="Filter by Grey · •••• 4242"]')!.click(),
  );
  expect(document.body.textContent).toContain("claude-1@example.org");
  expect(document.body.textContent).not.toContain("chatgpt@example.org");
  expect(document.body.textContent).not.toContain("ag-1@example.org");

  // Clear filter and reassign ag-1 directly from its expanded row.
  await page.click("Show all");
  const rows = [...document.querySelectorAll<HTMLDetailsElement>(".settings-row details")];
  const agRow = rows.find((row) => row.textContent?.includes("ag-1@example.org"))!;
  await act(async () => agRow.querySelector("summary")!.click());
  await act(async () => {
    const select = agRow.querySelector<HTMLSelectElement>('select[name="paymentCardId"]')!;
    select.value = grey.id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(page.calls.at(-2)).toMatchObject({
    path: "/api/admin/subscriptions/card",
    method: "POST",
    body: { provider: "antigravity", source: "ag-1@example.org", paymentCardId: grey.id },
  });

  // Bulk-assign accounts to the Grey card.
  const greyTile = document.querySelectorAll(".payment-card-tile")[0]!;
  await page.click("Assign accounts", greyTile);
  const chatgptCheckbox = [...document.querySelectorAll<HTMLLabelElement>(".card-assign-item")]
    .find((label) => label.textContent?.includes("chatgpt@example.org"))!
    .querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await act(async () => chatgptCheckbox.click());
  await page.click("Save assignments");
  expect(page.calls.at(-2)).toMatchObject({
    path: "/api/admin/payment-cards/grey-4242/accounts",
    method: "PUT",
    body: {
      accounts: [
        { provider: "claude", source: "claude-1@example.org" },
        { provider: "codex", source: "chatgpt@example.org" },
      ],
    },
  });

  // Add a new Wise card via the Add card drawer.
  const addDrawer = document.querySelector<HTMLDetailsElement>(".settings-add")!;
  await act(async () => addDrawer.querySelector("summary")!.click());
  await page.click("Wise", addDrawer);
  page.input("last4", "9900");
  page.input("label", "Backup");
  await page.click("Add card", addDrawer);
  expect(page.calls.at(-2)).toMatchObject({
    path: "/api/admin/payment-cards",
    method: "POST",
    body: { brand: "wise", last4: "9900", label: "Backup" },
  });
});

test("holders settings show monthly billing, compact alert, and 1-click backdate prefill", async () => {
  const overview = state.holders.overview!;
  await using page = await settings({
    ...state,
    holders: {
      ...state.holders,
      today: "2026-12-22",
      monthlyBilling: [
        {
          month: "2026-12",
          nextInvoiceDate: "2027-01-01",
          days: 31,
          overAllocatedDays: 12,
          overAllocatedDates: Array.from({ length: 12 }, (_, i) => `2026-12-${20 + i}`),
          totalProratedCostUsd: 787.1,
          totalNextInvoiceUsd: 587.1,
          holders: [
            {
              holderId: "memo",
              holderName: "Memo",
              isRemainder: false,
              avgTotalSeats: 3.9355,
              startCostUsd: 800,
              proratedCostUsd: 787.1,
              endCostUsd: 800,
              nextAdvanceUsd: 600,
              adjustmentUsd: -12.9,
              nextInvoiceUsd: 587.1,
              providers: [
                {
                  provider: "claude",
                  startSeats: 4,
                  avgSeats: 3.9355,
                  endSeats: 4,
                  startCostUsd: 800,
                  proratedCostUsd: 787.1,
                  endCostUsd: 800,
                  nextAdvanceUsd: 600,
                  adjustmentUsd: -12.9,
                  nextInvoiceUsd: 587.1,
                  segments: [
                    { startDate: "2026-12-01", endDate: "2026-12-17", days: 17, seats: 4 },
                    { startDate: "2026-12-18", endDate: "2026-12-19", days: 2, seats: 3 },
                    { startDate: "2026-12-20", endDate: "2026-12-31", days: 12, seats: 4 },
                  ],
                },
              ],
            },
          ],
        },
      ],
      overview: {
        ...overview,
        allocatedMonthlyCostUsd: 1600,
        pools: [
          {
            ...overview.pools[0]!,
            provider: "claude",
            activeSeats: 6,
            allocatedSeats: 7,
            remainderSeats: 0,
            overAllocatedSeats: 1,
            overAllocatedSince: "2026-12-20",
            unitMonthlyCostUsd: 200,
            activeMonthlyCostUsd: 1200,
          },
          overview.pools[1]!,
        ],
      },
    },
  });

  await page.click("Holders & seats");
  expect(document.body.textContent).toContain("Over-allocated · +$200/mo");
  expect(document.body.textContent).toContain("$6.45/day");
  expect(document.body.textContent).toContain("7 fixed → 6 seats active");
  expect(document.body.textContent).toContain("−1 seat");
  expect(document.body.textContent).toContain("since 20 Dec");
  const billing = document.querySelector('[aria-label="Monthly billing"]')!;
  expect(billing.querySelector("select")).toBeNull();
  expect(billing.querySelector("header")?.textContent).toContain("January seats with December adjustments");
  expect(billing.querySelector("time")?.dateTime).toBe("2027-01-01");
  expect(billing.textContent).toContain("Too many seats assigned today.");
  const row = billing.querySelector("details")!;
  const summary = row.querySelector("summary")!;
  expect(row.open).toBeFalse();
  expect(summary.textContent).toContain("Memo");
  expect(summary.textContent).toContain("$587.10");
  expect(summary.textContent).not.toContain("Claude");
  expect(summary.textContent).not.toContain("−$12.90");
  await act(async () => summary.click());
  expect(row.open).toBeTrue();
  expect(row.textContent).toContain("Assumed advance on 1 Dec");
  expect(row.textContent).toContain("January seats+$600.00");
  expect(row.textContent).toContain("December adjustment");
  expect(row.querySelector('[data-adjustment="credit"]')?.textContent).toBe("−$12.90");
  expect(row.textContent).toContain("Invoice on 1 Jan");
  expect(row.querySelector(".billing-provider dt")?.textContent).toBe("Claude");
  expect(row.querySelector(".billing-provider dd")?.textContent).toBe("$787.10");
  const history = row.querySelector<HTMLDetailsElement>(".billing-history")!;
  expect(history.open).toBeFalse();
  await act(async () => history.querySelector("summary")!.click());
  expect(history.open).toBeTrue();
  const seats = [...history.querySelectorAll("tbody tr")].map((period) =>
    [...period.querySelectorAll("td")].map((cell) => cell.textContent),
  );
  expect(seats).toEqual([
    ["1–17 Dec", "4"],
    ["18–19 Dec", "3"],
    ["20–31 Dec", "4"],
  ]);

  // Switch to Transfer seats first to ensure Backdate flips back to Set seats cleanly.
  await page.click("Transfer seats");
  await page.click("Backdate to 20 Dec");

  const providerSelect = document.querySelector<HTMLSelectElement>('select[name="provider"]')!;
  const dateInput = document.querySelector<HTMLInputElement>('input[name="effectiveFrom"]')!;
  expect(providerSelect.value).toBe("claude");
  expect(dateInput.value).toBe("2026-12-20");

  page.input("holderId", "memo");
  page.input("seats", "3");
  await page.click("Set seats", document.querySelector(".settings-allocation form")!);
  expect(page.calls.at(-2)).toMatchObject({
    method: "POST",
    path: "/api/admin/holders/allocations",
    body: {
      holderId: "memo",
      provider: "claude",
      seats: 3,
      effectiveFrom: "2026-12-20",
      note: null,
    },
  });
});

test("monthly billing distinguishes a credit from a charge and keeps empty months navigable", async () => {
  const costs = {
    startCostUsd: 200,
    proratedCostUsd: 100,
    adjustmentUsd: -100,
    endCostUsd: 0,
    nextAdvanceUsd: 0,
    nextInvoiceUsd: -100,
  };
  await using page = await settings({
    ...state,
    holders: {
      ...state.holders,
      monthlyBilling: [
        {
          month: "2026-11",
          nextInvoiceDate: "2026-12-01",
          days: 30,
          overAllocatedDays: 0,
          overAllocatedDates: [],
          totalProratedCostUsd: 100,
          totalNextInvoiceUsd: -100,
          holders: [
            {
              ...costs,
              holderId: "wizuit",
              holderName: "Wizuit",
              isRemainder: true,
              avgTotalSeats: 0.5,
              providers: [
                {
                  ...costs,
                  provider: "codex",
                  advanceRecorded: true,
                  startSeats: 1,
                  avgSeats: 0.5,
                  endSeats: 0,
                  segments: [{ startDate: "2026-11-01", endDate: "2026-11-15", days: 15, seats: 1 }],
                },
              ],
            },
          ],
        },
        {
          month: "2026-10",
          nextInvoiceDate: "2026-11-01",
          days: 31,
          overAllocatedDays: 0,
          overAllocatedDates: [],
          totalProratedCostUsd: 0,
          totalNextInvoiceUsd: 0,
          holders: [],
        },
      ],
    },
  });

  await page.click("Holders & seats");
  const billing = document.querySelector('[aria-label="Monthly billing"]')!;
  const month = billing.querySelector<HTMLSelectElement>('[aria-label="Billing month"]')!;
  const selectMonth = (value: string) =>
    act(async () => {
      month.value = value;
      month.dispatchEvent(new Event("change", { bubbles: true }));
    });
  expect(billing.querySelector("header")?.textContent).toContain("Net credit");
  expect(billing.querySelector("header")?.textContent).toContain("November adjustments only");
  expect(billing.querySelector("summary")?.textContent).toContain("Credit −$100.00");
  expect(billing.querySelector(".billing-warning")).toBeNull();
  await act(async () => billing.querySelector("summary")!.click());
  expect(billing.querySelector("details[open]")?.textContent).toContain("Credit on 1 Dec");
  expect(billing.querySelector("details[open]")?.textContent).toContain("Recorded advance on 1 Nov");
  await selectMonth("2026-10");
  expect(billing.textContent).toContain("No seats assigned this month.");
  expect(billing.querySelector("details")).toBeNull();
  expect(billing.querySelector("time")?.dateTime).toBe("2026-11-01");
  await selectMonth("2026-11");
  expect(billing.querySelector("details")?.open).toBeFalse();
  expect(billing.textContent).toContain("Wizuit");
});
