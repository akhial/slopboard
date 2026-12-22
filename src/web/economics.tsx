import type { Board, ModelRow, ProviderEconomics } from "../shared/api.ts";
import { go, hrefFor, personHref, providerLabel, rangeInfo } from "./data.ts";
import { compact, full, pct, usd } from "./format.ts";
import { castOf } from "./ui.tsx";

export type Service = ModelRow | ProviderEconomics;

export function providerSpend(row: ProviderEconomics, isSub: boolean) {
  return isSub ? row.subCostUsd : row.listCostUsd;
}

export function outputPerDollar(row: Service) {
  if ("outputTokensPerSubDollar" in row) return row.outputTokensPerSubDollar;
  return row.costUsd !== null && row.costUsd > 0 && row.tokens.output > 0 ? row.tokens.output / row.costUsd : null;
}

function effectiveRate(row: Service) {
  const rate =
    "subUsdPerMillionEffTokens" in row
      ? row.subUsdPerMillionEffTokens
      : row.costUsd !== null && row.costUsd > 0 && row.effectiveTokens > 0
        ? (row.costUsd * 1e6) / row.effectiveTokens
        : null;
  return rate === null ? "–" : rate >= 1 || rate < 0.01 ? usd(rate) : `$${rate.toFixed(3)}`;
}

export function multiplier(value: number | null) {
  return value === null ? "–" : `${value.toFixed(value >= 100 ? 0 : 1)}×`;
}

export function SpendSummary({ board }: { board: Board }) {
  const isSub = board.costMode === "subscription";
  const { costUsd, listCostUsd } = board.totals;
  const sources = board.providerEconomics
    .map((p) => ({ id: p.provider, value: providerSpend(p, isSub) }))
    .sort((a, b) => (b.value ?? -1) - (a.value ?? -1));
  // The provider breakdown excludes records without a provider. Leave their share visible.
  const remainder = (costUsd ?? 0) - sources.reduce((sum, p) => sum + (p.value ?? 0), 0);
  if (remainder > 0.000001) sources.push({ id: "", value: remainder });
  return (
    <section className="sp-summary">
      <header>
        <h2>{isSub ? "Subscription spend" : "API list value"}</h2>
        <span>{rangeInfo(board.range).label}</span>
      </header>
      <div className="sp-headline">
        <strong>{costUsd === null ? "Unpriced" : usd(costUsd)}</strong>
        {isSub && listCostUsd !== null ? (
          <span>
            <b>{usd(listCostUsd)}</b> at API rates
          </span>
        ) : (
          <span>
            <b>{compact(board.totals.tokens.total)}</b> tokens
          </span>
        )}
      </div>
      {costUsd !== null && costUsd > 0 && (
        <div className="sp-gauge" aria-hidden="true">
          {sources.map(
            (p) =>
              p.value !== null && p.value > 0 && <i key={p.id} data-provider={p.id} style={{ flexGrow: p.value }} />,
          )}
        </div>
      )}
      {sources.length ? (
        <a
          className="sp-sources"
          href={hrefFor({ spending: "providers" })}
          onClick={go}
          title="Compare provider pricing"
        >
          {sources.map((p) => (
            <span key={p.id} data-provider={p.id}>
              <i />
              {p.id ? providerLabel(p.id) : "Other"} <b>{p.value === null ? "Unpriced" : usd(p.value)}</b>
            </span>
          ))}
        </a>
      ) : (
        <p>No provider activity {rangeInfo(board.range).phrase}.</p>
      )}
    </section>
  );
}

function ProviderFacts({ row }: { row: ProviderEconomics }) {
  return (
    <>
      <div>
        <dt>API value / quota week</dt>
        <dd>
          {row.apiUsdPerQuotaWeek === null ? "–" : usd(row.apiUsdPerQuotaWeek)}
          {row.baseApiUsdPerQuotaWeek !== null && (
            <small
              className="sp-base"
              title="1× baseline API value per weekly quota excluding temporary usage-multiplier promotions"
            >
              {usd(row.baseApiUsdPerQuotaWeek)} without promo
            </small>
          )}
        </dd>
      </div>
      <div>
        <dt>Quota used</dt>
        <dd>{row.quotaWeeks.toFixed(2)} weeks</dd>
      </div>
      <div>
        <dt>Median / thread</dt>
        <dd>{row.medianThreadSubCostUsd === null ? "–" : usd(row.medianThreadSubCostUsd)}</dd>
      </div>
      <div>
        <dt>Average / thread</dt>
        <dd>{row.avgThreadSubCostUsd === null ? "–" : usd(row.avgThreadSubCostUsd)}</dd>
      </div>
    </>
  );
}

