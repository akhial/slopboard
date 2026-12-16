import { Component, useEffect, useState } from "react";
import type { ErrorInfo, ReactNode } from "react";
import type { Board } from "../shared/api.ts";
import { Cabinet } from "./cabinet.tsx";
import { useQuotaPlan, type QuotaPlanState } from "./quota-plan.tsx";
import { Usage } from "./usage.tsx";
import { providerLabel, VIEWS, sameProviders, useBoard, usePersonDetail, useUrlState } from "./data.ts";
import type { UrlState } from "./data.ts";
import { Spending } from "./spending.tsx";
import { monthLabel } from "./format.ts";
import { Leader, TeamStats } from "./hero.tsx";
import { Alerts, DemoBar, Footer, Masthead, Toolbar } from "./masthead.tsx";
import type { PageStatus } from "./masthead.tsx";
import { PersonNotFound, PersonPage } from "./person-page.tsx";
import { Standings } from "./ranking.tsx";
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
      return (
        <p className="panel panel-empty guard" role="alert">
          Couldn't display this section. It will retry on the next refresh.
        </p>
      );
    return this.props.children;
  }
}

function Reports({
  board,
  url,
  compact,
  plan,
}: {
  plan: QuotaPlanState;
  board: Board;
  url: UrlState;
  compact: boolean;
}) {
  if (url.view === "awards") return <Cabinet board={board} section={url.awards} />;
  if (url.view === "usage") return <Usage plan={plan} board={board} section={url.usage} />;
  if (url.view === "spending") return <Spending board={board} section={url.spending} />;
  if (!board.totals.requests) {
    return (
      <>
        {!board.lastEventAt && !board.providers ? (
          <DayOne board={board} />
        ) : (
          <QuietRange range={board.range} providers={board.providers} />
        )}
        <Standings board={board} compact={compact} />
      </>
    );
  }
  return (
    <div className="race-grid">
      <Guard>
        <Standings board={board} compact={compact} />
      </Guard>
      <Guard>
        <TeamStats board={board} />
      </Guard>
    </div>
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
  const plan = useQuotaPlan(board);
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
    const parts = [
      url.view === "board" && leader ? `#1 ${leader}` : VIEWS[url.view],
      providerTitle,
      "Slopboard",
    ].filter(Boolean);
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
      <Masthead
        quotaUrgent={plan.urgent}
        url={url}
        status={status}
        refresh={state.refresh}
        people={onPersonPage ? (detail?.people ?? board?.people) : board?.people}
      />
      <div className="content">
        <Alerts status={status} />
        {(onPersonPage || (!board && state.error)) && toolbar}
        {onPersonPage && detail ? (
          <Guard>
            <PersonPage section={url.profile} detail={detail} requestedMonth={url.month} switching={personSwitching} />
          </Guard>
        ) : !onPersonPage && board ? (
          <main
            className={`board view-${url.view}${compact && url.view === "board" ? " compact" : ""}`}
            aria-busy={boardSwitching}
          >
            {toolbar}
            {url.view === "board" && !compact && (
              <Guard>
                <Leader board={board} />
              </Guard>
            )}
            <Guard>
              <Reports plan={plan} board={board} url={url} compact={compact} />
            </Guard>
          </main>
        ) : url.personId && state.error?.startsWith("404:") ? (
          <PersonNotFound personId={url.personId} error={state.error} />
        ) : state.error ? (
          <Down error={state.error} onRetry={state.refresh} loading={state.loading} />
        ) : (
          <Loading />
        )}
        <Footer meta={status.meta} mock={url.mock} />
      </div>
    </div>
  );
}
