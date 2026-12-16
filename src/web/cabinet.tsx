import { useState } from "react";
import type { Award, Board, PersonRow, RecordCard } from "../shared/api.ts";
import { Icon } from "./art.tsx";
import { go, hrefFor, navigate, personHref, rangeInfo, type UrlState } from "./data.ts";
import { clockFor } from "./format.ts";
import { Avatar, castOf, personStyle } from "./ui.tsx";
import type { Cast } from "./ui.tsx";
import "./cabinet.css";

// The cup is drawn at display size. The highlight bands follow the profile of the bowl.
function Cup() {
  return (
    <svg className="cup-art" viewBox="0 0 220 180" aria-hidden="true">
      <defs>
        <linearGradient id="cup-gold">
          <stop stopColor="#6b3004" />
          <stop offset=".08" stopColor="#fbab0a" />
          <stop offset=".2" stopColor="#fff09b" />
          <stop offset=".27" stopColor="#fffbea" />
          <stop offset=".38" stopColor="#ffdf5a" />
          <stop offset=".56" stopColor="#ea9a07" />
          <stop offset=".71" stopColor="#a95005" />
          <stop offset=".76" stopColor="#6a3404" />
          <stop offset=".87" stopColor="#ffbc18" />
          <stop offset=".96" stopColor="#ffeb81" />
          <stop offset="1" stopColor="#b35d0b" />
        </linearGradient>
        <linearGradient id="cup-edge" x2="0" y2="1">
          <stop stopColor="#fffbc3" />
          <stop offset=".35" stopColor="#ffca42" />
          <stop offset=".62" stopColor="#ffa300" />
          <stop offset=".89" stopColor="#7b3302" />
          <stop offset="1" stopColor="#e6950b" />
        </linearGradient>
        <linearGradient id="cup-base">
          <stop stopColor="#0c0d10" />
          <stop offset=".22" stopColor="#515866" />
          <stop offset=".36" stopColor="#27282c" />
          <stop offset=".8" stopColor="#030408" />
          <stop offset="1" stopColor="#3d3e43" />
        </linearGradient>
        <path id="cup-ear" d="M70 42C56 41 46 36 37 30Q32 81 89 90L84 80Q49 74 46 46L72 52Z" />
        <path id="cup-glint" d="M0-11Q1-1 9 0Q1 1 0 11Q-1 1-9 0Q-1-1 0-11" fill="#fffce1" />
      </defs>
      <ellipse cx="110" cy="161" rx="79" ry="6" fill="#000" opacity=".48" />
      <g fill="url(#cup-edge)" stroke="#ffc341" strokeWidth=".9">
        <use href="#cup-ear" />
        <use href="#cup-ear" transform="translate(220 0) scale(-1 1)" />
      </g>
      <path fill="url(#cup-base)" stroke="#706044" d="M81 130H139L147 157Q110 162 73 157Z" />
      <path fill="url(#cup-gold)" d="M72 155Q110 160 148 155V160Q110 165 72 160ZM80 127H140V133Q110 137 80 133Z" />
      <path fill="url(#cup-edge)" d="M88 137Q110 140 132 137L134 153Q110 156 86 153Z" />
      <path
        fill="#542b09"
        d="M102 141H107L105 146H100ZM110 141H115L113 146H108ZM105 146H110L108 151H103ZM113 146H118L116 151H111Z"
      />
      <path
        fill="url(#cup-gold)"
        stroke="#eead31"
        d="M94 96L100 105Q104 122 82 125V129Q110 132 138 129V125Q116 122 120 105L126 96Z"
      />
      <ellipse fill="url(#cup-edge)" cx="110" cy="107" rx="14" ry="4" />
      <path fill="url(#cup-gold)" stroke="#ffce56" d="M63 30Q65 93 105 104H115Q155 93 157 30Z" />
      <path fill="#ffc535" opacity=".42" d="M67 55Q119 72 154 49Q146 84 126 96Q136 84 132 76Q109 83 73 69Z" />
      <path fill="#fff8bc" opacity=".62" d="M73 39C74 74 90 90 103 98Q87 83 86 40Z" />
      <path fill="#633008" opacity=".6" d="M66 32H154V39Q114 46 66 39Z" />
      <path fill="url(#cup-gold)" stroke="#ffe67a" d="M60 27H160V34Q110 40 60 34Z" />
      <ellipse cx="110" cy="27" rx="50" ry="4" fill="#713a04" stroke="#ffea88" strokeWidth="2" />
      <path fill="#f9b71d" d="M72 28Q110 23 148 28Q110 32 72 28Z" />
      <path fill="#81420c" d="M103 56L117 50H123L114 81H103L109 61L101 64Z" />
      <path fill="#fff1a2" d="M101 54L115 48H121L112 79H101L107 59L99 62Z" />
      <g className="cup-glints">
        <use href="#cup-glint" x="79" y="32" />
        <use href="#cup-glint" x="143" y="77" />
        <use href="#cup-glint" transform="translate(132 128) scale(.6)" />
      </g>
      <path
        fill="#ffcd3e"
        d="M21 64L26 69L22 73L17 68ZM171 109L179 105L180 110L172 114ZM133 13L138 5L142 8L137 16ZM44 128L48 121L52 123L48 131ZM200 59L207 60L206 64L199 63Z"
      />
      <path
        fill="#ff6c40"
        d="M32 103L40 101L41 105L33 107ZM181 24L185 17L189 19L185 26ZM179 139L184 143L181 147L176 143ZM53 13L60 12L61 16L54 17Z"
      />
    </svg>
  );
}

