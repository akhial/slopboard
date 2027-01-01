// The contract between the server (src/server) and the leaderboard UI (src/web).
// Both sides import these types. Change them only together.

/** Time window the board covers. "today" and "week" follow the board timezone. */
export type RangeKey = "today" | "7d" | "30d" | "all";

/** Whether `costUsd` reflects real subscription quota spend or public API list rates. */
export type CostMode = "subscription" | "list";

export interface TokenCounts {
  /** Input tokens that were not served from the prompt cache. */
  input: number;
  /** Input tokens read from the prompt cache. */
  cacheRead: number;
  /** Input tokens written to the prompt cache. */
  cacheWrite: number;
  /** Output tokens, reasoning included. */
  output: number;
  /** The part of `output` that was reasoning. 0 when the provider does not report it. */
  reasoning: number;
  /** input + cacheRead + cacheWrite + output. */
  total: number;
}

export interface PersonRow {
  /** Stable slug, safe for URLs and DOM ids. The shared key is "shared". */
  id: string;
  name: string;
  /** True for traffic on a key that belongs to no one (the old shared key, unknown keys). */
  unassigned: boolean;
  /**
   * 1-based rank by total tokens in this range, counted among assigned people only.
   * 0 for unassigned rows, which are never ranked.
   */
  rank: number;
  /**
   * Rank among assigned people in the preceding window of the same length. Null when the
   * person had no tokens then, when range is "all", and for unassigned rows.
   */
  previousRank: number | null;
  requests: number;
  failedRequests: number;
  tokens: TokenCounts;
  /**
   * Primary cost in USD: real subscription quota spend when `Board.costMode === "subscription"`,
   * or public API list value when `"list"`. 0 when there was no activity.
   * Null only when there were tokens and none of them could be priced.
   */
  costUsd: number | null;
  /** What these tokens would cost at public API list prices, in USD. */
  listCostUsd: number | null;
  /** Distinct top-level threads (a thread is a root session plus its subagents). */
  threads: number;
  /** Distinct subagent sessions spawned. */
  subagents: number;
  /** Share of total tokens spent inside subagents, 0..1. */
  subagentTokenShare: number;
  /** cacheRead / (input + cacheRead + cacheWrite), 0..1. */
  cacheHitRate: number;
  /** Model with the most tokens, as a display name, or null. */
  topModel: string | null;
  /** Days with at least one request in this range. */
  activeDays: number;
  /** Consecutive active days ending today (board timezone), over all time. */
  streakDays: number;
  /** Hour of day (0-23, board timezone) with the most tokens, or null. */
  peakHour: number | null;
  lastSeenAt: string | null;
  /** Total tokens per timeline bucket, aligned with Board.timeline.buckets. */
  spark: number[];
  /** Primary cost in USD per timeline bucket, aligned with Board.timeline.buckets (0 for empty or unpriced buckets). */
  costSpark: number[];
}

export type CodexSpeed = "standard" | "fast" | "ultrafast" | "flex" | "auto" | "other" | "unknown";

/** Successful Codex turns grouped by the speed the proxy forwarded. */
export interface SpeedUsage {
  speed: CodexSpeed;
  requests: number;
  tokens: number;
  firstTokenMs: number;
  timedRequests: number;
}

export interface ModelRow {
  /** Model id as requested by clients. */
  model: string;
  displayName: string;
  provider: string;
  requests: number;
  tokens: TokenCounts;
  /** Weighted token proxy: input + 0.1*cacheRead + 1.25*cacheWrite + 5*output. */
  effectiveTokens: number;
  costUsd: number | null;
  listCostUsd: number | null;
  /** API list USD per $1 of real subscription spend (paired events only), or null. */
  subsidyMultiplier: number | null;
  /**
   * 1x baseline subsidization without temporary usage-multiplier promotions
   * (`sum(api / usage_multiplier) / sum(sub)` over paired events), or null
   * when no paired events had an active promo usage multiplier.
   */
  baseSubsidyMultiplier: number | null;
  /** False when no price is known under the active cost mode, so costUsd is null. */
  priced: boolean;
  /** Person id with the most tokens on this model, or null. */
  topPersonId: string | null;
  codexSpeeds: SpeedUsage[];
}

