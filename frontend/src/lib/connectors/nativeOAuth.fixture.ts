import type { NativeListenerHandle, NativeOAuthPorts } from "./googleOAuthNative";

interface FakePorts extends NativeOAuthPorts {
  events: string[];
  openUrl(url: string): void;
  closeTab(): void;
  listeners(): number;
  closeCalls: number;
}

function fakePorts(options: {
  openFails?: boolean;
  registerFails?: "url" | "closed";
  closeRejects?: boolean;
  holdRegistration?: Promise<void>;
  /** openBrowser resolves only when this does (the browser is still being presented). */
  holdOpen?: Promise<void>;
} = {}): FakePorts {
  const urlListeners = new Set<(url: string) => void>();
  const closedListeners = new Set<() => void>();
  const events: string[] = [];
  const handle = <T>(set: Set<T>, listener: T, name: string): NativeListenerHandle => ({
    remove: () => {
      set.delete(listener);
      events.push(`remove:${name}`);
    },
  });
  const ports: FakePorts = {
    events,
    closeCalls: 0,
    async openBrowser(url) {
      events.push(`open:${url}`);
      await options.holdOpen;
      if (options.openFails) throw new Error("no browser");
    },
    async closeBrowser() {
      ports.closeCalls++;
      events.push("close");
      if (options.closeRejects) throw new Error("No active window to close!");
    },
    async onBrowserClosed(listener) {
      await options.holdRegistration;
      if (options.registerFails === "closed") throw new Error("not implemented");
      closedListeners.add(listener);
      events.push("listen:closed");
      return handle(closedListeners, listener, "closed");
    },
    async onAppUrlOpen(listener) {
      await options.holdRegistration;
      if (options.registerFails === "url") throw new Error("not implemented");
      urlListeners.add(listener);
      events.push("listen:url");
      return handle(urlListeners, listener, "url");
    },
    openUrl(url) {
      for (const listener of [...urlListeners]) listener(url);
    },
    closeTab() {
      for (const listener of [...closedListeners]) listener();
    },
    listeners: () => urlListeners.size + closedListeners.size,
  };
  return ports;
}

function fakeTimers() {
  const pending = new Map<number, { callback: () => void; ms: number }>();
  let next = 1;
  return {
    set(callback: () => void, ms: number) {
      const id = next++;
      pending.set(id, { callback, ms });
      return id;
    },
    clear(id: unknown) {
      pending.delete(id as number);
    },
    fire(ms?: number) {
      for (const [id, timer] of [...pending]) {
        if (ms !== undefined && timer.ms !== ms) continue;
        if (pending.delete(id)) timer.callback();
      }
    },
    get delays() {
      return [...pending.values()].map((entry) => entry.ms);
    },
  };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export { fakePorts, fakeTimers, flush, type FakePorts };
