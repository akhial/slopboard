#!/usr/bin/env bun
// Admin CLI: people, their API keys, and prices.
//
//   bun run src/server/cli.ts keys add <name>
//   docker compose -f deploy/compose.yaml exec app bun run src/server/cli.ts keys list

import { loadEffectiveSubscriptionTargets, validateSubscriptionTargets } from "./admin.ts";
import { loadConfig } from "./config.ts";
import { connect, type Db, migrate } from "./db.ts";
import {
  addHolder,
  buildHolderMonthReport,
  buildHolderOverview,
  deleteHolder,
  listHolderHistory,
  renameHolder,
  setHolderAdvance,
  setHolderAllocation,
  setRemainderHolder,
  todayInTz,
  transferHolderAllocation,
} from "./holders.ts";
import {
  addKey,
  assignKey,
  dropProxyKey,
  listKeys,
  OrphanedKeyError,
  proxyKeysByHash,
  renamePerson,
  revocableKeys,
  revokeKeys,
  UsageError,
} from "./keys.ts";
import { refreshPrices } from "./prices.ts";
import { ProxyClient, ProxyError } from "./proxy.ts";
import {
  type AccountRecommendation,
  buildSubscriptionPlans,
  type ProviderPlan,
  parseTargetRange,
  type TargetRange,
} from "./subscription-plan.ts";
import {
  deleteSubscription,
  listSubscriptions,
  recomputeSubscriptionCosts,
  setSubscriptionCancelled,
  syncQuotaHistory,
  syncSubscriptionEndDatesToProxy,
  upsertSubscription,
} from "./subscriptions.ts";

const USAGE = `slopboard admin

  keys add <name>            Create a key for <name>, register it with the proxy, print it once.
                             --first-key is needed when the proxy has no keys yet: a proxy
                             without keys accepts everyone, and the first key ends that.
  keys list                  Show every key by hash: owner, status, usage.
  keys revoke <name>         Remove all of <name>'s keys from the proxy. Past usage stays theirs.
                             Shows the keys and stops, unless given --yes.
  keys drop <hash>           Remove one key from the proxy by the start of its SHA-256
                             (as shown by keys list), whoever owns it. Needs --yes.
  keys assign <name>         Label an existing key as <name>'s. The key is read from
                             standard input, never from the command line.
  people list                Show everyone.
  people rename <name> <new> Change a display name. The id stays the same.
  prices refresh             Download LiteLLM's price list now.
  prices status              Show each model seen and where its price comes from.
  prices alias <model> <id>  Price <model> like LiteLLM's <id>.
  prices unset <model>       Remove a manual alias or price.
  subscriptions list         Show every upstream subscription account, cycle rate and real spend.
  subscriptions plan [--provider <name>] [--target <N|MIN-MAX>] [--horizon <days>] [--json]
                             Plan cancellations and restarts using saved targets or an override.
                             With --provider and --target, add --monthly-budget <usd> [--max-gap-days <days>]
                             to preview a new five-reset budget without changing Settings.
  subscriptions set <provider> <account> [--cost <usd>] [--billing-day <1-31>] [--plan <plan>] [--from <YYYY-MM-DD>] [--note <text>]
                             Set pricing or the current paid period's start, then recompute.
  subscriptions cancel <provider> <account> [--at <iso-timestamp>]
                             Record cancellation time (default: now); expires at cycle end.
  subscriptions uncancel <provider> <account> [--from <YYYY-MM-DD>]
                             Clear cancellation time for an account. Antigravity cannot undo a
                             pending cancellation. After expiry --from records the restart (default today UTC).
  subscriptions delete <provider> <account>
                             Remove an explicit subscription entry (falls back to plan defaults).
  subscriptions sync         Pull quota history from the proxy and recompute real spend now.
  subscriptions recompute    Recompute real spend from stored quota history and events.
  holders list [--at <YYYY-MM-DD> | --month <YYYY-MM>] [--provider <name>] [--json]
                             Show each holder's account-equivalent quota, monthly USD share, and pool balance.
  holders add <name> [--remainder] [--note <text>]
                             Create a quota holder (--remainder absorbs unallocated pool seats automatically).
  holders rename <name> <new>
                             Rename a holder. Its id and allocation history stay the same.
  holders set-remainder <name>
                             Mark <name> as the remainder holder (or pass --none to clear).
  holders delete <name> [--yes]
                             Remove a holder and its allocation history.
  holders set <holder> <provider> <seats> [--from <YYYY-MM-DD>] [--note <text>]
                             Set <holder>'s account-equivalent seats for <provider> effective on --from (default: today).
  holders transfer <from> <to> <provider> <seats> [--from <YYYY-MM-DD>] [--note <text>]
                             Transfer <seats> account-equivalents from <from> to <to> on --from (default: today).
  holders history [--provider <name>] [--holder <name>] [--limit <n>]
                             Show dated allocation changes and holder swaps.
  holders advance <holder> <provider> <usd|auto> --month <YYYY-MM>
                             Record the seat advance already invoiced for this month, or restore the estimate.

revoke and drop refuse to remove the proxy's last key. --force overrides that,
and leaves the proxy accepting every request without a key.

<name> is a display name ("Ada Lovelace") or an id ("ada-lovelace"). People are
created the first time they are named.

Environment: DATABASE_URL, PROXY_URL, PROXY_MANAGEMENT_KEY (see .env.example).`;

const out = (line = "") => process.stdout.write(`${line}\n`);
const err = (line = "") => process.stderr.write(`${line}\n`);

function table(headers: string[], rows: string[][], print: (line: string) => void = out): void {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => c.padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd();
  print(line(headers));
  print(line(widths.map((w) => "-".repeat(w))));
  for (const r of rows) print(line(r));
}