export interface ProviderEconomics {
  /** Lowercase provider slug, e.g. "claude", "antigravity", "codex". */
  provider: string;
  requests: number;
  threads: number;
  /** Threads with at least 5 non-failed requests (filters out 1-shot pings). */
  substantialThreads: number;
  tokens: TokenCounts;
  /** Weighted token proxy: input + 0.1*cacheRead + 1.25*cacheWrite + 5*output. */
  effectiveTokens: number;
  /** Real subscription spend in USD, or null when no events had subscription cost. */
  subCostUsd: number | null;
  /** Public API list value in USD, or null when no events had a public list price. */
  listCostUsd: number | null;
  /** Sum of weekly quota burned across this provider's accounts. */
  quotaWeeks: number;
  /**
   * Subsidization multiplier: API list USD per $1 of real subscription spend,
   * measured strictly over events priced in both modes (includes active promos).
   * Null if unavailable.
   */
  subsidyMultiplier: number | null;
  /**
   * 1x baseline subsidization without temporary usage-multiplier promotions,
   * or null when no paired events had an active promo usage multiplier.
   */
  baseSubsidyMultiplier: number | null;
  /** Public API list USD delivered per 100% weekly quota (paired events only, includes active promos). */
  apiUsdPerQuotaWeek: number | null;
  /**
   * 1x baseline API list USD per 100% weekly quota without promo usage multipliers,
   * or null when no paired quota events had an active promo usage multiplier.
   */
  baseApiUsdPerQuotaWeek: number | null;
  /** Real subscription USD per 1M effective tokens (null if no sub spend). */
  subUsdPerMillionEffTokens: number | null;
  /** Output tokens delivered per $1 of real subscription spend (null if no sub spend). */
  outputTokensPerSubDollar: number | null;
  /** Median real subscription USD per substantial thread (>=5 non-failed reqs). */
  medianThreadSubCostUsd: number | null;
  /** Mean real subscription USD per substantial thread (>=5 non-failed reqs). */
  avgThreadSubCostUsd: number | null;
  /** cacheRead / (input + cacheRead + cacheWrite), 0..1. */
  cacheHitRate: number;
}

export interface Timeline {
  /** "hour" for today, "day" otherwise. */
  unit: "hour" | "day";
  /** ISO start of each bucket, oldest first. */
  buckets: string[];
  /** Total tokens per bucket for each person id (same ids as Board.people). */
  series: Record<string, number[]>;
}

export interface HeatCell {
  /** 0 = Monday ... 6 = Sunday, board timezone. */
  weekday: number;
  /** 0-23, board timezone. */
  hour: number;
  tokens: number;
  requests: number;
}

/** A funny superlative with one winner. Server decides the list and the wording. */
export interface Award {
  id: string;
  title: string;
  /** One emoji. */
  emoji: string;
  /** One short sentence saying what earns it. */
  blurb: string;
  /** Person id, or null when nobody qualifies in this range. */
  winnerId: string | null;
  /** Already formatted for display, e.g. "41.2M tokens", "03:14 average", "87%". */
  value: string | null;
  runnerUpId: string | null;
}

/** A single record-setting thing (one thread, one request, one hour), not a per-person total. */
export interface RecordCard {
  id: string;
  title: string;
  emoji: string;
  /** Already formatted headline number. */
  value: string;
  /** Already formatted supporting line, e.g. "claude-fable-5-2 · 214 requests · Tue 02:10". */
  detail: string;
  personId: string | null;
  at: string | null;
}

export interface LiveEvent {
  at: string;
  personId: string;
  /** Model id as requested by the client. */
  model: string;
  /** Display name of that model. */
  modelName: string;
  /** Speed the proxy forwarded on this attempt. Null outside Codex. */
  codex: { speed: CodexSpeed } | null;
  totalTokens: number;
  costUsd: number | null;
  subagent: boolean;
  failed: boolean;
}

export interface BoardTotals {
  requests: number;
  failedRequests: number;
  tokens: TokenCounts;
  costUsd: number | null;
  listCostUsd: number | null;
  threads: number;
  subagents: number;
  /** Assigned people with at least one request in this range. */
  people: number;
  /** Tokens per minute over the last 10 minutes, regardless of range. */
  tokensPerMinuteNow: number;
}

export interface PoolPoint {
  /** ISO timestamp. */
  at: string;
  /** Pool percent available at this instant (0..capacity). */
  remaining: number;
}

/** Active temporary provider usage-multiplier promotion (e.g. 2x holiday promo). */
export interface ActiveUsageMultiplier {
  multiplier: number;
  startsAt: string;
  endsAt: string | null;
  note: string | null;
}

/** Formats a usage multiplier factor for labels, e.g. 2 -> "2×", 1.5 -> "1.5×". */
export function formatUsageMultiplier(multiplier: number): string {
  return `${Number.isInteger(multiplier) ? multiplier : multiplier.toFixed(1)}×`;
}