function tally({ people, awards, records }: Board) {
  return people
    .map((person) => ({
      person,
      wins: awards.filter((a) => a.winnerId === person.id).length,
      seconds: awards.filter((a) => a.runnerUpId === person.id).length,
      records: records.filter((record) => record.personId === person.id).length,
    }))
    .filter((r) => r.wins || r.seconds || r.records)
    .sort(
      (a, b) =>
        b.wins - a.wins || b.seconds - a.seconds || b.records - a.records || a.person.name.localeCompare(b.person.name),
    );
}

function Developer({ id, cast }: { id: string; cast: Cast }) {
  return (
    <a
      className="cup-person"
      style={personStyle(id)}
      href={personHref(id)}
      onClick={go}
      title={`Open ${cast.name(id)}’s report`}
    >
      <i aria-hidden="true" />
      <span>{cast.name(id)}</span>
    </a>
  );
}

function Results({
  items,
  records,
  board,
  selected,
}: {
  items: Award[] | RecordCard[];
  records: boolean;
  board: Board;
  selected?: PersonRow;
}) {
  const [expanded, setExpanded] = useState<string | null>(items[0]?.id ?? null);
  const cast = castOf(board);
  const clock = clockFor(board.timezone);
  if (!items.length) {
    return (
      <p className="cup-empty">
        No {records ? "records" : "trophies"} {selected && <>for {selected.name} </>}
        {rangeInfo(board.range).phrase}.
      </p>
    );
  }

  return (
    <>
      <div className="cup-columns cup-head" aria-hidden="true">
        <span>{records ? "Record" : "Award"}</span>
        <span className="cup-result-heading">Result</span>
        <span>{records ? "Holder" : "Winner"}</span>
        <span>{records ? "Date" : "Runner-up"}</span>
      </div>
      <ul className="cup-list">
        {items.map((entry) => {
          const award = "winnerId" in entry;
          const id = award ? entry.winnerId : entry.personId;
          const open = expanded === entry.id;
          const details = `cup-details-${entry.id}`;
          return (
            <li key={entry.id} data-expanded={open}>
              <div className="cup-columns cup-row">
                <button
                  type="button"
                  className="cup-summary"
                  aria-expanded={open}
                  aria-controls={details}
                  onClick={() => setExpanded(open ? null : entry.id)}
                >
                  <span className="emoji" aria-hidden="true">
                    {entry.emoji}
                  </span>
                  <span className="cup-value">
                    <b>{entry.title}</b>
                    <small>{entry.value ?? (id ? "—" : "Unclaimed")}</small>
                  </span>
                  <Icon name="chevron" />
                </button>
                <div className="cup-owner">
                  <span className="sr-only">{records ? "Record holder" : "Winner"}</span>
                  {id ? <Developer id={id} cast={cast} /> : award ? "—" : "Team"}
                </div>
                <div className="cup-secondary">
                  {award ? (
                    entry.runnerUpId ? (
                      <>
                        <span className="sr-only">Runner-up</span>
                        <span className="cup-second-label" aria-hidden="true">
                          2nd
                        </span>
                        <Developer id={entry.runnerUpId} cast={cast} />
                      </>
                    ) : (
                      <span className="cup-no-second">—</span>
                    )
                  ) : entry.at ? (
                    <time dateTime={entry.at} title={clock.stamp(entry.at)}>
                      {clock.date(entry.at)}
                    </time>
                  ) : (
                    "—"
                  )}
                </div>
              </div>
              <p className="cup-detail" id={details} hidden={!open}>
                {award ? entry.blurb : entry.detail}
              </p>
            </li>
          );
        })}
      </ul>
    </>
  );
}