function fmtAction(action: AccountRecommendation["action"]): string {
  switch (action) {
    case "cancel":
      return "CANCEL";
    case "keep-cancelled":
      return "KEEP CANCELLED";
    case "uncancel":
      return "UNCANCEL";
    case "keep":
      return "KEEP";
    case "resubscribe":
      return "RESUBSCRIBE";
    case "stay-lapsed":
      return "WAIT (LAPSED)";
  }
}

function formatLocalStamp(tsMs: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(tsMs));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const hr = get("hour") === "24" ? "00" : get("hour");
  return `${get("weekday")} ${get("month")} ${get("day")} ${hr}:${get("minute")}`;
}

function printSubscriptionPlan(plan: ProviderPlan, timeZone: string): void {
  const targetLabel = plan.targetMin === plan.targetMax ? `${plan.targetMin}` : `${plan.targetMin}-${plan.targetMax}`;
  out(
    `${plan.provider.toUpperCase()} rotation plan — target ${targetLabel} active of ${plan.totalSlots} slots (${plan.currentActive} active now, ${plan.horizonDays}d horizon)`,
  );
  if (plan.budget) {
    const b = plan.budget;
    out(
      `Five-reset terms only · $${b.availableUsd.toFixed(2)} available now · $${b.plannedUsd.toFixed(2)} planned over ${b.days} days`,
    );
    out(
      `${b.days - b.overlapDays - b.shortfallDays} days at target · ${b.overlapDays} above · ${b.shortfallDays} below · longest gap ${b.longestGapDays}d`,
    );
  }
  const burnDesc =
    plan.drainCurve.source === "empirical"
      ? `empirical ${plan.drainCurve.lookbackDays}d (${plan.drainCurve.avgPctPerHour.toFixed(1)}%/h` +
        (plan.drainCurve.avgWeeklyDemand !== null
          ? `, ~${plan.drainCurve.avgWeeklyDemand.toFixed(1)} quota-wks/wk)`
          : ")")
      : `fallback (${plan.drainCurve.avgPctPerHour.toFixed(1)}%/h — limited history)`;
  out(`Burn model: ${burnDesc} | Steady-state benchmark: $${plan.steadyCostPerReset.toFixed(2)}/reset`);
  out("");

  const fmtCycleCell = (a: AccountRecommendation) => {
    if (!a.currentCycle) return "-";
    const c = a.currentCycle;
    const rw = Math.round(c.lastResetRunwayHours);
    return `${c.resetCount}x ($${c.exitCostPerReset.toFixed(2)}, ${rw}h)`;
  };
  const fmtNextCell = (a: AccountRecommendation) => {
    if (!a.nextCycle || !a.marginal1) return a.nextResubscribe ? `re-anchor ${a.nextResubscribe.startDate}` : "-";
    return `${a.nextCycle.resetCount}x ($${a.marginal1.costPerReset.toFixed(2)} marg)`;
  };
  const fmtStateCell = (a: AccountRecommendation) => {
    if (a.state === "cancelling" && a.endsDate) return `ends ${a.endsDate}`;
    if (a.state === "lapsed" && a.endsDate) return `lapsed ${a.endsDate}`;
    return a.state;
  };

  table(
    ["ACCOUNT", "RESET", "BILL", "STATE", "THIS CYCLE", "NEXT MO", "ACTION", "WHY"],
    plan.accounts.map((a) => [
      a.source,
      a.resetLabel,
      a.billingDayInferred ? `${a.billingDay}*` : String(a.billingDay),
      fmtStateCell(a),
      fmtCycleCell(a),
      fmtNextCell(a),
      fmtAction(a.action),
      a.reason,
    ]),
  );

  if (plan.burnSprints.length > 0) {
    out("");
    out(`Burn sprint windows — backlog work needed (${timeZone}):`);
    table(
      ["WINDOW", "SEVERITY", "ACCOUNT", "QUOTA", "RUNWAY", "NEED PACE", "BACKLOG", "AT RISK", "DETAILS"],
      plan.burnSprints.map((b) => [
        `${formatLocalStamp(b.startMs, timeZone)} -> ${formatLocalStamp(b.endMs, timeZone)}`,
        b.severity.toUpperCase(),
        b.source,
        `${b.quotaPct}%`,
        `${b.runwayHours}h`,
        `${b.requiredPctPerHour.toFixed(1)}%/h (${b.paceMultiplier.toFixed(1)}x)`,
        `+${b.backlogPct}%`,
        `$${b.atRiskUsd.toFixed(2)}`,
        b.note,
      ]),
    );
  }

  if (plan.schedule.length > 0) {
    out("");
    out(`Action schedule (next ${plan.horizonDays} days):`);
    table(
      ["DATE", "EVENT", "ACCOUNT", "CYCLE", "RESETS", "RUNWAY", "$/RESET", "ACTIVE", "DETAILS"],
      plan.schedule.map((s) => [
        s.date,
        s.kind.toUpperCase(),
        s.source,
        s.cycleLabel,
        s.resetCount !== null ? `${s.resetCount}x` : "-",
        s.runwayHours !== null ? `${s.runwayHours}h` : "-",
        s.costPerReset !== null ? `$${s.costPerReset.toFixed(2)}` : "-",
        String(s.activeAfter),
        s.note,
      ]),
    );
  }

  out("");
  const summaryParts: string[] = [];
  if (plan.plannedCostPerReset !== null) {
    const pctSaved = ((plan.steadyCostPerReset - plan.plannedCostPerReset) / plan.steadyCostPerReset) * 100;
    const deltaLabel =
      pctSaved >= 0
        ? `${pctSaved.toFixed(1)}% below steady-state`
        : `${Math.abs(pctSaved).toFixed(1)}% above steady-state`;
    summaryParts.push(
      `Planned blended rate: $${plan.plannedCostPerReset.toFixed(2)}/reset (${deltaLabel}; ${plan.plannedFiveResetCycles}/${plan.plannedCyclesCount} cycles are 5-reset)`,
    );
  }
  if (plan.staggerNow.maxGapHours !== null) {
    summaryParts.push(`Stagger now: max gap ${plan.staggerNow.maxGapHours}h [${plan.staggerNow.slots.join(", ")}]`);
  }
  if (plan.staggerTarget.maxGapHours !== null) {
    summaryParts.push(
      `End-of-horizon stagger: max gap ${plan.staggerTarget.maxGapHours}h [${plan.staggerTarget.slots.join(", ")}]`,
    );
  }
  for (const line of summaryParts) out(line);

  if (plan.warnings.length > 0) {
    out("");
    for (const w of plan.warnings) out(`Note: ${w}`);
  }
}