/** Live weekly quota pool summary for one provider (no account identifiers). */
export interface PoolStatus {
  /** Provider id, e.g. "claude", "codex", "antigravity". */
  provider: string;
  /** Active temporary usage multiplier promo for this provider right now, or null at 1x. */
  usageMultiplier: ActiveUsageMultiplier | null;
  /** Active accounts contributing to this pool. */
  accounts: number;
  /** Available weekly quota per active account (0..100), before plan weighting. */
  accountRemainingPct: number[];
  /** Next weekly reset in accountRemainingPct order, or null if unscheduled. */
  accountResetAt: (string | null)[];
  /** Antigravity only, in weekly account order. Missing observations have null values. */
  accountFiveHour: { remainingPct: number | null; resetAt: string | null }[];
  /** Pool percent currently available (weighted by plan tier; max tier = 100%). */
  remaining: number;
  /** Full pool capacity in pool-percent units (e.g. 560 for 5x Max20 + 1x Max5 + 1x Pro). */
  capacity: number;
  /** Pool percent burned per hour over the last 1 hour, or null if history is too short. */
  burnPerHour: number | null;
  /** Next scheduled pool refill timestamp (ISO), or null if unknown. */
  nextResetAt: string | null;
  /** Pool percent returned at the next refill, or null. */
  nextResetAmount: number | null;
  /** Projected timestamp (ISO) when the pool runs empty at current burn rate, or null if not within 8 days. */
  emptyAt: string | null;
  /** Compact recorded pool-available trajectory over the last 6 days, oldest first. */
  recorded: PoolPoint[];
  /** Compact projected pool-available trajectory over the next 8 days, starting at now. */
  projected: PoolPoint[];
}

/** Tight-runway window where normal burn won't drain quota before cutoff ("required token burn"). */
export interface BurnSprintAlert {
  provider: string;
  /** Upstream account label, or pool scope label (e.g. "All 6 accounts") for promo-end sprints. */
  account: string;
  kind: "expiry-cliff" | "reset-overflow" | "promo-end";
  /** Active usage multiplier dropping at `endAt` (e.g. 2 for a 2× promo), or null for non-promo sprints. */
  promoMultiplier: number | null;
  severity: "high" | "medium";
  /** ISO start timestamp of the sprint window (max(now, lastReset)). */
  startAt: string;
  /** ISO cutoff timestamp (subscription expiry, weekly reset, or promo end). */
  endAt: string;
  /** True when the sprint window is active right now (`startAt <= now < endAt`). */
  activeNow: boolean;
  /** Weekly quota percentage to burn during this window (0..100 per account; may exceed 100 for pool-wide promo sprints). */
  quotaPct: number;
  /** Remaining runway in hours. */
  runwayHours: number;
  /** Required average burn rate (% of one weekly quota per hour) to finish 100%. */
  requiredPctPerHour: number;
  /**
   * Normal burn rate (% per hour) behind the normal/at-risk split: the pool's last-hour
   * burn while the sprint is active, else the 21-day average.
   */
  normalPctPerHour: number;
  /** Required rate / normal rate (e.g. 1.5 means 1.5x normal pace); 0 when nothing burned last hour. */
  paceMultiplier: number;
  /** Extra quota % above normal burn needed via backlog work. */
  backlogPct: number;
  /** Estimated total tokens needed to finish the window (null when unavailable). */
  requiredTokens: number | null;
  /** Estimated tokens/hour required during the window (null when unavailable). */
  requiredTokensPerHour: number | null;
  /** Estimated extra backlog tokens above normal burn (null when unavailable). */
  backlogTokens: number | null;
  /** Approximate USD value of the burnable quota at risk. */
  atRiskUsd: number;
  /** Max sustainable burn rate (% of weekly quota per hour) imposed by 5h limits (null when not 5h-limited). */
  sessionCapPctPerHour: number | null;
  /** Max weekly quota % burnable before cutoff given 5h limits (null when not 5h-limited). */
  maxBurnablePct: number | null;
  /** Weekly quota % that cannot be burned before cutoff even at max 5h pace (0 when achievable). */
  lostPct: number;
  /** Estimated unburnable tokens due to 5h limits (null when unavailable or lostPct is 0). */
  lostTokens: number | null;
  /** Approximate USD value of quota guaranteed lost to 5h limits (0 when achievable). */
  lostUsd: number;
  /** Optional note when real Stripe renewal is later than Slopboard's 00:00Z cutoff. */
  cutoffHint: string | null;
}