export function ServiceDetails({ board, row }: { board: Board; row: Service }) {
  const isSub = board.costMode === "subscription";
  const isModel = "model" in row;
  const output = outputPerDollar(row);
  const top = isModel ? castOf(board).get(row.topPersonId) : null;
  return (
    <div className="sp-details">
      <dl>
        <div>
          <dt>Requests</dt>
          <dd>{full(row.requests)}</dd>
        </div>
        <div>
          <dt>Total tokens</dt>
          <dd>{compact(row.tokens.total)}</dd>
        </div>
        {isModel ? (
          <>
            <div>
              <dt>Output tokens</dt>
              <dd>{compact(row.tokens.output)}</dd>
            </div>
            <div>
              <dt>Top by tokens</dt>
              <dd>
                {top ? (
                  <a href={personHref(top.id)} onClick={go}>
                    {top.name} ↗
                  </a>
                ) : (
                  "–"
                )}
              </dd>
            </div>
          </>
        ) : (
          <>
            <div>
              <dt>Threads</dt>
              <dd>{full(row.threads)}</dd>
            </div>
            <div>
              <dt>Cache hit rate</dt>
              <dd>{pct(row.cacheHitRate)}</dd>
            </div>
          </>
        )}
        {isSub && (
          <>
            <div>
              <dt>API list value</dt>
              <dd>{row.listCostUsd === null ? "Unpriced" : usd(row.listCostUsd)}</dd>
            </div>
            <div>
              <dt>API value / $1</dt>
              <dd>
                {multiplier(row.subsidyMultiplier)}
                {row.baseSubsidyMultiplier !== null && (
                  <small
                    className="sp-base"
                    title="1× baseline subsidization excluding temporary usage-multiplier promotions"
                  >
                    {multiplier(row.baseSubsidyMultiplier)} without promo
                  </small>
                )}
              </dd>
            </div>
            <div>
              <dt>Output tokens / $1</dt>
              <dd>{output === null ? "–" : compact(output)}</dd>
            </div>
            <div>
              <dt>Cost / 1M weighted tokens</dt>
              <dd>{effectiveRate(row)}</dd>
            </div>
            {!isModel && <ProviderFacts row={row} />}
          </>
        )}
      </dl>
      {isSub && !isModel && (
        <p>
          Thread costs include only threads with at least five successful requests. {full(row.substantialThreads)}{" "}
          qualified.
        </p>
      )}
    </div>
  );
}

export function PriceNotes({ board }: { board: Board }) {
  const isSub = board.costMode === "subscription";
  const missing = board.models.filter((m) => !m.priced);
  const hasPromo =
    board.providerEconomics.some((p) => p.baseSubsidyMultiplier !== null || p.baseApiUsdPerQuotaWeek !== null) ||
    board.models.some((m) => m.baseSubsidyMultiplier !== null) ||
    board.pools.some((p) => p.usageMultiplier !== null);
  return (
    <details className="sp-notes">
      <summary>
        How pricing works
        {missing.length > 0 && (
          <span>
            {" "}
            · {missing.length} unpriced {missing.length === 1 ? "model" : "models"}
          </span>
        )}
      </summary>
      {missing.length > 0 && (
        <p>
          {isSub ? "Subscription spend" : "API value"} excludes {missing.map((m) => m.displayName).join(", ")}{" "}
          {rangeInfo(board.range).phrase}.
        </p>
      )}
      {isSub ? (
        <>
          <p>
            Subscription fees are allocated by billing cycle and measured quota use. API list value estimates the cost
            at public rates. Multipliers compare only requests with both prices.
          </p>
          {hasPromo && (
            <p>
              During temporary provider usage-multiplier promotions, both the actual boosted subsidization and the 1×
              baseline without promo are shown.
            </p>
          )}
          <p>Weighted tokens count fresh input once, cache reads at 0.1×, cache writes at 1.25× and output at 5×.</p>
        </>
      ) : (
        <p>
          Amounts estimate the value of traffic at public API rates. Subscription costs aren’t available for this board.
        </p>
      )}
    </details>
  );
}