const plural = (n: number) => `${n} key${n === 1 ? "" : "s"}`;

function reportProxyKeys(before: number, after: number): void {
  err(`The proxy accepted ${plural(before)} before and accepts ${plural(after)} now.`);
  if (after === 0) err("WARNING: with no keys left the proxy now accepts every request without a key.");
}

function when(d: Date | null): string {
  return d ? d.toISOString().slice(0, 16).replace("T", " ") + "Z" : "-";
}

/** First line of standard input, without the line ending. */
async function readSecretLine(): Promise<string> {
  if (process.stdin.isTTY) err("Paste the key and press Enter:");
  for await (const line of console) return line;
  return "";
}

function needArgs(args: string[], n: number, usage: string): void {
  if (args.length !== n) throw new UsageError(`usage: ${usage}`);
}

const VALUE_OPTIONS = new Set([
  "--cost",
  "--billing-day",
  "--plan",
  "--note",
  "--at",
  "--provider",
  "--target",
  "--monthly-budget",
  "--max-gap-days",
  "--horizon",
  "--from",
  "--month",
  "--holder",
  "--limit",
]);

function parseArgv(argv: string[]): { flags: Set<string>; options: Map<string, string>; positional: string[] } {
  const flags = new Set<string>();
  const options = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        options.set(a.slice(0, eq), a.slice(eq + 1));
      } else if (VALUE_OPTIONS.has(a)) {
        const val = argv[i + 1];
        if (val === undefined) throw new UsageError(`${a} requires a value`);
        options.set(a, val);
        i++;
      } else {
        flags.add(a);
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, options, positional };
}

