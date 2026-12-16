import { useCallback, useEffect, useRef, useState } from "react";
import { ADMIN_PATH, type AdminSession } from "../shared/api.ts";

const EXPIRED = "slopboard:admin-expired";

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export async function adminRequest<T = { ok: true }>(
  path: string,
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE" = "GET",
  body?: object,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(ADMIN_PATH + path, {
    method,
    credentials: "same-origin",
    cache: "no-store",
    headers: { accept: "application/json", ...(body && { "content-type": "application/json" }) },
    body: body && JSON.stringify(body),
    signal,
  });
  if (response.status === 401 && path !== "/login") window.dispatchEvent(new Event(EXPIRED));
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error || `Admin request failed (${response.status}).`);
  return result;
}

export function useAdminSession(mock: boolean) {
  const [session, setSession] = useState<AdminSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const check = useRef<AbortController | null>(null);
  const update = useCallback((next: AdminSession | null) => {
    check.current?.abort();
    setSession(next);
    setError(null);
  }, []);
  const refresh = useCallback(async () => {
    if (mock) return;
    check.current?.abort();
    const controller = new AbortController();
    check.current = controller;
    try {
      const next = await adminRequest<AdminSession>("/session", "GET", undefined, controller.signal);
      if (!controller.signal.aborted) update(next);
    } catch (error) {
      if (!controller.signal.aborted) setError(errorText(error));
    }
  }, [mock, update]);

  useEffect(() => {
    if (mock) {
      update(null);
      return;
    }
    void refresh();
    const visible = () => {
      if (!document.hidden) void refresh();
    };
    const expired = () => update({ configured: true, authenticated: false, expiresAt: null });
    document.addEventListener("visibilitychange", visible);
    window.addEventListener(EXPIRED, expired);
    return () => {
      check.current?.abort();
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener(EXPIRED, expired);
    };
  }, [mock, refresh, update]);

  useEffect(() => {
    if (!session?.expiresAt) return;
    // A 30-day cookie can outlive the largest browser timeout.
    const expiry = Date.parse(session.expiresAt);
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      const remaining = expiry - Date.now();
      if (remaining > 0) timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
      else update({ configured: true, authenticated: false, expiresAt: null });
    }
    schedule();
    return () => clearTimeout(timer);
  }, [session, update]);

  return { session: mock ? null : session, error, refresh, update, mock };
}

export type AdminAuth = ReturnType<typeof useAdminSession>;