/** Actionable subscription reminder for the operator ("what to do and when"). */
export interface SubscriptionReminder {
  /** Stable id for UI keying/dismissal, e.g. "claude:cancel:education.appdev@gmail.com:2026-12-15". */
  id: string;
  provider: string;
  account: string;
  action: "cancel" | "resubscribe" | "uncancel";
  /** "now" when actionable today, "soon" within 7 days, "upcoming" within 30 days. */
  urgency: "now" | "soon" | "upcoming";
  /** ISO UTC date ("YYYY-MM-DD") when the action should be taken. */
  dueDate: string;
  /** Short human-ready headline, e.g. "Cancel education.appdev@gmail.com". */
  title: string;
  /** Concise one-line explanation, e.g. "Ends 2027-01-15 · 5 resets ($40.03/reset)". */
  detail: string;
  /** Effective cycle end date ("YYYY-MM-DD"), when applicable. */
  endsDate: string | null;
  /** Expected weekly resets in this cycle (e.g. 5 or 9 for a 2-month Feb bridge). */
  resetCount: number | null;
  /** Expected $/weekly reset for this action. */
  costPerReset: number | null;
  /** Optional same-day clock hint, e.g. "before Mon 21:00Z". */
  timingHint: string | null;
}

/** One holder's account-equivalent allocation within a single provider pool. */
export interface HolderProviderAllocation {
  provider: string;
  /** Account-equivalent seats (1.0 = one top-tier subscription; 0.25 = quarter seat). */
  seats: number;
  /** Estimated monthly USD obligation (`seats * unitMonthlyCostUsd`). */
  monthlyCostUsd: number;
  /** Share of this provider's currently active pool (0..1), or null when the pool is empty. */
  poolShare: number | null;
  /** True when derived automatically as the pool's unallocated remainder. */
  isRemainder: boolean;
  /** Effective date ("YYYY-MM-DD") of the active explicit allocation, or null for remainder. */
  effectiveFrom: string | null;
}

/** Aggregated quota and monthly cost share for one holder. */
export interface HolderSummary {
  id: string;
  name: string;
  /** True for the single fallback holder (e.g. Wizuit) absorbing unallocated pool supply. */
  isRemainder: boolean;
  note: string | null;
  /** Total monthly USD share across included providers. */
  monthlyCostUsd: number;
  /** Total account-equivalent seats across included providers. */
  totalSeats: number;
  /** Non-zero provider allocations in canonical provider order. */
  providers: HolderProviderAllocation[];
}

/** Supply vs allocation reconciliation for one provider pool. */
export interface HolderPoolBalance {
  provider: string;
  /** Currently active account-equivalent seats across upstream subscriptions. */
  activeSeats: number;
  /** Account-equivalent seats continuing after pending cancellations expire. */
  continuingSeats: number;
  /** Total explicit seats assigned to non-remainder holders. */
  allocatedSeats: number;
  /** Unallocated seats absorbed by the remainder holder (or left unassigned if none). */
  remainderSeats: number;
  /** Positive deficit when allocatedSeats > activeSeats. */
  overAllocatedSeats: number;
  /** Earliest contiguous ISO date ("YYYY-MM-DD") this over-allocation started (up to `asOf`), or null when balanced. */
  overAllocatedSince: string | null;
  /** Positive deficit when allocatedSeats > continuingSeats (shrinking pool warning). */
  continuingDeficitSeats: number;
  /** Monthly USD per 1.0 account-equivalent seat in this pool. */
  unitMonthlyCostUsd: number;
  /** Total monthly USD across currently active subscriptions in this pool. */
  activeMonthlyCostUsd: number;
}

/** Dated allocation change or transfer event for auditability. */
export interface HolderChangeEvent {
  /** ISO date ("YYYY-MM-DD") the change took effect. */
  date: string;
  provider: string;
  holderId: string;
  holderName: string;
  previousSeats: number;
  seats: number;
  note: string | null;
}

/** One continuous seat-count period within a calendar month for a holder & provider. */
export interface HolderSeatSegment {
  /** Inclusive start ISO date ("YYYY-MM-DD") within the month. */
  startDate: string;
  /** Inclusive end ISO date ("YYYY-MM-DD") within the month. */
  endDate: string;
  /** Number of calendar days in this segment. */
  days: number;
  /** Account-equivalent seats held during this segment. */
  seats: number;
}

