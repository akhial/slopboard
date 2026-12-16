import { useCallback, useEffect, useState } from "react";
import type { AdminSession, AdminState, AdminTargetMap, AdminTargetsState } from "../shared/api.ts";
import { type AdminAuth, adminRequest, errorText } from "./admin.ts";
import { Icon } from "./art.tsx";
import { boardHref, go, providerLabel } from "./data.ts";
import { clockFor } from "./format.ts";
import { Appearance } from "./masthead.tsx";
import { field, Provider, type Save, submit } from "./settings-controls.tsx";
import { HolderSettings } from "./settings-holders.tsx";
import { PeopleSettings } from "./settings-people.tsx";
import { Subscriptions } from "./settings-subscriptions.tsx";
import "./settings.css";

export function Settings({ auth }: { auth: AdminAuth }) {
  useEffect(() => {
    document.title = "Settings · Slopboard";
  }, []);
  return (
    <main className="settings">
      <div className="settings-line">
        <a className="back-link" href={boardHref()} onClick={go}>
          <Icon name="back" /> Back to board
        </a>
        <Appearance />
      </div>
      {auth.session?.authenticated ? <Dashboard auth={auth} /> : <Unlock auth={auth} />}
    </main>
  );
}

function Unlock({ auth }: { auth: AdminAuth }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const login = submit(async (data) => {
    setPending(true);
    setError(null);
    try {
      auth.update(await adminRequest<AdminSession>("/login", "POST", { password: data.get("password") }));
    } catch (error) {
      setError(errorText(error));
    } finally {
      setPending(false);
    }
  });
  return (
    <section className="panel settings-unlock">
      <span className="settings-kicker">
        <Icon name="filter" /> Slopboard admin
      </span>
      <h1>Settings</h1>
      {auth.mock ? (
        <p>Settings are unavailable in demo mode.</p>
      ) : !auth.session ? (
        auth.error ? (
          <>
            <p role="alert">{auth.error}</p>
            <button type="button" onClick={auth.refresh}>
              Retry
            </button>
          </>
        ) : (
          <p role="status">Checking session…</p>
        )
      ) : !auth.session.configured ? (
        <p>
          Admin access is disabled. Set <code>ADMIN_PASSWORD</code> on the server to unlock Settings.
        </p>
      ) : (
        <form onSubmit={login}>
          <label>
            Admin passphrase
            <input type="password" name="password" autoComplete="current-password" required />
          </label>
          {error && <p role="alert">{error}</p>}
          <button type="submit" className="btn" disabled={pending}>
            {pending ? "Unlocking…" : "Unlock settings"}
          </button>
        </form>
      )}
    </section>
  );
}

const sections = [
  ["Planner targets", "gauge"],
  ["Subscriptions", "wallet"],
  ["Holders & seats", "layers"],
  ["People & API keys", "people"],
] as const;

function Dashboard({ auth }: { auth: AdminAuth }) {
  const [state, setState] = useState<AdminState | null>(null);
  const [updated, setUpdated] = useState<number | null>(null);
  const [section, setSection] = useState<(typeof sections)[number][0]>(sections[0][0]);
  const [pending, setPending] = useState<string | null>("Loading settings…");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    setPending("Refreshing…");
    setError(null);
    try {
      const next = await adminRequest<AdminState>("/state", "GET", undefined, signal);
      if (signal?.aborted) return;
      setState(next);
      setUpdated(Date.now());
    } catch (error) {
      if (!signal?.aborted) setError("Could not refresh settings. " + errorText(error));
    } finally {
      if (!signal?.aborted) setPending(null);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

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
      <header className="settings-line">
        <h1>Settings</h1>
        <div className="settings-actions">
          {state && updated && (
            <small>
              Updated {clockFor(state.timezone).timeSec(updated)} · {state.timezone}
            </small>
          )}
          <button
            type="button"
            disabled={!!pending}
            onClick={() => {
              setMessage(null);
              void refresh();
            }}
          >
            <Icon name="refresh" /> Refresh
          </button>
          <button type="button" disabled={!!pending} onClick={logout}>
            Log out
          </button>
        </div>
      </header>
      <nav className="settings-tabs" aria-label="Settings sections">
        {sections.map(([label, icon]) => (
          <button
            type="button"
            key={label}
            disabled={!state || !!pending}
            aria-pressed={label === section}
            onClick={() => {
              setSection(label);
              setMessage(null);
              setError(null);
            }}
          >
            <Icon name={icon} />
            {label}
          </button>
        ))}
      </nav>
      {(pending || message || error) && (
        <div className="settings-feedback">
          <div role="status">
            {message} {pending}
          </div>
          {error && <p role="alert">{error}</p>}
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
          {section === "Planner targets" && <Targets key={updated} targets={state.targets} save={save} />}
          {section === "Subscriptions" && <Subscriptions subscriptions={state.subscriptions} save={save} />}
          {section === "Holders & seats" && <HolderSettings holders={state.holders} save={save} />}
          {section === "People & API keys" && <PeopleSettings state={state} save={save} />}
        </fieldset>
      )}
    </>
  );
}

const sources = { db: "Database override", env: "SUBSCRIPTION_TARGET fallback", none: "No targets set" };

function Targets({ targets, save }: { targets: AdminTargetsState; save: Save }) {
  const providers = [...targets.providers, "*"];
  const update = async (ranges: AdminTargetMap | null) => {
    await adminRequest("/targets", "PUT", { targets: ranges });
    return ranges ? "Planner targets saved." : "Planner targets reset to the server default.";
  };
  const apply = submit((data) =>
    save(async () => {
      const ranges: AdminTargetMap = {};
      for (const provider of providers) {
        const min = Number(field(data, provider + ".min"));
        const max = Number(field(data, provider + ".max"));
        if (!min && !max) continue;
        if (!min || !max || min > max) {
          throw new Error(
            `Enter both limits for ${provider === "*" ? "the default" : providerLabel(provider)} with the minimum no higher than the maximum.`,
          );
        }
        ranges[provider] = { min, max };
      }
      return update(ranges);
    }),
  );
  return (
    <form className="panel" onSubmit={apply}>
      <div className="settings-line">
        <h2>Active accounts</h2>
        <span className="settings-pill">{sources[targets.source]}</span>
      </div>
      <p>
        Set the range the planner should keep active. Leave both limits blank to use the default. A blank default leaves
        those providers without a target.
      </p>
      <div className="settings-targets">
        <div>
          <span>Provider</span>
          <span>Min</span>
          <span>Max</span>
        </div>
        {providers.map((id) => (
          <div key={id}>
            {id === "*" ? <strong>Default (*)</strong> : <Provider id={id} />}
            {(["min", "max"] as const).map((limit) => (
              <input
                key={limit}
                type="number"
                inputMode="numeric"
                min={1}
                max={500}
                name={id + "." + limit}
                aria-label={`${id === "*" ? "Default" : providerLabel(id)} ${limit}`}
                defaultValue={targets.effective[id]?.[limit]}
                placeholder="–"
              />
            ))}
          </div>
        ))}
      </div>
      <div className="settings-actions">
        <button type="submit" className="btn">
          Save targets
        </button>
        <button type="button" onClick={() => save(() => update(null))}>
          Reset to env default
        </button>
      </div>
      <small>
        SUBSCRIPTION_TARGET ·{" "}
        {targets.envFallback
          ? Object.entries(targets.envFallback)
              .map(([id, range]) => `${id === "*" ? "Default" : providerLabel(id)} ${range.min}–${range.max}`)
              .join(" · ")
          : "Not set"}
      </small>
    </form>
  );
}
