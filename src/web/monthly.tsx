import type { Board, MonthlyPersonSpend, MonthlySpendMonth } from "../shared/api.ts";
import { go, hrefFor, navigate } from "./data.ts";
import { compact, monthLabel, usd } from "./format.ts";
import { Icon } from "./art.tsx";
import { castOf, personStyle } from "./ui.tsx";

function currentMonth(board: Board): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: board.timezone,
      year: "numeric",
      month: "2-digit",
    }).formatToParts(new Date(board.generatedAt));
    const year = parts.find((part) => part.type === "year")?.value;
    const month = parts.find((part) => part.type === "month")?.value;
    if (year && month) return `${year}-${month}`;
  } catch {
    // Fall back to the snapshot's ISO date if this browser doesn't recognise the board timezone.
  }
  return board.generatedAt.slice(0, 7);
}

// Retain unpriced rows when aggregating. A missing price is different from zero spend.
function combine(a: number | null, b: number | null) {
  return b === null ? a : (a ?? 0) + b;
}

export function allMonths(months: MonthlySpendMonth[]): MonthlySpendMonth {
  const total: MonthlySpendMonth = {
    month: "all",
    costUsd: null,
    listCostUsd: null,
    tokens: 0,
    requests: 0,
    people: [],
  };
  const people = new Map<string, MonthlyPersonSpend>();
  for (const month of months) {
    total.costUsd = combine(total.costUsd, month.costUsd);
    total.listCostUsd = combine(total.listCostUsd, month.listCostUsd);
    total.tokens += month.tokens;
    total.requests += month.requests;
    for (const row of month.people) {
      const prior = people.get(row.personId);
      if (!prior) {
        people.set(row.personId, { ...row });
        continue;
      }
      prior.tokens += row.tokens;
      prior.requests += row.requests;
      prior.costUsd = combine(prior.costUsd, row.costUsd);
      prior.listCostUsd = combine(prior.listCostUsd, row.listCostUsd);
    }
  }
  total.people = [...people.values()];
  return total;
}

export function change(now: number | null, before: number | null) {
  if (before === null || now === null) return "–";
  const diff = now - before;
  return (diff > 0 ? "+" : diff < 0 ? "−" : "") + usd(Math.abs(diff));
}

export function MonthChart({
  board,
  selected,
  highlight,
}: {
  board: Board;
  selected?: string;
  highlight: string | null;
}) {
  const months = board.monthlySpend.slice(0, 6).reverse();
  const ceiling = Math.max(...months.map((m) => m.costUsd ?? 0));
  const current = currentMonth(board);
  const cast = castOf(board);
  const person = cast.get(highlight);
  return (
    <section className="sp-history" aria-label="Calendar month history">
      <header>
        <h2>
          {person && <span>{person.name} · </span>}
          {board.costMode === "subscription" ? "Monthly spend" : "Monthly API value"}
        </h2>
        <a href={hrefFor({ spending: "all" })} onClick={go}>
          All months <Icon name="open" />
        </a>
      </header>
      <div className="sp-month-bars">
        {months.map((m) => {
          const label = monthLabel(m.month);
          const selectedPerson = person && m.people.find((row) => row.personId === person.id);
          const labelValue = person ? (selectedPerson ? selectedPerson.costUsd : 0) : m.costUsd;
          const cost = labelValue === null ? "Unpriced" : usd(labelValue);
          const live = m.month === current;
          // Stable stacking order keeps each developer's layer in the same spot across months.
          const segments = m.people
            .filter((p) => p.costUsd !== null && p.costUsd > 0)
            .sort((a, b) => a.personId.localeCompare(b.personId));
          return (
            <a
              key={m.month}
              href={hrefFor({ spending: m.month })}
              onClick={go}
              aria-current={selected === m.month ? "true" : undefined}
              aria-label={`${label}${live ? " so far" : ""}, ${person ? person.name + " " : ""}${cost}. View developer breakdown`}
            >
              <b>{labelValue === null ? "–" : cost}</b>
              <span className="sp-track">
                <span
                  className="sp-column"
                  style={{ height: ceiling && m.costUsd ? `${(100 * m.costUsd) / ceiling}%` : 0 }}
                >
                  {segments.map((p) => (
                    <i
                      key={p.personId}
                      className={person && p.personId !== person.id ? "sp-dim" : undefined}
                      title={`${cast.name(p.personId)} · ${usd(p.costUsd!)}`}
                      style={{ ...personStyle(p.personId), flexGrow: p.costUsd! }}
                    />
                  ))}
                </span>
              </span>
              <span className={live ? "sp-current" : undefined}>
                {label.slice(0, 3)} ’{label.slice(-2)}
              </span>
            </a>
          );
        })}
      </div>
    </section>
  );
}

export function MonthPicker({
  board,
  month,
  previous,
}: {
  board: Board;
  month: MonthlySpendMonth;
  previous?: MonthlySpendMonth;
}) {
  const current = currentMonth(board);
  return (
    <div className="sp-period">
      <label className="sp-select">
        <select
          aria-label="Calendar month"
          value={month.month}
          onChange={(event) => navigate(hrefFor({ spending: event.currentTarget.value }))}
        >
          {board.monthlySpend.map((m) => (
            <option value={m.month} key={m.month}>
              {monthLabel(m.month)}
              {m.month === current ? " so far" : ""}
            </option>
          ))}
          <option value="all">All months</option>
        </select>
        <Icon name="chevron" />
      </label>
      <div aria-live="polite">
        <strong>{month.costUsd === null ? "Unpriced" : usd(month.costUsd)}</strong>
        {previous && previous.costUsd !== null && month.costUsd !== null && (
          <span>
            {change(month.costUsd, previous.costUsd)} vs {monthLabel(previous.month)}
          </span>
        )}
        {board.costMode === "subscription" && month.listCostUsd !== null && (
          <span>{usd(month.listCostUsd)} API value</span>
        )}
        <span>{compact(month.tokens)} tokens</span>
      </div>
    </div>
  );
}