async function run(argv: string[]): Promise<number> {
  const { flags, options, positional } = parseArgv(argv);
  const [group, action, ...args] = positional;
  if (!group || flags.has("--help") || group === "help") {
    out(USAGE);
    return group || flags.has("--help") ? 0 : 2;
  }

  const config = loadConfig();
  const sql: Db = connect(config.databaseUrl, 2);
  const proxy = () => {
    if (!config.proxyUrl) throw new UsageError("PROXY_URL is not set");
    if (!config.proxyManagementKey) throw new UsageError("PROXY_MANAGEMENT_KEY is not set");
    return new ProxyClient(config.proxyUrl, config.proxyManagementKey);
  };
  const maybeSyncEndDatesToProxy = async (
    onlyAccounts: readonly { provider: string; source: string }[],
  ): Promise<void> => {
    if (!config.proxyUrl || !config.proxyManagementKey) return;
    try {
      const res = await syncSubscriptionEndDatesToProxy(sql, proxy(), { onlyAccounts });
      if (res.updated > 0) out(`Synced subscription_ends_at to proxy for ${res.updated} credential(s).`);
      for (const msg of res.errors) err(`warning: proxy sync failed for ${msg}`);
    } catch (error) {
      err(`warning: could not sync subscription_ends_at to proxy: ${(error as Error).message}`);
    }
  };

  try {
    await migrate(sql);
    switch (`${group} ${action ?? ""}`.trim()) {
      case "keys add": {
        needArgs(args, 1, "keys add <name> [--first-key]");
        const added = await addKey(sql, proxy(), args[0]!, { allowFirstKey: flags.has("--first-key") });
        err(`Key for ${added.person.name} (${added.person.id}).`);
        err(
          `The proxy accepted ${plural(added.proxyKeysBefore)} before and accepts ${plural(added.proxyKeysAfter)} now.`,
        );
        if (added.proxyKeysBefore === 0)
          err(`It had none, so until now it accepted everyone. From now on a key is required.`);
        err("This is the only time the key is shown; Slopboard keeps just its hash.");
        out(added.key);
        return 0;
      }
      case "keys list": {
        needArgs(args, 0, "keys list");
        const { keys, proxyError } = await listKeys(sql, config.proxyManagementKey ? proxy() : null);
        if (proxyError) err(`Could not ask the proxy, statuses are unknown: ${proxyError}`);
        table(
          ["PERSON", "ID", "KEY SHA-256", "STATUS", "EVENTS", "LAST SEEN", "CREATED", "NOTE"],
          keys.map((k) => [
            k.personName ?? "(nobody)",
            k.personId ?? "shared",
            k.keyHash.slice(0, 12),
            k.status,
            String(k.events),
            when(k.lastSeenAt),
            when(k.createdAt),
            k.label ?? "",
          ]),
        );
        const loose = keys.filter((k) => k.status === "unassigned").length;
        if (loose > 0) {
          err(`\n${loose} key(s) accepted by the proxy belong to nobody; their traffic counts as "shared".`);
          err("Label one with: keys assign <name>  (key on standard input)");
        }
        return 0;
      }
      case "keys revoke": {
        needArgs(args, 1, "keys revoke <name> [--yes] [--force]");
        const { person, keys } = await revocableKeys(sql, args[0]!);
        if (keys.length === 0) throw new UsageError(`${person.name} has no active keys`);
        // Show what is about to be cut off: a key labelled with `keys assign`
        // may be one that other people still use.
        err(`Active keys of ${person.name} (${person.id}):`);
        table(
          ["KEY SHA-256", "EVENTS", "LAST SEEN", "NOTE"],
          keys.map((k) => [k.keyHash.slice(0, 12), String(k.events), when(k.lastSeenAt), k.label ?? ""]),
          err,
        );
        if (!flags.has("--yes")) {
          err(
            `\nNothing was changed. Everyone using ${keys.length === 1 ? "this key" : "one of these keys"} loses access when it is revoked.`,
          );
          err("Run again with --yes to revoke all of the above.");
          return 2;
        }
        const res = await revokeKeys(sql, proxy(), args[0]!, flags.has("--force"));
        out(`Revoked ${plural(res.revoked)} of ${person.name}; ${res.removedFromProxy.length} removed from the proxy.`);
        reportProxyKeys(res.proxyKeysBefore, res.proxyKeysAfter);
        return 0;
      }
      case "keys drop": {
        needArgs(args, 1, "keys drop <start of the key's SHA-256> [--yes] [--force]");
        const client = proxy();
        const hashes = await proxyKeysByHash(client, args[0]!);
        if (hashes.length !== 1) {
          throw new UsageError(
            hashes.length === 0
              ? `the proxy has no key whose SHA-256 starts with ${args[0]}`
              : `${hashes.length} proxy keys start with ${args[0]}; give more digits`,
          );
        }
        const owner: Record<string, unknown>[] = await sql`
          select p.name, (select count(*) from events e where e.key_hash = ${hashes[0]!}) as events
          from (select 1) one left join api_keys k on k.key_hash = ${hashes[0]!} left join people p on p.id = k.person_id`;
        err(`Key ${hashes[0]!.slice(0, 12)}: owner ${owner[0]?.name ?? "nobody"}, ${owner[0]?.events ?? 0} events.`);
        if (!flags.has("--yes")) {
          err("Nothing was changed. Everyone using this key loses access when it is removed. Run again with --yes.");
          return 2;
        }
        const res = await dropProxyKey(sql, client, hashes[0]!, flags.has("--force"));
        out(`Removed key ${hashes[0]!.slice(0, 12)} from the proxy.`);
        reportProxyKeys(res.proxyKeysBefore, res.proxyKeysAfter);
        return 0;
      }
      case "keys assign": {
        needArgs(args, 1, "keys assign <name>   (key on standard input)");
        const key = await readSecretLine();
        const res = await assignKey(sql, config.proxyManagementKey ? proxy() : null, args[0]!, key);
        out(`Key ${res.keyHash.slice(0, 12)} now belongs to ${res.person.name} (${res.person.id}).`);
        if (res.previousPersonId) out(`It used to belong to ${res.previousPersonId}; its past usage moved too.`);
        if (res.knownToProxy === false) err("Note: the proxy does not accept this key at the moment.");
        return 0;
      }
      case "people list": {
        needArgs(args, 0, "people list");
        const rows: Record<string, unknown>[] = await sql`
          select p.id, p.name, count(k.key_hash) filter (where k.revoked_at is null) as active,
                 count(k.key_hash) as total
          from people p left join api_keys k on k.person_id = p.id
          group by p.id order by p.name`;
        table(
          ["NAME", "ID", "ACTIVE KEYS", "ALL KEYS"],
          rows.map((r) => [String(r.name), String(r.id), String(r.active), String(r.total)]),
        );
        return 0;
      }
      case "people rename": {
        needArgs(args, 2, "people rename <name> <new name>");
        const person = await renamePerson(sql, args[0]!, args[1]!);
        out(`${person.id} is now called ${person.name}.`);
        return 0;
      }
      case "prices refresh": {
        needArgs(args, 0, "prices refresh");
        const res = await refreshPrices(sql, config.pricesUrl);
        out(`Loaded ${res.models} models from LiteLLM, ${res.changed} new or changed.`);
        return 0;
      }
      case "prices status": {
        needArgs(args, 0, "prices status");
        const rows: Record<string, unknown>[] = await sql`
          select mp.model, mp.provider, coalesce(mp.price_source, 'UNPRICED') as source, coalesce(mp.litellm_id, '') as litellm_id,
                 (mp.input_cost * 1e6)::float8 as input, (mp.output_cost * 1e6)::float8 as output,
                 (mp.cache_read_cost * 1e6)::float8 as cache_read, (mp.cache_write_cost * 1e6)::float8 as cache_write
          from model_pricing mp order by (mp.price_source is null) desc, mp.model`;
        const usd = (v: unknown) =>
          v === null || v === undefined
            ? "-"
            : `$${Number(v)
                .toFixed(3)
                .replace(/\.?0+$/, "")}`;
        table(
          ["MODEL", "PROVIDER", "PRICE FROM", "LITELLM ID", "IN/M", "OUT/M", "CACHE READ/M", "CACHE WRITE/M"],
          rows.map((r) => [
            String(r.model),
            String(r.provider),
            String(r.source),
            String(r.litellm_id),
            usd(r.input),
            usd(r.output),
            usd(r.cache_read),
            usd(r.cache_write),
          ]),
        );
        return 0;
      }
      case "prices alias": {
        needArgs(args, 2, "prices alias <model> <litellm id>");
        const id = args[1]!.toLowerCase();
        const known = await sql`
          select 1 from model_prices
          where id = ${id} and input_cost_per_token is not null and output_cost_per_token is not null`;
        if (known.length === 0) throw new UsageError(`LiteLLM has no token prices for "${id}" (try: prices refresh)`);
        await sql`
          insert into model_price_overrides (model, litellm_id) values (${args[0]!}, ${id})
          on conflict (model) do update set litellm_id = excluded.litellm_id, input_cost_per_token = null,
            output_cost_per_token = null, cache_read_cost_per_token = null, cache_write_cost_per_token = null,
            cache_write_1h_cost_per_token = null, updated_at = now()`;
        out(`${args[0]} is now priced like ${id}.`);
        return 0;
      }
      case "prices unset": {
        needArgs(args, 1, "prices unset <model>");
        const gone = await sql`delete from model_price_overrides where model = ${args[0]!} returning model`;
        out(gone.length > 0 ? `Removed the override for ${args[0]}.` : `There was no override for ${args[0]}.`);
        return 0;
      }
      case "subscriptions list": {
        needArgs(args, 0, "subscriptions list");
        const nowMs = Date.now();
        const rows = await listSubscriptions(sql, nowMs);
        const fmtMoney = (v: number | null) => (v === null ? "-" : `$${v.toFixed(2)}`);
        const fmtStatus = (r: (typeof rows)[number]) => {
          if (r.endsAt !== null) {
            const endDate = r.endsAt.slice(0, 10);
            return nowMs >= Date.parse(r.endsAt) ? `expired ${endDate}` : `cancels ${endDate}`;
          }
          return r.configured ? "configured" : r.monthlyCostUsd !== null ? "auto" : "unpriced";
        };
        table(
          [
            "PROVIDER",
            "ACCOUNT",
            "PLAN",
            "COST/MO",
            "BILL DAY",
            "START",
            "CYCLE WKS",
            "$/WEEK",
            "EVENTS",
            "REAL SPEND",
            "STATUS",
          ],
          rows.map((r) => [
            r.provider,
            r.source,
            r.plan ?? "-",
            fmtMoney(r.currentCycle?.monthlyCostUsd ?? null),
            r.billingDay !== null ? (r.billingDayInferred ? `${r.billingDay}*` : String(r.billingDay)) : "1*",
            r.startsOn ? r.startsOn + (r.startInferred ? "*" : "") : "-",
            r.currentCycle ? r.currentCycle.effectiveWeeks.toFixed(2) : "-",
            r.currentCycle ? fmtMoney(r.currentCycle.costPerWeek) : "-",
            String(r.events),
            fmtMoney(r.subCostUsd),
            fmtStatus(r),
          ]),
        );
        return 0;
      }
      case "subscriptions plan": {
        needArgs(args, 0, "subscriptions plan [--provider <name>] [--target <N|MIN-MAX>] [--horizon <days>] [--json]");
        const targetRaw = options.get("--target");
        let target: TargetRange | Record<string, TargetRange> | null = null;
        if (targetRaw !== undefined) {
          try {
            target = parseTargetRange(targetRaw);
          } catch (error) {
            throw new UsageError((error as Error).message);
          }
        } else {
          const loaded = await loadEffectiveSubscriptionTargets(sql, config.subscriptionTarget);
          target = loaded.targets;
        }
        const monthly = options.get("--monthly-budget");
        const gap = options.get("--max-gap-days");
        const provider = options.get("--provider")?.trim().toLowerCase();
        if (monthly !== undefined) {
          if (!provider || provider === "all" || !targetRaw) {
            throw new UsageError("--monthly-budget requires one --provider and an explicit --target");
          }
          target = validateSubscriptionTargets({
            [provider]: { ...target, budget: { monthlyUsd: Number(monthly), maxGapDays: Number(gap ?? 1) } },
          });
        } else if (gap !== undefined) {
          throw new UsageError("--max-gap-days requires --monthly-budget");
        }
        const horizonRaw = options.get("--horizon");
        let horizonDays = 90;
        if (horizonRaw !== undefined) {
          horizonDays = Number(horizonRaw);
          if (!Number.isInteger(horizonDays) || horizonDays < 7 || horizonDays > 365) {
            throw new UsageError(`--horizon must be an integer 7..365, got "${horizonRaw}"`);
          }
        }
        const plans = await buildSubscriptionPlans(sql, {
          provider,
          target,
          horizonDays,
        });
        if (flags.has("--json")) {
          out(JSON.stringify(plans, null, 2));
          return 0;
        }
        if (plans.length === 0) {
          out("No priced subscriptions found to plan.");
          return 0;
        }
        for (let i = 0; i < plans.length; i++) {
          if (i > 0) out("");
          printSubscriptionPlan(plans[i]!, config.boardTz);
        }
        return 0;
      }
      case "subscriptions set": {
        needArgs(
          args,
          2,
          "subscriptions set <provider> <account> [--cost <usd>] [--billing-day <1-31>] [--plan <plan>] [--from <YYYY-MM-DD>] [--note <text>]",
        );
        const costRaw = options.get("--cost");
        const billRaw = options.get("--billing-day");
        const planRaw = options.get("--plan");
        const startsOn = options.get("--from");
        if (costRaw === undefined && billRaw === undefined && planRaw === undefined && startsOn === undefined) {
          throw new UsageError("provide at least one of --cost, --billing-day, --plan or --from");
        }
        let monthlyCostUsd: number | null = null;
        if (costRaw !== undefined) {
          monthlyCostUsd = Number(costRaw);
          if (!Number.isFinite(monthlyCostUsd) || monthlyCostUsd < 0) {
            throw new UsageError(`--cost must be a non-negative number, got "${costRaw}"`);
          }
        }
        let billingDay: number | null | undefined = undefined;
        if (billRaw !== undefined) {
          const d = Number(billRaw);
          if (!Number.isInteger(d) || d < 1 || d > 31) {
            throw new UsageError(`--billing-day must be an integer 1..31, got "${billRaw}"`);
          }
          billingDay = d;
        }
        const sub = await upsertSubscription(sql, {
          provider: args[0]!,
          source: args[1]!,
          monthlyCostUsd,
          billingDay,
          plan: planRaw,
          startsOn,
          note: options.get("--note"),
        });
        const res = await recomputeSubscriptionCosts(sql);
        const costLabel =
          sub.monthly_cost_usd !== null ? `$${sub.monthly_cost_usd.toFixed(2)}/mo` : "auto plan default";
        out(
          `Saved ${sub.provider} ${sub.source}: ${costLabel}` +
            (sub.billing_day ? `, billing day ${sub.billing_day}` : "") +
            (startsOn ? `, started ${startsOn}` : "") +
            `. Recomputed ${res.eventsUpdated} event(s).`,
        );
        await maybeSyncEndDatesToProxy([{ provider: sub.provider, source: sub.source }]);
        return 0;
      }
      case "subscriptions cancel": {
        needArgs(args, 2, "subscriptions cancel <provider> <account> [--at <iso-timestamp>]");
        const atRaw = options.get("--at");
        const cancelledAt = atRaw !== undefined ? new Date(atRaw) : new Date();
        if (Number.isNaN(cancelledAt.getTime())) {
          throw new UsageError(`--at must be a valid timestamp, got "${atRaw}"`);
        }
        const sub = await setSubscriptionCancelled(sql, args[0]!, args[1]!, cancelledAt);
        const res = await recomputeSubscriptionCosts(sql);
        const summary = (await listSubscriptions(sql, Date.now(), { includeEventStats: false })).find(
          (s) => s.provider === sub.provider && s.source === sub.source,
        );
        const endsLabel = summary?.endsAt ? ` (ends ${summary.endsAt.slice(0, 10)})` : "";
        out(
          `Cancelled ${sub.provider} ${sub.source} at ${cancelledAt.toISOString()}${endsLabel}. Recomputed ${res.eventsUpdated} event(s).`,
        );
        await maybeSyncEndDatesToProxy([{ provider: sub.provider, source: sub.source }]);
        return 0;
      }
      case "subscriptions uncancel": {
        needArgs(args, 2, "subscriptions uncancel <provider> <account> [--from <YYYY-MM-DD>]");
        const sub = await setSubscriptionCancelled(sql, args[0]!, args[1]!, null, options.get("--from"));
        const res = await recomputeSubscriptionCosts(sql);
        out(`Uncancelled ${sub.provider} ${sub.source}. Recomputed ${res.eventsUpdated} event(s).`);
        await maybeSyncEndDatesToProxy([{ provider: sub.provider, source: sub.source }]);
        return 0;
      }
      case "subscriptions delete": {
        needArgs(args, 2, "subscriptions delete <provider> <account>");
        const gone = await deleteSubscription(sql, args[0]!, args[1]!);
        const res = await recomputeSubscriptionCosts(sql);
        out(
          (gone
            ? `Removed explicit subscription for ${args[0]} ${args[1]}.`
            : `No explicit subscription for ${args[0]} ${args[1]}.`) + ` Recomputed ${res.eventsUpdated} event(s).`,
        );
        if (gone) await maybeSyncEndDatesToProxy([{ provider: args[0]!, source: args[1]! }]);
        return 0;
      }
      case "subscriptions sync": {
        needArgs(args, 0, "subscriptions sync");
        const client = proxy();
        const synced = await syncQuotaHistory(sql, client);
        const res = await recomputeSubscriptionCosts(sql);
        if (!synced.enabled) {
          out(`Proxy quota history is disabled. Recomputed ${res.eventsUpdated} event(s) from stored data.`);
        } else {
          out(
            `Synced ${synced.samplesStored} quota samples across ${synced.accounts} accounts. Recomputed ${res.eventsUpdated} / ${res.eventsChecked} event(s).`,
          );
        }
        const endSync = await syncSubscriptionEndDatesToProxy(sql, client, {
          historyAccounts: synced.historyAccounts,
        });
        if (endSync.updated > 0) {
          out(`Synced subscription_ends_at to proxy for ${endSync.updated} credential(s).`);
        }
        for (const msg of endSync.errors) err(`warning: proxy sync failed for ${msg}`);
        return 0;
      }
      case "subscriptions recompute": {
        needArgs(args, 0, "subscriptions recompute");
        const res = await recomputeSubscriptionCosts(sql);
        out(`Recomputed ${res.eventsUpdated} / ${res.eventsChecked} event(s) across ${res.accounts} accounts.`);
        return 0;
      }
      case "holders advance": {
        needArgs(args, 3, "holders advance <holder> <provider> <usd|auto> --month YYYY-MM");
        const month = options.get("--month");
        if (!month) throw new UsageError("--month YYYY-MM is required");
        await setHolderAdvance(sql, args[0]!, args[1]!, month, args[2]!);
        const amount = args[2] === "auto" ? "automatic" : `$${Number(args[2]).toFixed(2)}`;
        out(`${args[0]} ${args[1]} advance for ${month}: ${amount}`);
        return 0;
      }
      case "holders list": {
        needArgs(args, 0, "holders list [--at <YYYY-MM-DD> | --month <YYYY-MM>] [--provider <name>] [--json]");
        const monthOpt = options.get("--month");
        const atOpt = options.get("--at");
        if (monthOpt && atOpt) throw new UsageError("use either --at or --month, not both");
        const providerOpt = options.get("--provider");
        const providersFilter = providerOpt ? [providerOpt.trim().toLowerCase()] : null;
        const fmtSeats = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/\.?0+$/, ""));
        const fmtMoney = (v: number) => `$${v.toFixed(2)}`;

        if (monthOpt) {
          const report = await buildHolderMonthReport(sql, { month: monthOpt, providers: providersFilter });
          if (flags.has("--json")) {
            out(JSON.stringify(report, null, 2));
            return 0;
          }
          if (!report) {
            out("No holders configured. Create one with: holders add <name> [--remainder]");
            return 0;
          }
          out(
            `Quota holders — ${report.month} (${report.days}d prorated; remainder: ${report.remainderHolderName ?? "none"})`,
          );
          out("");
          if (report.rows.length > 0) {
            table(
              ["HOLDER", "PROVIDER", "AVG SEATS", "END SEATS", "PRORATED/MO", "END/MO"],
              report.rows.map((r) => [
                r.isRemainder ? `${r.holderName} (rem)` : r.holderName,
                r.provider,
                fmtSeats(r.avgSeats),
                fmtSeats(r.endSeats),
                fmtMoney(r.proratedMonthlyCostUsd),
                fmtMoney(r.endMonthlyCostUsd),
              ]),
            );
          } else {
            out("No allocations active in this month.");
          }
          if (report.changes.length > 0) {
            out("");
            out(`Changes in ${report.month}:`);
            table(
              ["DATE", "PROVIDER", "HOLDER", "CHANGE", "NOTE"],
              report.changes.map((c) => [
                c.date,
                c.provider,
                c.holderName,
                `${fmtSeats(c.previousSeats)} -> ${fmtSeats(c.seats)}`,
                c.note ?? "",
              ]),
            );
          }
          return 0;
        }

        const overview = await buildHolderOverview(sql, {
          tz: config.boardTz,
          asOf: atOpt ?? null,
          providers: providersFilter,
        });
        if (flags.has("--json")) {
          out(JSON.stringify(overview, null, 2));
          return 0;
        }
        if (!overview) {
          out("No holders configured. Create one with: holders add <name> [--remainder]");
          return 0;
        }
        out(
          `Quota holders as of ${overview.asOf} — pool ${fmtMoney(overview.totalMonthlyCostUsd)}/mo` +
            ` (remainder: ${overview.remainderHolderName ?? "none"})`,
        );
        out("");
        if (overview.pools.length > 0) {
          table(
            ["PROVIDER", "ACTIVE", "CONTINUING", "ALLOCATED", "REMAINDER", "UNIT/MO", "STATUS"],
            overview.pools.map((p) => {
              const status =
                p.overAllocatedSeats > 0
                  ? `OVER by ${fmtSeats(p.overAllocatedSeats)}`
                  : p.continuingDeficitSeats > 0
                    ? `SHRINKS by ${fmtSeats(p.continuingDeficitSeats)}`
                    : !overview.remainderHolderName && p.remainderSeats > 0
                      ? `${fmtSeats(p.remainderSeats)} unassigned`
                      : "ok";
              return [
                p.provider,
                fmtSeats(p.activeSeats),
                fmtSeats(p.continuingSeats),
                fmtSeats(p.allocatedSeats),
                fmtSeats(p.remainderSeats),
                fmtMoney(p.unitMonthlyCostUsd),
                status,
              ];
            }),
          );
          out("");
        }

        const providers = overview.pools.map((p) => p.provider);
        table(
          ["HOLDER", "ROLE", ...providers.map((p) => p.toUpperCase()), "SEATS", "MONTHLY", "SHARE"],
          overview.holders.map((h) => {
            const byP = new Map(h.providers.map((p) => [p.provider, p]));
            const share =
              overview.totalMonthlyCostUsd > 0
                ? `${((h.monthlyCostUsd / overview.totalMonthlyCostUsd) * 100).toFixed(1)}%`
                : "-";
            return [
              h.name,
              h.isRemainder ? "remainder" : "explicit",
              ...providers.map((p) => {
                const alloc = byP.get(p);
                return alloc ? fmtSeats(alloc.seats) : "-";
              }),
              fmtSeats(h.totalSeats),
              fmtMoney(h.monthlyCostUsd),
              share,
            ];
          }),
        );

        const warnings: string[] = [];
        for (const p of overview.pools) {
          if (p.overAllocatedSeats > 0) {
            warnings.push(
              `${p.provider} is over-allocated by ${fmtSeats(p.overAllocatedSeats)} seat(s) (${fmtSeats(p.allocatedSeats)} assigned vs ${fmtSeats(p.activeSeats)} active).`,
            );
          } else if (p.continuingDeficitSeats > 0) {
            warnings.push(
              `${p.provider} drops to ${fmtSeats(p.continuingSeats)} seat(s) after pending cancellations (${fmtSeats(p.allocatedSeats)} assigned).`,
            );
          }
          if (!overview.remainderHolderName && p.remainderSeats > 0) {
            warnings.push(
              `${p.provider} has ${fmtSeats(p.remainderSeats)} unassigned seat(s) and no remainder holder.`,
            );
          }
        }
        if (warnings.length > 0) {
          out("");
          for (const w of warnings) out(`WARNING: ${w}`);
        }
        return 0;
      }
      case "holders add": {
        needArgs(args, 1, "holders add <name> [--remainder] [--note <text>]");
        const holder = await addHolder(sql, {
          name: args[0]!,
          isRemainder: flags.has("--remainder"),
          note: options.get("--note") ?? null,
        });
        out(`Added holder ${holder.name} (${holder.id})` + (holder.isRemainder ? " as remainder holder." : "."));
        return 0;
      }
      case "holders rename": {
        needArgs(args, 2, "holders rename <name> <new name>");
        const holder = await renameHolder(sql, args[0]!, args[1]!);
        out(`${holder.id} is now called ${holder.name}.`);
        return 0;
      }
      case "holders set-remainder": {
        if (flags.has("--none")) {
          needArgs(args, 0, "holders set-remainder --none");
          await setRemainderHolder(sql, null);
          out("Cleared remainder holder.");
          return 0;
        }
        needArgs(args, 1, "holders set-remainder <name> | --none");
        const holder = await setRemainderHolder(sql, args[0]!);
        out(`${holder!.name} (${holder!.id}) is now the remainder holder.`);
        return 0;
      }
      case "holders delete": {
        needArgs(args, 1, "holders delete <name> [--yes]");
        if (!flags.has("--yes")) {
          err(`Nothing was changed. Run again with --yes to delete holder "${args[0]}" and its allocation history.`);
          return 2;
        }
        const gone = await deleteHolder(sql, args[0]!);
        out(`Deleted holder ${gone.name} (${gone.id}).`);
        return 0;
      }
      case "holders set": {
        needArgs(args, 3, "holders set <holder> <provider> <seats> [--from <YYYY-MM-DD>] [--note <text>]");
        const seats = Number(args[2]);
        if (!Number.isFinite(seats) || seats < 0) {
          throw new UsageError(`seats must be a non-negative number, got "${args[2]}"`);
        }
        const effectiveFrom = options.get("--from") ?? todayInTz(Date.now(), config.boardTz);
        const res = await setHolderAllocation(sql, {
          holder: args[0]!,
          provider: args[1]!,
          seats,
          effectiveFrom,
          note: options.get("--note") ?? null,
        });
        out(
          `Set ${res.holder.name} ${res.provider}: ${res.previousSeats} -> ${res.seats} seat(s) effective ${res.effectiveFrom}.`,
        );
        return 0;
      }
      case "holders transfer": {
        needArgs(args, 4, "holders transfer <from> <to> <provider> <seats> [--from <YYYY-MM-DD>] [--note <text>]");
        const seats = Number(args[3]);
        if (!Number.isFinite(seats) || seats <= 0) {
          throw new UsageError(`seats must be a positive number, got "${args[3]}"`);
        }
        const effectiveFrom = options.get("--from") ?? todayInTz(Date.now(), config.boardTz);
        const res = await transferHolderAllocation(sql, {
          from: args[0]!,
          to: args[1]!,
          provider: args[2]!,
          seats,
          effectiveFrom,
          note: options.get("--note") ?? null,
        });
        const fromDesc = res.fromAfter !== null ? `${res.from.name}=${res.fromAfter}` : `${res.from.name}=remainder`;
        const toDesc = res.toAfter !== null ? `${res.to.name}=${res.toAfter}` : `${res.to.name}=remainder`;
        out(
          `Transferred ${res.seats} ${res.provider} seat(s) from ${res.from.name} to ${res.to.name} effective ${res.effectiveFrom} (${fromDesc}, ${toDesc}).`,
        );
        return 0;
      }
      case "holders history": {
        needArgs(args, 0, "holders history [--provider <name>] [--holder <name>] [--limit <n>]");
        const limitRaw = options.get("--limit");
        let limit = 50;
        if (limitRaw !== undefined) {
          limit = Number(limitRaw);
          if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
            throw new UsageError(`--limit must be an integer 1..500, got "${limitRaw}"`);
          }
        }
        const events = await listHolderHistory(sql, {
          provider: options.get("--provider") ?? null,
          holder: options.get("--holder") ?? null,
          limit,
        });
        if (events.length === 0) {
          out("No allocation changes recorded.");
          return 0;
        }
        const fmtSeats = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/\.?0+$/, ""));
        table(
          ["DATE", "PROVIDER", "HOLDER", "CHANGE", "NOTE"],
          events.map((e) => [
            e.date,
            e.provider,
            e.holderName,
            `${fmtSeats(e.previousSeats)} -> ${fmtSeats(e.seats)}`,
            e.note ?? "",
          ]),
        );
        return 0;
      }
      default:
        throw new UsageError(`unknown command "${[group, action].filter(Boolean).join(" ")}"\n\n${USAGE}`);
    }
  } finally {
    await sql.close({ timeout: 2 }).catch(() => {});
  }
}

try {
  process.exit(await run(process.argv.slice(2)));
} catch (error) {
  if (error instanceof UsageError) {
    err(error.message);
    process.exit(2);
  }
  if (error instanceof OrphanedKeyError) {
    err(`error: ${error.message}`);
    err(`The new key could not be removed from the proxy again either: ${error.cleanupError.message}`);
    err(`The proxy may now accept a key that nobody holds. Its SHA-256 is ${error.keyHash}.`);
    err(
      `It must be removed by hand: run "keys drop ${error.keyHash.slice(0, 12)} --yes" once the proxy answers, or check keys list.`,
    );
    process.exit(1);
  }
  if (error instanceof ProxyError) {
    err(`proxy: ${error.message}`);
    if (error.isAuth) err("Check PROXY_MANAGEMENT_KEY, and that the proxy allows remote management from this address.");
    process.exit(1);
  }
  err(`error: ${(error as Error).message ?? error}`);
  process.exit(1);
}
