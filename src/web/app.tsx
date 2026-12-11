import { Component, useEffect, useState } from "react";
import type { ErrorInfo, ReactNode } from "react";
import type { Board } from "../shared/api.ts";
import { Awards, Records } from "./cabinet.tsx";
import { Heatmap, Timeline } from "./charts.tsx";
import { providerLabel, VIEWS, sameProviders, useBoard, usePersonDetail, useUrlState } from "./data.ts";
import type { UrlState } from "./data.ts";
import { Economics } from "./economics.tsx";
import { monthLabel } from "./format.ts";
import { Leader, TeamStats, TokenBreakdown, TokenShares } from "./hero.tsx";
import { Feed, Models } from "./lists.tsx";
import { Alerts, DemoBar, Footer, Masthead, Toolbar } from "./masthead.tsx";
import type { PageStatus } from "./masthead.tsx";
import { MonthlySpend } from "./monthly.tsx";
import { PersonNotFound, PersonPage } from "./person-page.tsx";
import { PoolStrip } from "./pools.tsx";
import { Bench, Standings } from "./ranking.tsx";
import { DayOne, Down, Loading, QuietRange } from "./states.tsx";
import { contenders } from "./ui.tsx";

/** A rendering bug should cost one section its content, not the wall monitor its whole page. */
class Guard extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("slopboard: a section failed to render", error, info.componentStack);
  }
  override componentDidUpdate(previous: { children: ReactNode }) {
    // New data may well render fine: try again on the next board.
    if (this.state.failed && previous.children !== this.props.children) this.setState({ failed: false });
  }
  override render() {
    if (this.state.failed)
      return <p className="panel-empty guard">This panel choked on its own data. It'll try again on the next refresh.</p>;
    return this.props.children;
  }
}

function Reports({ board, url }: { board: Board; url: UrlState }) {
  const quiet = !board.totals.requests;
  if (!board.lastEventAt && !board.providers) {
    return (
      <>
        <DayOne board={board} />
        {url.view === "board" && (
          <Guard>
            <Bench board={board} />
          </Guard>
        )}
        {url.view === "awards" && (
          <Guard>
            <Awards board={board} />
          </Guard>
        )}
      </>
    );
  }
  return (
    <>
      {quiet && <QuietRange range={board.range} providers={board.providers} />}
      {url.view === "board" && (
        <>
          {!quiet && (
            <Guard>
              <Standings board={board} />
            </Guard>
          )}
          <Guard>
            <Bench board={board} />
          </Guard>
        </>
      )}
      {url.view === "usage" && (
        <>
          <Guard>
            <TokenBreakdown board={board} />
          </Guard>
          <Guard>
            <PoolStrip board={board} />
          </Guard>
          <div className="duo">
            <Guard>
              <Timeline board={board} />
            </Guard>
            <Guard>
              <TokenShares board={board} />
            </Guard>
          </div>
          <div className="duo">
            <Guard>
              <Models board={board} />
            </Guard>
            <div className="activity">
              <Guard>
                <Heatmap board={board} />
              </Guard>
              <Guard>
                <Feed board={board} />
              </Guard>
            </div>
          </div>
        </>
      )}
      {url.view === "spending" && (
        <>
          <Guard>
            <Economics board={board} />
          </Guard>
          <Guard>
            <MonthlySpend board={board} />
          </Guard>
        </>
      )}
      {url.view === "awards" && (
        <>
          <Guard>
            <Awards board={board} />
          </Guard>
          <Guard>
            <Records board={board} />
          </Guard>
          {!quiet && !board.awards.length && !board.records.length && <p className="panel-empty">No awards or records yet.</p>}
        </>
      )}
    </>
  );
}

export function App() {
  const url = useUrlState();
  const [compact, setCompact] = useState(() => {
    try {
      return localStorage.getItem("slopboard.compact") === "true";
    } catch {
      return false;
    }
  });
  const toggleCompact = () => {
    setCompact(!compact);
    try {
      localStorage.setItem("slopboard.compact", String(!compact));
    } catch {
      /* Keep the in-memory preference when storage is unavailable. */
    }
  };
  const boardState = useBoard(url);
  const personState = usePersonDetail(url);
  const onPersonPage = url.personId !== null;

  const { board } = boardState;
  const { detail } = personState;

  const leader = board ? contenders(board)[0]?.name : undefined;
  const providerTitle = url.providers ? url.providers.map(providerLabel).join(" + ") : null;

  useEffect(() => {
    if (onPersonPage) {
      const parts = [
        detail ? detail.person.name : url.personId,
        detail ? monthLabel(detail.month) : null,
        providerTitle,
        "Slopboard",
      ].filter(Boolean);
      document.title = parts.join(" · ");
      return;
    }
    const parts = [url.view === "board" && leader ? `#1 ${leader}` : VIEWS[url.view], providerTitle, "Slopboard"].filter(Boolean);
    document.title = parts.join(" · ");
  }, [onPersonPage, detail, url.personId, url.view, leader, providerTitle]);

  const state = onPersonPage ? personState : boardState;
  const status: PageStatus = {
    meta: onPersonPage ? detail : board,
    error: state.error,
    loading: state.loading,
    fetchedAt: state.fetchedAt,
  };
  const boardSwitching = board ? board.range !== url.range || !sameProviders(board.providers, url.providers) : false;
  const personSwitching = detail
    ? detail.person.id !== url.personId ||
      (url.month !== null && detail.month !== url.month) ||
      !sameProviders(detail.providers, url.providers)
    : false;
  const toolbar = <Toolbar url={url} meta={status.meta} compact={compact} toggleCompact={toggleCompact} />;

  return (
    <div className="page">
      {url.mock ? <DemoBar url={url} /> : null}
      <Masthead url={url} status={status} refresh={state.refresh} />
      <div className="shell content">
        <Alerts status={status} />
        {(onPersonPage || (!board && state.error)) && toolbar}
        {onPersonPage && detail ? (
          <Guard>
            <PersonPage detail={detail} requestedMonth={url.month} switching={personSwitching} />
          </Guard>
        ) : !onPersonPage && board ? (
          <main className={`board view-${url.view}${compact && url.view === "board" ? " compact" : ""}`} aria-busy={boardSwitching}>
            {url.view === "board" && board.lastEventAt && (
              <div className="scoreboard">
                {!compact && (
                  <Guard>
                    <Leader board={board} />
                  </Guard>
                )}
                <Guard>
                  <TeamStats board={board} />
                </Guard>
              </div>
            )}
            {toolbar}
            <Reports board={board} url={url} />
          </main>
        ) : url.personId && state.error?.startsWith("404:") ? (
          <PersonNotFound personId={url.personId} error={state.error} />
        ) : state.error ? (
          <Down error={state.error} onRetry={state.refresh} loading={state.loading} />
        ) : (
          <Loading />
        )}
      </div>
      <Footer meta={status.meta} mock={url.mock} />
    </div>
  );
}