/** Prorated monthly billing breakdown for one holder on one provider. */
export interface HolderProviderBilling {
  provider: string;
  /** Whether the advance was recorded explicitly, including a zero advance. */
  advanceRecorded?: boolean;
  /** Seats held on the 1st of the month (pre-billed advance basis). */
  startSeats: number;
  /** Day-weighted average seats across the calendar month. */
  avgSeats: number;
  /** Seats on the final day of this month. */
  endSeats: number;
  /** Recorded advance for this month, or the first-day rate if unknown. */
  startCostUsd: number;
  /** Prorated monthly USD bill for the calendar month. */
  proratedCostUsd: number;
  /** Full-month rate on the final day of this month. */
  endCostUsd: number;
  /** Advance for seats effective on the first day of the next month. */
  nextAdvanceUsd: number;
  /** Advance-billing carry-over (`proratedCostUsd - startCostUsd`; negative = credit, positive = catch-up). */
  adjustmentUsd: number;
  /** Amount to bill on the 1st of the next month (`nextAdvanceUsd + adjustmentUsd`). */
  nextInvoiceUsd: number;
  /** Continuous positive-seat periods within the month. */
  segments: HolderSeatSegment[];
}

/** Prorated monthly billing total for one holder across included providers. */
export interface HolderMonthlyBillingEntry {
  holderId: string;
  holderName: string;
  isRemainder: boolean;
  /** Sum of day-weighted average seats across included providers. */
  avgTotalSeats: number;
  /** Recorded or estimated advances for this month across included providers. */
  startCostUsd: number;
  /** Total prorated USD bill for the calendar month. */
  proratedCostUsd: number;
  /** Full-month rate on the final day of this month. */
  endCostUsd: number;
  /** Advance for seats effective on the first day of the next month. */
  nextAdvanceUsd: number;
  /** Advance-billing carry-over (`proratedCostUsd - startCostUsd`; negative = credit, positive = catch-up). */
  adjustmentUsd: number;
  /** Exact amount to bill on the 1st of the next month (`nextAdvanceUsd + adjustmentUsd`). */
  nextInvoiceUsd: number;
  /** Per-provider prorated breakdown (canonical provider order). */
  providers: HolderProviderBilling[];
}

/** Day-by-day prorated billing summary for one calendar month ("YYYY-MM"). */
export interface HolderMonthlyBilling {
  /** Calendar month ("YYYY-MM"). */
  month: string;
  /** ISO date ("YYYY-MM-01") of the next invoice date (1st of the following month). */
  nextInvoiceDate: string;
  /** Calendar days in this month (28..31). */
  days: number;
  /** Calendar days in this month where any provider pool was over-allocated (fixed > active). */
  overAllocatedDays: number;
  /** Affected ISO dates in chronological order, including projected shortages. */
  overAllocatedDates: string[];
  /** Total prorated monthly USD across all holders. */
  totalProratedCostUsd: number;
  /** Total USD to bill on `nextInvoiceDate` across all holders. */
  totalNextInvoiceUsd: number;
  /** Per-holder prorated bills, sorted by nextInvoiceUsd desc then proratedCostUsd desc. */
  holders: HolderMonthlyBillingEntry[];
}

/** Quota holder allocations, pool balance, and recent swaps (filtered by `Board.providers`). */
export interface HolderOverview {
  /** ISO date ("YYYY-MM-DD") in the board timezone that this snapshot reflects. */
  asOf: string;
  /** Name of the remainder holder, or null when no remainder holder is configured. */
  remainderHolderName: string | null;
  /** Total active monthly USD across included provider pools. */
  totalMonthlyCostUsd: number;
  /** Total explicit + remainder monthly USD allocated across holders (can exceed supply when over-allocated). */
  allocatedMonthlyCostUsd: number;
  /** Per-provider supply vs allocation balance. */
  pools: HolderPoolBalance[];
  /** Per-holder breakdown, sorted by monthlyCostUsd desc. */
  holders: HolderSummary[];
  /** Recent allocation changes and swaps (newest first, at most 20). */
  recentChanges: HolderChangeEvent[];
}

export interface MonthlyPersonSpend {
  /** Person id, always present in Board.people. */
  personId: string;
  /** Primary cost in USD (real subscription spend when costMode === "subscription", else API list). 0 if no tokens, null if unpriced. */
  costUsd: number | null;
  /** Public API list value in USD, or null if unpriced. */
  listCostUsd: number | null;
  /** Total tokens in this month. */
  tokens: number;
  /** Requests in this month. */
  requests: number;
}

export interface MonthlySpendMonth {
  /** Calendar month in board timezone, "YYYY-MM" (e.g. "2026-12"). */
  month: string;
  /** Team total primary cost in USD for this month. */
  costUsd: number | null;
  /** Team total public API list value in USD for this month. */
  listCostUsd: number | null;
  /** Team total tokens in this month. */
  tokens: number;
  /** Team total requests in this month. */
  requests: number;
  /** Per-person breakdown for this month (only people with activity in this month), sorted by cost desc then tokens desc. */
  people: MonthlyPersonSpend[];
}

export interface PersonRef {
  id: string;
  name: string;
  unassigned: boolean;
}

