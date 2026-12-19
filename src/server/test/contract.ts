// Runtime check that a value has exactly the shape of `Board` in src/shared/api.ts.
// TypeScript checks the code that builds a board; this checks what is on the wire.

import type { Board, PersonDetail } from "../../shared/api.ts";

type Spec =
  string | readonly [Spec] | { readonly _nullable?: true; readonly [key: string]: Spec | boolean | undefined };

const TOKENS = {
  input: "int",
  cacheRead: "int",
  cacheWrite: "int",
  output: "int",
  reasoning: "int",
  total: "int",
} as const;

const BOARD: Spec = {
  generatedAt: "iso",
  range: "range",
  rangeStart: "iso?",
  timezone: "string",
  costMode: "costMode",
  providers: "providerList?",
  availableProviders: "providerList",
  pools: [
    {
      provider: "string",
      accounts: "int",
      accountRemainingPct: ["number"],
      accountResetAt: ["iso?"],
      accountFiveHour: [{ remainingPct: "number?", resetAt: "iso?" }],
      remaining: "number",
      capacity: "number",
      burnPerHour: "number?",
      nextResetAt: "iso?",
      nextResetAmount: "number?",
      emptyAt: "iso?",
      recorded: [{ at: "iso", remaining: "number" }],
      projected: [{ at: "iso", remaining: "number" }],
    },
  ],
  burnSprints: [
    {
      provider: "string",
      account: "string",
      kind: "string",
      severity: "string",
      startAt: "iso",
      endAt: "iso",
      activeNow: "boolean",
      quotaPct: "number",
      runwayHours: "number",
      requiredPctPerHour: "number",
      normalPctPerHour: "number",
      paceMultiplier: "number",
      backlogPct: "number",
      requiredTokens: "number?",
      requiredTokensPerHour: "number?",
      backlogTokens: "number?",
      atRiskUsd: "number",
      sessionCapPctPerHour: "number?",
      maxBurnablePct: "number?",
      lostPct: "number",
      lostTokens: "number?",
      lostUsd: "number",
      cutoffHint: "string?",
    },
  ],
  reminders: [
    {
      id: "string",
      provider: "string",
      account: "string",
      action: "string",
      urgency: "string",
      dueDate: "string",
      title: "string",
      detail: "string",
      endsDate: "string?",
      resetCount: "int?",
      costPerReset: "number?",
      timingHint: "string?",
    },
  ],
  holders: {
    _nullable: true,
    asOf: "day",
    remainderHolderName: "string?",
    totalMonthlyCostUsd: "number",
    allocatedMonthlyCostUsd: "number",
    pools: [
      {
        provider: "string",
        activeSeats: "number",
        continuingSeats: "number",
        allocatedSeats: "number",
        remainderSeats: "number",
        overAllocatedSeats: "number",
        overAllocatedSince: "day?",
        continuingDeficitSeats: "number",
        unitMonthlyCostUsd: "number",
        activeMonthlyCostUsd: "number",
      },
    ],
    holders: [
      {
        id: "slug",
        name: "string",
        isRemainder: "boolean",
        note: "string?",
        monthlyCostUsd: "number",
        totalSeats: "number",
        providers: [
          {
            provider: "string",
            seats: "number",
            monthlyCostUsd: "number",
            poolShare: "number?",
            isRemainder: "boolean",
            effectiveFrom: "day?",
          },
        ],
      },
    ],
    recentChanges: [
      {
        date: "day",
        provider: "string",
        holderId: "slug",
        holderName: "string",
        previousSeats: "number",
        seats: "number",
        note: "string?",
      },
    ],
    monthlyBilling: [
      {
        month: "month",
        nextInvoiceDate: "day",
        days: "int",
        overAllocatedDays: "int",
        totalProratedCostUsd: "number",
        totalNextInvoiceUsd: "number",
        holders: [
          {
            holderId: "slug",
            holderName: "string",
            isRemainder: "boolean",
            avgTotalSeats: "number",
            startCostUsd: "number",
            proratedCostUsd: "number",
            endCostUsd: "number",
            adjustmentUsd: "number",
            nextInvoiceUsd: "number",
            providers: [
              {
                provider: "string",
                startSeats: "number",
                avgSeats: "number",
                endSeats: "number",
                startCostUsd: "number",
                proratedCostUsd: "number",
                endCostUsd: "number",
                adjustmentUsd: "number",
                nextInvoiceUsd: "number",
                segments: [
                  {
                    startDate: "day",
                    endDate: "day",
                    days: "int",
                    seats: "number",
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  },
  lastEventAt: "iso?",
  collectorLagSeconds: "number?",
  totals: {
    requests: "int",
    failedRequests: "int",
    tokens: TOKENS,
    costUsd: "number?",
    listCostUsd: "number?",
    threads: "int",
    subagents: "int",
    people: "int",
    tokensPerMinuteNow: "number",
  },
  people: [
    {
      id: "slug",
      name: "string",
      unassigned: "boolean",
      rank: "int",
      previousRank: "int?",
      requests: "int",
      failedRequests: "int",
      tokens: TOKENS,
      costUsd: "number?",
      listCostUsd: "number?",
      threads: "int",
      subagents: "int",
      subagentTokenShare: "fraction",
      cacheHitRate: "fraction",
      topModel: "string?",
      activeDays: "int",
      streakDays: "int",
      peakHour: "hour?",
      lastSeenAt: "iso?",
      spark: ["int"],
      costSpark: ["number"],
    },
  ],
  models: [
    {
      model: "string",
      displayName: "string",
      provider: "string",
      requests: "int",
      tokens: TOKENS,
      effectiveTokens: "number",
      costUsd: "number?",
      listCostUsd: "number?",
      subsidyMultiplier: "number?",
      priced: "boolean",
      topPersonId: "string?",
    },
  ],
  providerEconomics: [
    {
      provider: "string",
      requests: "int",
      threads: "int",
      substantialThreads: "int",
      tokens: TOKENS,
      effectiveTokens: "number",
      subCostUsd: "number?",
      listCostUsd: "number?",
      quotaWeeks: "number",
      subsidyMultiplier: "number?",
      apiUsdPerQuotaWeek: "number?",
      subUsdPerMillionEffTokens: "number?",
      outputTokensPerSubDollar: "number?",
      medianThreadSubCostUsd: "number?",
      avgThreadSubCostUsd: "number?",
      cacheHitRate: "fraction",
    },
  ],
  monthlySpend: [
    {
      month: "month",
      costUsd: "number?",
      listCostUsd: "number?",
      tokens: "int",
      requests: "int",
      people: [
        {
          personId: "slug",
          costUsd: "number?",
          listCostUsd: "number?",
          tokens: "int",
          requests: "int",
        },
      ],
    },
  ],
  timeline: { unit: "unit", buckets: ["iso"], series: "series" },
  heatmap: [{ weekday: "weekday", hour: "hour", tokens: "int", requests: "int" }],
  awards: [
    {
      id: "slug",
      title: "string",
      emoji: "string",
      blurb: "string",
      winnerId: "string?",
      value: "string?",
      runnerUpId: "string?",
    },
  ],
  records: [
    {
      id: "slug",
      title: "string",
      emoji: "string",
      value: "string",
      detail: "string",
      personId: "string?",
      at: "iso?",
    },
  ],
  recent: [
    {
      at: "iso",
      personId: "string",
      model: "string",
      modelName: "string",
      totalTokens: "int",
      costUsd: "number?",
      subagent: "boolean",
      failed: "boolean",
    },
  ],
};

const PERSON_DETAIL: Spec = {
  generatedAt: "iso",
  timezone: "string",
  costMode: "costMode",
  providers: "providerList?",
  availableProviders: "providerList",
  month: "monthOrAll",
  availableMonths: ["month"],
  collectorLagSeconds: "number?",
  person: {
    id: "slug",
    name: "string",
    unassigned: "boolean",
    firstSeenAt: "iso?",
    lastSeenAt: "iso?",
    streakDays: "int",
  },
  people: [{ id: "slug", name: "string", unassigned: "boolean" }],
  summary: {
    requests: "int",
    failedRequests: "int",
    tokens: TOKENS,
    costUsd: "number?",
    listCostUsd: "number?",
    quotaWeeks: "number",
    subsidyMultiplier: "number?",
    threads: "int",
    subagents: "int",
    subagentTokenShare: "fraction",
    cacheHitRate: "fraction",
    activeDays: "int",
    daysInPeriod: "int",
    avgDailyCostUsd: "number?",
    avgDailyTokens: "number",
    peakHour: "hour?",
    teamCostUsd: "number?",
    teamTokens: "int",
  },
  months: [
    {
      month: "month",
      requests: "int",
      failedRequests: "int",
      tokens: TOKENS,
      costUsd: "number?",
      listCostUsd: "number?",
      quotaWeeks: "number",
      threads: "int",
      subagents: "int",
      activeDays: "int",
      daysInPeriod: "int",
      avgDailyCostUsd: "number?",
      avgDailyTokens: "number",
    },
  ],
  daily: [
    {
      day: "day",
      at: "iso",
      requests: "int",
      failedRequests: "int",
      tokens: TOKENS,
      costUsd: "number?",
      listCostUsd: "number?",
      threads: "int",
      subagents: "int",
    },
  ],
  models: [
    {
      model: "string",
      displayName: "string",
      provider: "string",
      requests: "int",
      failedRequests: "int",
      tokens: TOKENS,
      effectiveTokens: "number",
      costUsd: "number?",
      listCostUsd: "number?",
      quotaWeeks: "number",
      subsidyMultiplier: "number?",
      priced: "boolean",
      tokenShare: "fraction",
      costShare: "fraction?",
    },
  ],
  byProvider: [
    {
      provider: "string",
      requests: "int",
      tokens: TOKENS,
      costUsd: "number?",
      listCostUsd: "number?",
      quotaWeeks: "number",
      subsidyMultiplier: "number?",
    },
  ],
  heatmap: [{ weekday: "weekday", hour: "hour", tokens: "int", requests: "int" }],
  recent: [
    {
      at: "iso",
      personId: "string",
      model: "string",
      modelName: "string",
      totalTokens: "int",
      costUsd: "number?",
      subagent: "boolean",
      failed: "boolean",
    },
  ],
};

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isIso = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v);
const isMonth = (v: unknown) => typeof v === "string" && /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(v);
const isDay = (v: unknown) => typeof v === "string" && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(v);

const SCALARS: Record<string, (v: unknown) => boolean> = {
  string: (v) => typeof v === "string" && v.length > 0,
  number: (v) => typeof v === "number" && Number.isFinite(v) && v >= 0,
  boolean: (v) => typeof v === "boolean",
  int: isInt,
  iso: isIso,
  month: isMonth,
  monthOrAll: (v) => v === "all" || isMonth(v),
  day: isDay,
  slug: (v) => typeof v === "string" && /^[a-z0-9][a-z0-9-]*$/.test(v),
  fraction: (v) => typeof v === "number" && v >= 0 && v <= 1,
  hour: (v) => isInt(v) && v <= 23,
  weekday: (v) => isInt(v) && v <= 6,
  range: (v) => ["today", "7d", "30d", "all"].includes(v as string),
  costMode: (v) => v === "subscription" || v === "list",
  providerList: (v) =>
    Array.isArray(v) && v.every((s) => typeof s === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(s)),
  unit: (v) => v === "hour" || v === "day",
  series: (v) =>
    typeof v === "object" && v !== null && Object.values(v).every((s) => Array.isArray(s) && s.every(isInt)),
};

function check(value: unknown, spec: Spec, path: string, problems: string[]): void {
  if (typeof spec === "string") {
    const optional = spec.endsWith("?");
    const name = optional ? spec.slice(0, -1) : spec;
    if (value === null && optional) return;
    if (!SCALARS[name]!(value)) problems.push(`${path}: expected ${spec}, got ${JSON.stringify(value)}`);
    return;
  }
  if (Array.isArray(spec)) {
    if (!Array.isArray(value)) return void problems.push(`${path}: expected an array`);
    value.forEach((item, i) => {
      check(item, spec[0] as Spec, `${path}[${i}]`, problems);
    });
    return;
  }
  const shape = spec as { readonly _nullable?: true; readonly [key: string]: Spec | boolean | undefined };
  if (value === null && shape._nullable) return;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return void problems.push(`${path}: expected an object`);
  }
  const have = Object.keys(value).sort().join(",");
  const wantKeys = Object.keys(shape)
    .filter((k) => k !== "_nullable")
    .sort();
  const want = wantKeys.join(",");
  if (have !== want) problems.push(`${path}: keys are [${have}], contract says [${want}]`);
  for (const key of wantKeys) {
    if (key in value) check((value as Record<string, unknown>)[key], shape[key] as Spec, `${path}.${key}`, problems);
  }
}

/** Throws with every deviation from the contract, including the invariants its comments state. */
export function assertBoard(value: unknown): asserts value is Board {
  const problems: string[] = [];
  check(value, BOARD, "board", problems);
  if (problems.length === 0) {
    const b = value as Board;
    const sum = (t: Board["totals"]["tokens"]) => t.input + t.cacheRead + t.cacheWrite + t.output;
    const tokenSets: [string, Board["totals"]["tokens"]][] = [
      ["totals", b.totals.tokens],
      ...b.people.map((p) => [`person ${p.id}`, p.tokens] as [string, Board["totals"]["tokens"]]),
      ...b.models.map((m) => [`model ${m.model}`, m.tokens] as [string, Board["totals"]["tokens"]]),
    ];
    for (const [where, t] of tokenSets) {
      if (t.total !== sum(t)) problems.push(`${where}: total ${t.total} is not the sum of its parts ${sum(t)}`);
      if (t.reasoning > t.output) problems.push(`${where}: reasoning exceeds output`);
    }
    for (const pool of b.pools) {
      if (pool.accountRemainingPct.length !== pool.accounts)
        problems.push(`${pool.provider}: account quota count mismatch`);
      if (pool.accountResetAt.length !== pool.accounts) problems.push(`${pool.provider}: account reset count mismatch`);
      if (pool.accountFiveHour.length !== (pool.provider === "antigravity" ? pool.accounts : 0)) {
        problems.push(`${pool.provider}: five-hour quota count mismatch`);
      }
      if (pool.accountRemainingPct.some((pct) => pct < 0 || pct > 100))
        problems.push(`${pool.provider}: invalid account quota`);
    }
    const assigned = b.people.filter((p) => !p.unassigned);
    b.people.forEach((p, i) => {
      // Assigned people first, ranked 1..n by tokens; unassigned rows last and unranked.
      if (p.unassigned) {
        if (i < assigned.length) problems.push(`person ${p.id}: unassigned row before an assigned one`);
        if (p.rank !== 0) problems.push(`person ${p.id}: unassigned but ranked ${p.rank}`);
        if (p.previousRank !== null) problems.push(`person ${p.id}: unassigned but has a previous rank`);
      } else {
        if (p.rank !== i + 1) problems.push(`person ${p.id}: rank ${p.rank} at position ${i}`);
        if (i > 0 && p.tokens.total > b.people[i - 1]!.tokens.total)
          problems.push(`people are not sorted by tokens at ${p.id}`);
        if (p.previousRank !== null && (p.previousRank < 1 || p.previousRank > assigned.length)) {
          problems.push(`person ${p.id}: previous rank ${p.previousRank} is not a rank among assigned people`);
        }
      }
      if (b.range === "all" && p.previousRank !== null) problems.push(`person ${p.id}: previous rank in range all`);
      if (p.tokens.total === 0 && p.costUsd !== 0) problems.push(`person ${p.id}: no tokens but cost ${p.costUsd}`);
      if (p.spark.length !== b.timeline.buckets.length)
        problems.push(`person ${p.id}: spark is not aligned with the buckets`);
      if (p.costSpark.length !== b.timeline.buckets.length)
        problems.push(`person ${p.id}: costSpark is not aligned with the buckets`);
      if (p.costSpark.some((v) => v < 0)) problems.push(`person ${p.id}: negative costSpark value`);
      if (JSON.stringify(b.timeline.series[p.id]) !== JSON.stringify(p.spark))
        problems.push(`person ${p.id}: series differs from spark`);
      if (p.failedRequests > p.requests) problems.push(`person ${p.id}: more failures than requests`);
      if (p.unassigned !== (p.id === "shared")) problems.push(`person ${p.id}: unassigned flag`);
    });
    const previous = assigned.map((p) => p.previousRank).filter((r): r is number => r !== null);
    if (new Set(previous).size !== previous.length) problems.push("two people share a previous rank");
    if (b.totals.people !== assigned.filter((p) => p.requests > 0).length)
      problems.push("totals.people is not the assigned people with requests");
    if (b.totals.tokens.total === 0 && b.totals.costUsd !== 0) problems.push("totals: no tokens but a cost");
    // Every person id used anywhere resolves in people.
    const known = new Set(b.people.map((p) => p.id));
    const used = [
      ...b.recent.map((e) => e.personId),
      ...b.records.map((r) => r.personId),
      ...b.models.map((m) => m.topPersonId),
      ...b.awards.flatMap((a) => [a.winnerId, a.runnerUpId]),
      ...b.monthlySpend.flatMap((m) => m.people.map((p) => p.personId)),
    ];
    for (const id of used)
      if (id !== null && !known.has(id)) problems.push(`person id ${id} is used but not listed in people`);
    for (let i = 1; i < b.monthlySpend.length; i++) {
      if (b.monthlySpend[i]!.month >= b.monthlySpend[i - 1]!.month) {
        problems.push("monthlySpend is not sorted newest month first");
      }
    }
    if (Object.keys(b.timeline.series).length !== b.people.length)
      problems.push("timeline.series has other ids than people");
    b.models.forEach((m, i) => {
      if (i > 0 && m.tokens.total > b.models[i - 1]!.tokens.total)
        problems.push(`models are not sorted by tokens at ${m.model}`);
      if (!m.priced && m.costUsd !== null) problems.push(`model ${m.model}: unpriced but has a cost`);
    });
    if ([...b.timeline.buckets].sort().join() !== b.timeline.buckets.join())
      problems.push("buckets are not oldest first");
    if (b.timeline.unit !== (b.range === "today" ? "hour" : "day"))
      problems.push("timeline unit does not match the range");
    if ((b.rangeStart === null) !== (b.range === "all")) problems.push("rangeStart must be null exactly for range all");
    if (b.recent.length > 30) problems.push("more than 30 recent events");
    if (
      [...b.recent]
        .sort((x, y) => y.at.localeCompare(x.at))
        .map((e) => e.at)
        .join() !== b.recent.map((e) => e.at).join()
    ) {
      problems.push("recent is not newest first");
    }
    const ids = new Set(b.people.map((p) => p.id));
    for (const a of b.awards) {
      if (a.winnerId === "shared" || a.runnerUpId === "shared") problems.push(`award ${a.id}: the shared key won`);
      if ((a.winnerId === null) !== (a.value === null)) problems.push(`award ${a.id}: winner and value disagree`);
      if (a.winnerId !== null && !ids.has(a.winnerId)) problems.push(`award ${a.id}: winner is not on the board`);
      if (a.winnerId === null && a.runnerUpId !== null) problems.push(`award ${a.id}: runner-up without winner`);
    }
    if (b.awards.length < 10) problems.push(`only ${b.awards.length} awards`);
  }
  if (problems.length > 0) throw new Error(`board does not match the contract:\n  ${problems.join("\n  ")}`);
}

export function assertPersonDetail(value: unknown): asserts value is PersonDetail {
  const problems: string[] = [];
  check(value, PERSON_DETAIL, "personDetail", problems);
  if (problems.length === 0) {
    const d = value as PersonDetail;
    const sum = (t: PersonDetail["summary"]["tokens"]) => t.input + t.cacheRead + t.cacheWrite + t.output;
    const tokenSets: [string, PersonDetail["summary"]["tokens"]][] = [
      ["summary", d.summary.tokens],
      ...d.months.map((m) => [`month ${m.month}`, m.tokens] as [string, PersonDetail["summary"]["tokens"]]),
      ...d.daily.map((x) => [`day ${x.day}`, x.tokens] as [string, PersonDetail["summary"]["tokens"]]),
      ...d.models.map((m) => [`model ${m.model}`, m.tokens] as [string, PersonDetail["summary"]["tokens"]]),
      ...d.byProvider.map((p) => [`provider ${p.provider}`, p.tokens] as [string, PersonDetail["summary"]["tokens"]]),
    ];
    for (const [where, t] of tokenSets) {
      if (t.total !== sum(t)) problems.push(`${where}: total ${t.total} is not the sum of its parts ${sum(t)}`);
      if (t.reasoning > t.output) problems.push(`${where}: reasoning exceeds output`);
    }
    for (let i = 1; i < d.months.length; i++) {
      if (d.months[i]!.month >= d.months[i - 1]!.month) problems.push("months is not sorted newest first");
    }
    for (let i = 1; i < d.daily.length; i++) {
      if (d.daily[i]!.day <= d.daily[i - 1]!.day) problems.push("daily is not sorted oldest first");
    }
    if (d.summary.failedRequests > d.summary.requests) problems.push("summary: failedRequests > requests");
    if (d.summary.requests === 0 && d.summary.tokens.total === 0 && d.summary.costUsd !== 0) {
      problems.push("summary: no activity but has cost");
    }
    if (d.recent.length > 30) problems.push("more than 30 recent events");
    for (const m of d.models) {
      if (!m.priced && m.costUsd !== null) problems.push(`model ${m.model}: unpriced but has cost`);
    }
  }
  if (problems.length > 0) throw new Error(`personDetail does not match the contract:\n  ${problems.join("\n  ")}`);
}
