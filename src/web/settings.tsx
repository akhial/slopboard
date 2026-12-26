import { type ReactNode, useCallback, useEffect, useState } from "react";
import type { AdminSession, AdminState } from "../shared/api.ts";
import { type AdminAuth, adminRequest, errorText } from "./admin.ts";
import { Icon } from "./art.tsx";
import { registerPeople } from "./colors.ts";
import { boardHref, go } from "./data.ts";
import { Film } from "./film.tsx";
import { clockFor } from "./format.ts";
import { Appearance, Wordmark } from "./masthead.tsx";
import paddock from "./paddock.mp4";
import poster from "./paddock.webp";
import { type Save, submit } from "./settings-controls.tsx";
import { HolderSettings } from "./settings-holders.tsx";
import { PeopleSettings } from "./settings-people.tsx";
import { Subscriptions } from "./settings-subscriptions.tsx";
import { Targets } from "./settings-targets.tsx";
import "./settings.css";

export function Settings({ auth }: { auth: AdminAuth }) {
  useEffect(() => {
    document.title = "Settings · Slopboard";
  }, []);
  return (
    <main className="settings">{auth.session?.authenticated ? <Dashboard auth={auth} /> : <Unlock auth={auth} />}</main>
  );
}

function Tools({ children }: { children?: ReactNode }) {
  return (
    <div className="settings-tools">
      <a className="back-link" href={boardHref()} onClick={go}>
        <Icon name="back" /> Back to board
      </a>
      <Appearance />
      {children}
    </div>
  );
}

function Paddock() {
  return <Film src={paddock} poster={poster} name="Pit Pass" pauseKey="slopboard.pausePitPass" />;
}

function Unlock({ auth }: { auth: AdminAuth }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [visible, setVisible] = useState(false);
  const login = submit(async (data) => {
    setPending(true);
    setError(null);
    setVisible(false);
    try {
      auth.update(await adminRequest<AdminSession>("/login", "POST", { password: data.get("password") }));
    } catch (error) {
      setError(errorText(error));
    } finally {
      setPending(false);
    }
  });

  return (
    <div className="settings-gate">
      <Tools />
      <section className="settings-pass">
        <div className="settings-art pass-art">
          <Paddock />
          <span className="wordmark">
            <Wordmark />
          </span>
          <span className="pass-title" aria-hidden="true">
            Pit <b>Pass</b>
          </span>
        </div>
        <div className="pass-body">
          <h1>Admin access</h1>
          {auth.mock ? (
            <p>Settings are unavailable in demo mode.</p>
          ) : !auth.session ? (
            auth.error ? (
              <>
                <p role="alert">{auth.error}</p>
                <button type="button" className="btn" onClick={auth.refresh}>
                  <Icon name="refresh" /> Retry
                </button>
              </>
            ) : (
              <p role="status">Checking session…</p>
            )
          ) : !auth.session.configured ? (
            <p>
              Admin access is disabled. Set <code>ADMIN_PASSWORD</code> on the server to unlock settings.
            </p>
          ) : (
            <form onSubmit={login}>
              <label htmlFor="admin-passphrase">Enter your passphrase to manage Slopboard.</label>
              <div className="pass-input">
                <Icon name="lock" />
                <input
                  id="admin-passphrase"
                  type={visible ? "text" : "password"}
                  aria-label="Admin passphrase"
                  name="password"
                  autoComplete="current-password"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  placeholder="Admin passphrase"
                  aria-invalid={!!error}
                  aria-describedby={error ? "login-error" : undefined}
                  onInput={() => setError(null)}
                />
                <button
                  type="button"
                  aria-label={visible ? "Hide passphrase" : "Show passphrase"}
                  onClick={() => setVisible(!visible)}
                >
                  <Icon name={visible ? "eyeOff" : "eye"} />
                </button>
              </div>
              {error && (
                <p role="alert" id="login-error">
                  {error}
                </p>
              )}
              <button type="submit" className="btn" disabled={pending}>
                {pending ? "Unlocking…" : "Unlock settings"}
                <Icon name="back" />
              </button>
            </form>
          )}
        </div>
        <div className="pass-stub" aria-hidden="true">
          <i />
          <span>
            Slopboard <b>·</b> Admin
          </span>
        </div>
      </section>
    </div>
  );
}

const sections = [
  { label: "Planner targets", short: "Planner", icon: "gauge" },
  { label: "Subscriptions", short: "Subscriptions", icon: "wallet" },
  { label: "Holders & seats", short: "Seats", icon: "layers" },
  { label: "People & API keys", short: "People & keys", icon: "people" },
] as const;