export interface PersonMonthSummary {
  /** Calendar month in board timezone, "YYYY-MM". */
  month: string;
  requests: number;
  failedRequests: number;
  tokens: TokenCounts;
  costUsd: number | null;
  listCostUsd: number | null;
  quotaWeeks: number;
  threads: number;
  subagents: number;
  activeDays: number;
  /** Calendar days in this month (or elapsed days through today if this is the current month). */
  daysInPeriod: number;
  /** Primary cost per active day, or null when unpriced or zero active days. */
  avgDailyCostUsd: number | null;
  /** Total tokens per active day. */
  avgDailyTokens: number;
}

export interface PersonDayPoint {
  /** Local date in board timezone, "YYYY-MM-DD". */
  day: string;
  /** ISO start of that local day. */
  at: string;
  requests: number;
  failedRequests: number;
  tokens: TokenCounts;
  costUsd: number | null;
  listCostUsd: number | null;
  threads: number;
  subagents: number;
}

export interface PersonModelRow {
  model: string;
  codexSpeeds: SpeedUsage[];
  displayName: string;
  provider: string;
  requests: number;
  failedRequests: number;
  tokens: TokenCounts;
  effectiveTokens: number;
  costUsd: number | null;
  listCostUsd: number | null;
  quotaWeeks: number;
  subsidyMultiplier: number | null;
  /** 1x baseline subsidization without promo usage multipliers, or null when none applied. */
  baseSubsidyMultiplier: number | null;
  priced: boolean;
  /** Share of this person's total tokens in the selected period, 0..1. */
  tokenShare: number;
  /** Share of this person's primary cost in the selected period, 0..1, or null when cost is unavailable. */
  costShare: number | null;
}

export interface PersonProviderRow {
  provider: string;
  requests: number;
  tokens: TokenCounts;
  costUsd: number | null;
  listCostUsd: number | null;
  quotaWeeks: number;
  subsidyMultiplier: number | null;
  /** 1x baseline subsidization without promo usage multipliers, or null when none applied. */
  baseSubsidyMultiplier: number | null;
}

export interface PersonSummary {
  requests: number;
  failedRequests: number;
  tokens: TokenCounts;
  costUsd: number | null;
  listCostUsd: number | null;
  quotaWeeks: number;
  subsidyMultiplier: number | null;
  /** 1x baseline subsidization without promo usage multipliers, or null when none applied. */
  baseSubsidyMultiplier: number | null;
  threads: number;
  subagents: number;
  subagentTokenShare: number;
  cacheHitRate: number;
  activeDays: number;
  daysInPeriod: number;
  avgDailyCostUsd: number | null;
  avgDailyTokens: number;
  peakHour: number | null;
  /** Team total primary cost in the same period, for "% of team spend". */
  teamCostUsd: number | null;
  /** Team total tokens in the same period, for "% of team tokens". */
  teamTokens: number;
}

export interface PersonDetail {
  generatedAt: string;
  timezone: string;
  costMode: CostMode;
  providers: string[] | null;
  availableProviders: string[];
  /** Selected calendar month ("YYYY-MM") or "all". */
  month: string;
  /** All recorded calendar months ("YYYY-MM") across the store (newest first). */
  availableMonths: string[];
  collectorLagSeconds: number | null;
  person: PersonRef & {
    firstSeenAt: string | null;
    lastSeenAt: string | null;
    streakDays: number;
  };
  /** All registered people (plus "shared" if it has ever had traffic), for switching between user pages. */
  people: PersonRef[];
  summary: PersonSummary;
  /** Per-month history for this person across all recorded months (newest first). */
  months: PersonMonthSummary[];
  /** Daily breakdown for the selected period, oldest first. */
  daily: PersonDayPoint[];
  /** Per-model breakdown for the selected period, sorted by cost desc then tokens desc. */
  models: PersonModelRow[];
  /** Per-provider breakdown for the selected period, sorted by cost desc then tokens desc. */
  byProvider: PersonProviderRow[];
  /** Weekday x hour heatmap for this person in the selected period. */
  heatmap: HeatCell[];
  /** Newest first, at most 30, in the selected period. */
  recent: LiveEvent[];
}

