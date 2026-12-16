import { Window } from "happy-dom";
import { act, type ReactNode } from "react";

interface Call {
  path: string;
  method: string;
  body: unknown;
  credentials: RequestCredentials | undefined;
}

/** Install a fresh DOM for one interaction test and restore Bun's globals afterwards. */
export async function renderPage(
  content: ReactNode,
  respond: (call: Call) => unknown,
  url = "https://example.org/settings",
) {
  const window = new Window({ url });
  const calls: Call[] = [];
  const globals = {
    window,
    document: window.document,
    navigator: window.navigator,
    location: window.location,
    history: window.history,
    FormData: window.FormData,
    Event: window.Event,
    getComputedStyle: window.getComputedStyle.bind(window),
    ResizeObserver: window.ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (path: string, init: RequestInit) => {
      const call = {
        path,
        method: init.method ?? "GET",
        credentials: init.credentials,
        body: init.body ? JSON.parse(String(init.body)) : null,
      };
      calls.push(call);
      const result = await respond(call);
      return result instanceof Response ? result : Response.json(result);
    },
  };
  const restore = Object.keys(globals).map((key) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value: Reflect.get(globals, key) });
    return () =>
      previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key);
  });

  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.body);
  async function cleanup() {
    await act(async () => root.unmount());
    await window.happyDOM.close();
    for (const reset of restore) reset();
  }
  try {
    await act(async () => root.render(content));
  } catch (error) {
    await cleanup();
    throw error;
  }

  function button(label: string, scope: ParentNode = document) {
    const el = [...scope.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
    if (!el) throw new Error(`Button "${label}" not found in ${scope.textContent}`);
    return el;
  }
  return {
    [Symbol.asyncDispose]: cleanup,
    calls,
    device: window.happyDOM.settings.device,
    button,
    click: (label: string, scope?: ParentNode) => act(async () => button(label, scope).click()),
    input(name: string, value: string) {
      const el = document.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
      el.value = value;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    },
  };
}