export function Cabinet({ board, section }: { board: Board; section: UrlState["awards"] }) {
  const [filter, setFilter] = useState<string | null>(null);
  const [showTable, setShowTable] = useState(false);
  const medals = tally(board);
  const selected = medals.find((r) => r.person.id === filter)?.person;
  const claimed = board.awards.filter((a) => a.winnerId).length;
  const winners = medals.filter((r) => r.wins).length;
  const awards = selected
    ? board.awards.filter((a) => a.winnerId === selected.id || a.runnerUpId === selected.id)
    : board.awards;
  const records = selected ? board.records.filter((r) => r.personId === selected.id) : board.records;
  const results = section === "records" ? records : awards;

  function filterBy(row: (typeof medals)[number]) {
    if (row.person.id === selected?.id) {
      setFilter(null);
      return;
    }
    setFilter(row.person.id);
    if (!row.wins && !row.seconds) navigate(hrefFor({ awards: "records" }));
    else if (!row.records) navigate(hrefFor({ awards: null }));
  }

  return (
    <div className="cabinet">
      <div className="cup-grid">
        <section className="cup-stand" aria-label="Medal table">
          <header className="cup-stage">
            <div>
              <h2>Trophies won</h2>
              <p>
                <b>{claimed}</b>
                {board.awards.length > 0 && <> / {board.awards.length}</>}
              </p>
              <small>{claimed ? `${winners} ${winners === 1 ? "winner" : "winners"}` : "Still up for grabs"}</small>
            </div>
            <Cup />
          </header>
          {medals.length ? (
            <>
              <button
                className="cup-toggle"
                type="button"
                aria-expanded={showTable}
                aria-controls="medal-table"
                onClick={() => setShowTable(!showTable)}
              >
                Medal table {showTable && <small>Pick a name to filter</small>} <Icon name="chevron" />
              </button>
              <div className="cup-tally" id="medal-table" data-open={showTable}>
                <div className="cup-tally-title">
                  <h2>Medal table</h2>
                  <small>Pick a name to filter</small>
                </div>
                <div className="cup-counts cup-head" aria-hidden="true">
                  <span>Developer</span>
                  <span>Wins</span>
                  <span>2nd</span>
                  <span>Records</span>
                </div>
                {medals.map((row) => {
                  const { person, wins, seconds, records } = row;
                  return (
                    <button
                      key={person.id}
                      className="cup-counts"
                      type="button"
                      aria-pressed={selected?.id === person.id}
                      aria-label={`Filter by ${person.name}, ${wins} wins, ${seconds} runner-up finishes, ${records} records`}
                      onClick={() => filterBy(row)}
                    >
                      <span>
                        <Avatar id={person.id} ghost={person.unassigned} />
                        <b>{person.name}</b>
                      </span>
                      <span>{wins || "–"}</span>
                      <span>{seconds || "–"}</span>
                      <span>{records || "–"}</span>
                    </button>
                  );
                })}
              </div>
            </>
          ) : (
            <p className="cup-empty">
              {board.totals.requests
                ? "No individual medalists yet. The jury is still out."
                : "No activity in this window. The podium is yours for the taking."}
            </p>
          )}
        </section>
        <section className="cup-results" aria-label="Results">
          <span role="status" className="sr-only">
            {section === "records" ? "Records" : "Awards"} {selected && <>for {selected.name}</>} · {results.length}{" "}
            results
          </span>
          <header className="cup-controls">
            <nav aria-label="Result type">
              <a href={hrefFor({ awards: null })} onClick={go} aria-current={!section ? "page" : undefined}>
                {selected ? "Podiums" : "Trophies"} <span>{awards.length}</span>
              </a>
              <a
                href={hrefFor({ awards: "records" })}
                onClick={go}
                aria-current={section === "records" ? "page" : undefined}
              >
                Records <span>{records.length}</span>
              </a>
            </nav>
            {selected && (
              <button
                type="button"
                className="cup-clear"
                onClick={() => setFilter(null)}
                aria-label={`Clear filter for ${selected.name}`}
              >
                <span>{selected.name}</span>
                <b>×</b>
              </button>
            )}
          </header>
          <Results
            key={`${section}:${selected?.id}`}
            records={section === "records"}
            items={results}
            board={board}
            selected={selected}
          />
        </section>
      </div>
    </div>
  );
}