export interface Board {
  generatedAt: string;
  range: RangeKey;
  /** ISO start of the window, null for "all". */
  rangeStart: string | null;
  /** IANA timezone used for days, hours and "today". */
  timezone: string;
  /** Whether `costUsd` is real subscription spend or public API list price. */
  costMode: CostMode;
  /** Active provider filter (sorted lowercase), or null when all providers are included. */
  providers: string[] | null;
  /** Every provider ever seen in the store, in display order. */
  availableProviders: string[];
  /** Live weekly quota pools (filtered by `providers` when active). Empty when no quota history exists. */
  pools: PoolStatus[];
  /** Upcoming or active tight-runway burn sprints ("required token burn" backlog alerts), soonest first. */
  burnSprints: BurnSprintAlert[];
  /** Actionable subscription reminders (cancel / resubscribe / uncancel) over the next 30 days, soonest first. */
  reminders: SubscriptionReminder[];
  /** Quota holder allocations & pool balance (filtered by `providers`), or null when no holders are configured. */
  holders: HolderOverview | null;
  /** Newest event stored, null when the store is empty. */
  lastEventAt: string | null;
  /**
   * Seconds since the collector last pulled from the proxy successfully, null if never.
   * The collector polls every few seconds, so over 60 means it is behind and over 300 means stale.
   */
  collectorLagSeconds: number | null;
  totals: BoardTotals;
  /**
   * Every registered person, plus the unassigned "shared" row once it has ever had traffic,
   * so every person id used anywhere in this document resolves here. Rows can have zero
   * activity in this range. Assigned people come first in rank order, unassigned rows last.
   */
  people: PersonRow[];
  /** Sorted by total tokens, largest first. */
  models: ModelRow[];
  /** Per-provider subscription value & bang-for-buck breakdown in this range. */
  providerEconomics: ProviderEconomics[];
  /** Per-user spend per calendar month across all recorded months (newest first), regardless of range. */
  monthlySpend: MonthlySpendMonth[];
  timeline: Timeline;
  /** Always the last 28 days, regardless of range. Cells with no traffic are omitted. */
  heatmap: HeatCell[];
  awards: Award[];
  records: RecordCard[];
  /** Newest first, at most 30. */
  recent: LiveEvent[];
}

/** GET /api/board?range=<RangeKey>[&providers=claude,codex] -> Board */
export const BOARD_PATH = "/api/board";

/** GET /api/people/<personId>[?month=YYYY-MM|all][&providers=claude,codex] -> PersonDetail */
export const PERSON_PATH = "/api/people";

/** GET /api/health -> Health */
export interface Health {
  ok: boolean;
  db: boolean;
  collectorLagSeconds: number | null;
  events: number;
}

/** POST /api/sql { "sql": "select ..." } -> SqlResult. Runs as the read-only role. */
export interface SqlResult {
  columns: string[];
  rows: unknown[][];
  rowCount: number;
  truncated: boolean;
  elapsedMs: number;
}

export interface ApiError {
  error: string;
}

// ---------------------------------------------------------------- admin API

export const ADMIN_PATH = "/api/admin";

/**
 * Whether a provider lets a pending cancellation be undone. Google One
 * (Antigravity) does not: once cancelled, the account runs to the end of its
 * paid cycle. A lapsed account can still be resubscribed.
 */
export function canUncancel(provider: string): boolean {
  return provider.trim().toLowerCase() !== "antigravity";
}

/**
 * Whether a provider starts a fresh 7-day weekly quota reset cadence from the
 * moment you resubscribe (first prompt) rather than preserving a fixed
 * account-level weekly reset phase across lapses. Antigravity (Google One)
 * resets on resubscribe; Claude keeps a fixed weekly reset phase.
 */
export function resetsOnResubscribe(provider: string): boolean {
  return provider.trim().toLowerCase() === "antigravity";
}

export interface RotationBudget {
  monthlyUsd: number;
  maxGapDays: number;
  /** UTC activation day, preserved by the server across edits. */
  startsOn?: string;
}

export interface AdminTargetRange {
  min: number;
  max: number;
  /** Only buy one-month terms with five usable weekly resets. */
  budget?: RotationBudget;
}

export interface RotationBudgetEstimate {
  availableUsd: number;
  plannedUsd: number;
  days: number;
  overlapDays: number;
  shortfallDays: number;
  longestGapDays: number;
  firstBreach: string | null;
}

export type AdminTargetMap = Record<string, AdminTargetRange>;

export interface SlotProvisioningAdvice {
  /** Minimum total slots (active + lapsed) to avoid forced $50 4-reset renewals. */
  minSlots: number;
  /** Knee of the 1-year simulation curve (~$40.70–$41.10/reset); diminishing returns beyond this. */
  idealSlots: number;
  /** True when min === max, which prevents pre-activating a replacement before expiry. */
  needsOverlapBand: boolean;
}

/**
 * Empirically derived total slot counts (active + lapsed) needed to sustain
 * 5-reset rotation for a target active range across a full year (including
 * 28-day February months and weekday-phase alignment):
 *   - 35-day active/pause loop (~85–87% duty cycle) + weekday-phase spares.
 *   - Single-value targets (min === max) need a +1 overlap band so a lapsed slot
 *     can pre-activate on its 5-reset anchor day before an expiring slot drops off.
 */
