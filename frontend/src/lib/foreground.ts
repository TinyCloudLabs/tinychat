import { Capacitor, type PluginListenerHandle } from "@capacitor/core";

const subscribers = new Set<() => void>();
let stopListening: (() => void) | undefined;

function listenForForeground(target: Window): () => void {
  const page = target.document;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let nativeListener: PluginListenerHandle | undefined;
  let disposed = false;

  const schedule = () => {
    if (pending !== undefined || page.visibilityState === "hidden") return;
    // Focus, WebView visibility and the native bridge event can arrive in separate tasks.
    pending = setTimeout(() => { pending = undefined; }, 50);
    for (const subscriber of subscribers) subscriber();
  };
  const onVisible = () => {
    if (page.visibilityState === "visible") schedule();
  };
  page.addEventListener("visibilitychange", onVisible);
  target.addEventListener("focus", schedule);
  if (Capacitor.isNativePlatform()) {
    void import("@capacitor/app").then(({ App }) => App.addListener("appStateChange", ({ isActive }) => {
      if (!disposed && isActive) schedule();
    })).then((handle) => {
      if (disposed) return handle.remove();
      nativeListener = handle;
    }).catch((error: unknown) => console.warn("[Foreground] Could not listen for native app state", error));
  }
  return () => {
    disposed = true;
    clearTimeout(pending);
    page.removeEventListener("visibilitychange", onVisible);
    target.removeEventListener("focus", schedule);
    void nativeListener?.remove();
  };
}

export function subscribeToForeground(subscriber: () => void): () => void {
  subscribers.add(subscriber);
  if (!stopListening && typeof window !== "undefined" && typeof window.addEventListener === "function" &&
      typeof window.document?.addEventListener === "function") {
    stopListening = listenForForeground(window);
  }
  return () => {
    subscribers.delete(subscriber);
    if (subscribers.size === 0) {
      stopListening?.();
      stopListening = undefined;
    }
  };
}