function Dashboard({ auth }: { auth: AdminAuth }) {
  const [state, setState] = useState<AdminState | null>(null);
  const [updated, setUpdated] = useState<number | null>(null);
  const [section, setSection] = useState<(typeof sections)[number]["label"]>(sections[0].label);
  const [pending, setPending] = useState<string | null>("Loading settings…");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    setPending("Refreshing…");
    setError(null);
    try {
      const next = await adminRequest<AdminState>("/state", "GET", undefined, signal);
      if (signal?.aborted) return;
      registerPeople(next.people.map(({ id }) => ({ id, unassigned: false })));
      setState(next);
      setUpdated(Date.now());
    } catch (error) {
      if (!signal?.aborted) setError(`Could not refresh settings. ${errorText(error)}`);
    } finally {
      if (!signal?.aborted) setPending(null);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  useEffect(() => {
    if (pending || error || !message || /fail/i.test(message)) return;
    const timer = setTimeout(() => setMessage(null), 4500);
    return () => clearTimeout(timer);
  }, [pending, error, message]);

  const save: Save = async (action) => {
    setPending("Saving…");
    setMessage(null);
    setError(null);
    try {
      setMessage(await action());
      await refresh();
    } catch (error) {
      setError(errorText(error));
      setPending(null);
    }
  };

  async function logout() {
    setPending("Logging out…");
    try {
      auth.update(await adminRequest<AdminSession>("/logout", "POST"));
    } catch (error) {
      setError(errorText(error));
      setPending(null);
    }
  }

  return (
    <>
      <Tools>
        <button
          type="button"
          className="settings-refresh"
          disabled={!!pending}
          aria-label="Refresh"
          title="Refresh settings"
          onClick={() => {
            setMessage(null);
            void refresh();
          }}
        >
          <Icon name="refresh" /> <span>Refresh</span>
        </button>
        <button type="button" disabled={!!pending} onClick={logout}>
          <Icon name="logout" /> Log out
        </button>
      </Tools>
      <header className="settings-art settings-banner">
        <Paddock />
        <span className="wordmark">
          <Wordmark />
        </span>
        <h1>Settings</h1>
        {state && updated && (
          <small title={`Updated at ${clockFor(state.timezone).timeSec(updated)} · ${state.timezone}`}>
            <span>Updated </span>
            {clockFor(state.timezone).timeSec(updated)} · {state.timezone}
          </small>
        )}
      </header>
      <div className="settings-layout">
        <nav className="settings-tabs" aria-label="Settings sections">
          {sections.map(({ label, short, icon }) => (
            <button
              type="button"
              key={label}
              disabled={!state || !!pending}
              aria-pressed={label === section}
              aria-label={label}
              data-short={short}
              onClick={() => {
                if (label === section) return;
                setSection(label);
                setMessage(null);
                setError(null);
                window.scrollTo({ top: 0, behavior: "instant" });
              }}
            >
              <Icon name={icon} />
              <span>{label}</span>
            </button>
          ))}
        </nav>
        {(pending || message || error) && (
          <div className="settings-feedback" data-tone={error ? "error" : pending ? "pending" : "ok"}>
            <span className="settings-feedback-icon" aria-hidden="true">
              <Icon name={error ? "close" : pending ? "refresh" : "check"} />
            </span>
            <div className="settings-feedback-copy">
              {(message || pending) && <div role="status">{[message, pending].filter(Boolean).join(" · ")}</div>}
              {error && <p role="alert">{error}</p>}
            </div>
            {!pending && state && (
              <button
                type="button"
                aria-label="Dismiss message"
                onClick={() => {
                  setMessage(null);
                  setError(null);
                }}
              >
                <Icon name="close" />
              </button>
            )}
          </div>
        )}
        {state && (
          <fieldset className="settings-body" disabled={!!pending} aria-label={section}>
            {section === "Planner targets" && <Targets key={updated} state={state} save={save} />}
            {section === "Subscriptions" && (
              <Subscriptions
                subscriptions={state.subscriptions}
                providers={state.targets.providers}
                paymentCards={state.paymentCards}
                forecast={state.cardForecast}
                save={save}
              />
            )}
            {section === "Holders & seats" && <HolderSettings holders={state.holders} save={save} />}
            {section === "People & API keys" && <PeopleSettings state={state} save={save} />}
          </fieldset>
        )}
      </div>
    </>
  );
}