export function recommendedSlotsForTarget(min: number, max: number): SlotProvisioningAdvice | null {
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min) return null;
  const needsOverlapBand = min === max;
  const bandMax = needsOverlapBand ? min + 1 : max;
  const minSlots = bandMax <= 3 ? bandMax : Math.ceil(bandMax * 1.2);
  const idealSlots = bandMax <= 3 ? bandMax + 1 : Math.max(minSlots, Math.ceil(bandMax * 1.36));
  return { minSlots, idealSlots, needsOverlapBand };
}

export interface AdminSession {
  /** False when ADMIN_PASSWORD is not configured on the server. */
  configured: boolean;
  authenticated: boolean;
  /** ISO expiry timestamp of the current session cookie, or null when unauthenticated. */
  expiresAt: string | null;
}

export interface AdminTargetsState {
  effective: AdminTargetMap;
  source: "db" | "env" | "none";
  envFallback: AdminTargetMap | null;
  /** Known providers in display order (e.g. claude, codex, antigravity). */
  providers: string[];
}

export const PAYMENT_CARD_BRANDS = ["grey", "wise"] as const;
export type PaymentCardBrand = (typeof PAYMENT_CARD_BRANDS)[number];

export interface AdminPaymentCard {
  id: string;
  brand: PaymentCardBrand;
  last4: string | null;
  label: string | null;
  createdAt: string;
}

export interface AdminCardCharge {
  provider: string;
  source: string;
  paymentCardId: string | null;
  amountUsd: number;
  date: string;
  kind: "renewal" | "resubscribe";
}

export interface AdminCardForecast {
  budgets?: Record<string, RotationBudgetEstimate>;
  months: { month: string; charges: AdminCardCharge[] }[];
  shortfalls: { provider: string; min: number; projected: number }[];
}

export interface AdminSubscription {
  provider: string;
  source: string;
  plan: string | null;
  configured: boolean;
  /** Current paid period, as a UTC calendar date. */
  startsOn?: string | null;
  startInferred?: boolean;
  pastPeriods?: { startsOn: string; endsOn: string }[];
  cancelledAt: string | null;
  endsAt: string | null;
  monthlyCostUsd: number | null;
  billingDay: number | null;
  billingDayInferred: boolean;
  note: string | null;
  paymentCardId: string | null;
  currentCycle: {
    startDate: string;
    endDate: string;
    resets: number;
    costPerReset: number | null;
  } | null;
  events: number;
  quotaWeeks: number;
  subCostUsd: number | null;
  apiCostUsd: number | null;
}

export interface AdminPerson {
  id: string;
  name: string;
  keyCount: number;
  activeKeyCount: number;
  events: number;
  lastSeenAt: string | null;
}

export interface AdminKey {
  keyHash: string;
  personId: string | null;
  personName: string | null;
  label: string | null;
  createdAt: string | null;
  status: "active" | "revoked" | "missing" | "unassigned" | "unknown";
  events: number;
  lastSeenAt: string | null;
}

export interface AdminHoldersState {
  overview: HolderOverview | null;
  monthlyBilling: HolderMonthlyBilling[];
  history: HolderChangeEvent[];
  providers: string[];
  today: string;
}

export interface AdminState {
  timezone: string;
  proxyConfigured: boolean;
  proxyError: string | null;
  targets: AdminTargetsState;
  subscriptions: AdminSubscription[];
  paymentCards: AdminPaymentCard[];
  cardForecast: AdminCardForecast | null;
  holders: AdminHoldersState;
  people: AdminPerson[];
  keys: AdminKey[];
}

export interface AdminCancelSubscriptionResult {
  ok: true;
  provider: string;
  source: string;
  cancelledAt: string | null;
  endsAt: string | null;
  proxySynced: boolean;
  proxyError: string | null;
}

export interface AdminSyncSubscriptionsResult {
  ok: true;
  synced: boolean;
  accounts: number;
  samplesStored: number;
  eventsUpdated: number;
  endDatesUpdated: number;
  errors: string[];
}

export interface AdminAddKeyResult {
  ok: true;
  person: { id: string; name: string };
  /** Plaintext key returned once; never stored by Slopboard. */
  key: string;
  keyHash: string;
  proxyKeysBefore: number;
  proxyKeysAfter: number;
}

export interface AdminRevokeKeyResult {
  ok: true;
  removedFromProxy: number;
  markedRevoked: number;
  proxyKeysAfter: number;
}
