// Bridge to the native Tauri child WebView commands (`desktop/src-tauri/src/in_app_webview.rs`).
// Loaded dynamically only inside `LinkSheet.tsx` so boot chunks stay unchanged.

export interface InAppWebviewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

type TauriInternals = {
  invoke?: (cmd: string, args?: Record<string, unknown>) => unknown;
  transformCallback?: (callback?: (payload: unknown) => void, once?: boolean) => number;
};

function getTauriInternals(): TauriInternals | null {
  if (typeof window === "undefined") return null;
  return (window as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__ ?? null;
}

let lifecycleQueue: Promise<unknown> = Promise.resolve();

function serializeLifecycle<T>(op: () => Promise<T>): Promise<T> {
  const next = lifecycleQueue.then(op, op);
  lifecycleQueue = next.catch(() => {});
  return next;
}

export function openTauriChildWebview(
  url: string,
  bounds: InAppWebviewBounds,
): Promise<boolean> {
  return serializeLifecycle(async () => {
    const internals = getTauriInternals();
    if (typeof internals?.invoke !== "function") return false;
    await internals.invoke("in_app_webview_open", {
      url,
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
    });
    return true;
  });
}

export function resizeTauriChildWebview(bounds: InAppWebviewBounds): Promise<void> {
  return serializeLifecycle(async () => {
    const internals = getTauriInternals();
    if (typeof internals?.invoke !== "function") return;
    await internals.invoke("in_app_webview_resize", {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
    });
  });
}

export function setTauriChildWebviewVisible(visible: boolean): Promise<void> {
  return serializeLifecycle(async () => {
    const internals = getTauriInternals();
    if (typeof internals?.invoke !== "function") return;
    await internals.invoke("in_app_webview_set_visible", { visible });
  });
}

export function closeTauriChildWebview(): Promise<void> {
  return serializeLifecycle(async () => {
    const internals = getTauriInternals();
    if (typeof internals?.invoke !== "function") return;
    await Promise.resolve(internals.invoke("in_app_webview_close", {})).catch(() => {});
  });
}

export async function listenTauriChildWebviewEvents(handlers: {
  onNavigated?: (url: string) => void;
  onOpenedExternal?: (url: string) => void;
}): Promise<() => void> {
  const internals = getTauriInternals();
  if (typeof internals?.transformCallback !== "function") return () => {};
  try {
    const { listen } = await import("@tauri-apps/api/event");
    const unsubs = await Promise.all([
      listen<string>("exo://in-app-webview-navigated", (ev) => {
        if (typeof ev.payload === "string") handlers.onNavigated?.(ev.payload);
      }),
      listen<string>("exo://in-app-webview-opened-external", (ev) => {
        if (typeof ev.payload === "string") handlers.onOpenedExternal?.(ev.payload);
      }),
    ]);
    return () => {
      for (const unsub of unsubs) unsub();
    };
  } catch {
    return () => {};
  }
}
