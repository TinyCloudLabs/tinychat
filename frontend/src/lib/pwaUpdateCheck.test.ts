import { afterEach, describe, expect, test } from "bun:test";

import {
  __resetPwaForTests,
  checkForWebUpdate,
  getPwaState,
  type ServiceWorkerEnvironment,
} from "./pwa";

const webEnv: ServiceWorkerEnvironment = {
  hasServiceWorker: true,
  isCapacitorNative: false,
  isTauri: false,
  protocol: "https:",
  hostname: "tinycloud.one",
  port: "",
  dev: false,
  devEnabled: false,
};

const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");

afterEach(() => {
  __resetPwaForTests();
  if (originalServiceWorker) {
    Object.defineProperty(navigator, "serviceWorker", originalServiceWorker);
  } else {
    delete (navigator as { serviceWorker?: unknown }).serviceWorker;
  }
});

describe("checkForWebUpdate", () => {
  test("returns unsupported on Tauri and Capacitor environments", async () => {
    expect(await checkForWebUpdate({ env: { ...webEnv, isTauri: true } })).toBe("unsupported");
    expect(await checkForWebUpdate({ env: { ...webEnv, isCapacitorNative: true } })).toBe("unsupported");
  });

  test("returns offline when navigator is offline", async () => {
    expect(await checkForWebUpdate({ env: webEnv, online: false })).toBe("offline");
  });

  test("detects waiting service worker after registration.update() without reloading", async () => {
    const waiting = { state: "installed", postMessage: () => {} } as unknown as ServiceWorker;
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { controller: {} },
    });
    let updated = false;
    const reg = {
      waiting: null as ServiceWorker | null,
      installing: null as ServiceWorker | null,
      async update() {
        updated = true;
        reg.waiting = waiting;
      },
    } as unknown as ServiceWorkerRegistration;

    const result = await checkForWebUpdate({ env: webEnv, registration: reg, online: true });
    expect(updated).toBe(true);
    expect(result).toBe("update_available");
    expect(getPwaState().updateReady).toBe(true);
  });

  test("waits briefly for installing worker to reach installed state", async () => {
    const listeners = new Set<() => void>();
    const installing = {
      state: "installing",
      addEventListener: (_type: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_type: string, fn: () => void) => listeners.delete(fn),
    } as unknown as ServiceWorker;
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { controller: {} },
    });
    const reg = {
      waiting: null as ServiceWorker | null,
      installing: null as ServiceWorker | null,
      async update() {
        reg.installing = installing;
        setTimeout(() => {
          (installing as { state: string }).state = "installed";
          reg.waiting = installing;
          for (const fn of listeners) fn();
        }, 10);
      },
    } as unknown as ServiceWorkerRegistration;

    const result = await checkForWebUpdate({
      env: webEnv,
      registration: reg,
      online: true,
      swInstallTimeoutMs: 500,
    });
    expect(result).toBe("update_available");
    expect(getPwaState().updateReady).toBe(true);
  });

  test("falls back to /version.json with redirect:error, no-store, omit credentials and strict JSON validation", async () => {
    const seenInits: RequestInit[] = [];
    const fetchMock = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init) seenInits.push(init);
      return new Response(JSON.stringify({ commit: "def5678" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const result = await checkForWebUpdate({
      env: { ...webEnv, hasServiceWorker: false },
      online: true,
      commit: "abc1234",
      fetch: fetchMock,
    });
    expect(result).toBe("update_available");
    expect(seenInits).toHaveLength(1);
    expect(seenInits[0]?.cache).toBe("no-store");
    expect(seenInits[0]?.credentials).toBe("omit");
    expect(seenInits[0]?.redirect).toBe("error");
    expect(seenInits[0]?.signal).toBeDefined();

    const sameCommit = await checkForWebUpdate({
      env: { ...webEnv, hasServiceWorker: false },
      online: true,
      commit: "def5678",
      fetch: fetchMock,
    });
    expect(sameCommit).toBe("up_to_date");

    const invalidPayload = await checkForWebUpdate({
      env: { ...webEnv, hasServiceWorker: false },
      online: true,
      commit: "abc1234",
      fetch: (async () =>
        new Response(JSON.stringify({ commit: "../bad/value" }), { status: 200 })) as unknown as typeof fetch,
    });
    expect(invalidPayload).toBe("error");

    const wrongShape = await checkForWebUpdate({
      env: { ...webEnv, hasServiceWorker: false },
      online: true,
      commit: "abc1234",
      fetch: (async () => new Response(JSON.stringify(["not", "an", "object"]), { status: 200 })) as unknown as typeof fetch,
    });
    expect(wrongShape).toBe("error");
  });

  test("ignores waiting service worker when /version.json matches the running commit and clears stale prompt", async () => {
    const waiting = { state: "installed", postMessage: () => {} } as unknown as ServiceWorker;
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { controller: {} },
    });
    const reg = {
      waiting,
      installing: null as ServiceWorker | null,
      async update() {},
    } as unknown as ServiceWorkerRegistration;
    const staleVersion = (async () =>
      new Response(JSON.stringify({ commit: "bbb2222" }), { status: 200 })) as unknown as typeof fetch;
    const currentVersion = (async () =>
      new Response(JSON.stringify({ commit: "aaa1111" }), { status: 200 })) as unknown as typeof fetch;

    expect(
      await checkForWebUpdate({ env: webEnv, registration: reg, online: true, commit: "aaa1111", fetch: staleVersion }),
    ).toBe("update_available");
    expect(getPwaState().updateReady).toBe(true);

    expect(
      await checkForWebUpdate({ env: webEnv, registration: reg, online: true, commit: "aaa1111", fetch: currentVersion }),
    ).toBe("up_to_date");
    expect(getPwaState().updateReady).toBe(false);
  });

  test("offers update for waiting service worker when /version.json has a newer commit", async () => {
    const waiting = { state: "installed", postMessage: () => {} } as unknown as ServiceWorker;
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { controller: {} },
    });
    const reg = {
      waiting,
      installing: null as ServiceWorker | null,
      async update() {},
    } as unknown as ServiceWorkerRegistration;

    const result = await checkForWebUpdate({
      env: webEnv,
      registration: reg,
      online: true,
      commit: "aaa1111",
      fetch: (async () => new Response(JSON.stringify({ commit: "bbb2222" }), { status: 200 })) as unknown as typeof fetch,
    });
    expect(result).toBe("update_available");
    expect(getPwaState().updateReady).toBe(true);
  });

  test("falls back to waiting service worker when /version.json fetch fails", async () => {
    const waiting = { state: "installed", postMessage: () => {} } as unknown as ServiceWorker;
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { controller: {} },
    });
    const reg = {
      waiting,
      installing: null as ServiceWorker | null,
      async update() {},
    } as unknown as ServiceWorkerRegistration;

    const result = await checkForWebUpdate({
      env: webEnv,
      registration: reg,
      online: true,
      commit: "aaa1111",
      fetch: (async () => {
        throw new Error("network error");
      }) as unknown as typeof fetch,
    });
    expect(result).toBe("update_available");
    expect(getPwaState().updateReady).toBe(true);
  });
});
